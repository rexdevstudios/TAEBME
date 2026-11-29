/**
 * packages/launchpad/chain-event-mirror.ts
 *
 * Stateless, Idempotent On-Chain Event Mirror Engine (Phase FN + Phase FV Dual-ABI).
 * - Decodes BOTH Legacy `BondingCurveLaunchpad.sol` events (`TokenCreated`, `TokenPurchased`, `TokenGraduated`)
 *   AND Canonical Base Mainnet `BondingCurveLaunchpadCore.sol` events (`TokensPurchased`, `GraduationTriggered`, `LiquidityMigrated`) via viem.
 * - Uses deterministic SHA-256 UUIDs for `chain_events.id` so `ON CONFLICT (id) DO NOTHING`
 *   guarantees atomic idempotency with ZERO database DDL migrations.
 * - Enforces finality lag (anti-reorg), optional cold-start `startBlock`, and bounded `maxBlockSpan`.
 */

import crypto from 'crypto';
import { decodeEventLog, formatEther, parseAbiItem } from 'viem';

export const LAUNCHPAD_EVENT_ABIS = [
  // Legacy BondingCurveLaunchpad.sol events
  parseAbiItem(
    'event TokenCreated(address indexed tokenAddress, address indexed creator, string name, string symbol, uint256 totalSupply, uint8 mode, uint256 graduationThresholdWei)'
  ),
  parseAbiItem(
    'event TokenPurchased(address indexed tokenAddress, address indexed buyer, uint256 amountTokens, uint256 costWei, uint256 newTotalRaisedWei)'
  ),
  parseAbiItem(
    'event TokenGraduated(address indexed tokenAddress, uint256 totalRaisedWei, uint256 totalTokensSold)'
  ),
  // Canonical Base Mainnet BondingCurveLaunchpadCore.sol (LaunchpadStorage.sol) events
  parseAbiItem(
    'event TokensPurchased(address indexed buyer, uint256 tokensBought, uint256 costWei, uint256 totalRaisedWei, uint256 newSupply)'
  ),
  parseAbiItem(
    'event GraduationTriggered(uint256 totalRaisedWei, uint256 tokensSold, uint256 poolTokens, uint256 poolEth, uint256 feeEth)'
  ),
  parseAbiItem(
    'event LiquidityMigrated(address indexed pool, uint256 poolTokens, uint256 poolEth, uint256 feeEth, address indexed treasury, address indexed lpRecipient)'
  ),
] as const;

export type MirroredLaunchpadEventName =
  | 'TokenCreated'
  | 'TokenPurchased'
  | 'TokenGraduated'
  | 'TokensPurchased'
  | 'GraduationTriggered'
  | 'LiquidityMigrated';

export interface MirroredLaunchpadEvent {
  eventName: MirroredLaunchpadEventName;
  contractAddress: string;
  tokenAddress: string;
  blockNumber: bigint;
  txHash: string;
  logIndex: number;
  buyer?: string;
  creator?: string;
  amountTokensWei?: string;
  costWei?: string;
  newTotalRaisedWei?: string;
  newSupplyWei?: string;
  totalRaisedWei?: string;
  totalTokensSoldWei?: string;
  poolAddress?: string;
  poolEthWei?: string;
  feeEthWei?: string;
  name?: string;
  symbol?: string;
}

export interface BlockSyncWindow {
  fromBlock: bigint;
  toBlock: bigint;
  safeHead: bigint;
}

/**
 * Generates a deterministic RFC-4122-formatted UUID from `(networkId, txHash, logIndex)`.
 * Enables atomic `ON CONFLICT (id) DO NOTHING` idempotency on `public.chain_events` with 0 DDL changes.
 */
export function computeDeterministicChainEventId(
  networkId: string,
  txHash: string,
  logIndex: number
): string {
  const key = `${String(networkId || '').trim().toLowerCase()}:${String(txHash || '').trim().toLowerCase()}:${Math.max(0, Math.floor(Number(logIndex) || 0))}`;
  const hash = crypto.createHash('sha256').update(key).digest('hex');
  // Format first 32 hex chars as UUID v5-style (version 5 nibble, RFC variant nibble)
  const p1 = hash.slice(0, 8);
  const p2 = hash.slice(8, 12);
  const p3 = `5${hash.slice(13, 16)}`;
  const variantNibble = ((parseInt(hash.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  const p4 = `${variantNibble}${hash.slice(17, 20)}`;
  const p5 = hash.slice(20, 32);
  return `${p1}-${p2}-${p3}-${p4}-${p5}`;
}

/**
 * Computes a bounded, reorg-safe incremental `[fromBlock, toBlock]` scan window.
 * Supports optional cold-start `startBlock` (e.g. LAUNCHPAD_DEPLOY_BLOCK) when `lastIndexedBlock === null`.
 * Returns `null` when the cursor is already caught up to `safeHead`.
 */
export function computeIncrementalBlockWindow(params: {
  lastIndexedBlock: bigint | null;
  latestBlock: bigint;
  startBlock?: bigint | null;
  maxBlockSpan?: bigint;
  finalityLag?: bigint;
}): BlockSyncWindow | null {
  const maxSpan = params.maxBlockSpan && params.maxBlockSpan > 0n ? params.maxBlockSpan : 2000n;
  const lag = params.finalityLag !== undefined && params.finalityLag >= 0n ? params.finalityLag : 1n;
  const safeHead = params.latestBlock > lag ? params.latestBlock - lag : 0n;

  if (safeHead <= 0n && params.latestBlock === 0n) return null;

  let fromBlock: bigint;
  if (params.lastIndexedBlock === null) {
    if (params.startBlock !== undefined && params.startBlock !== null && params.startBlock >= 0n) {
      fromBlock = params.startBlock;
    } else {
      fromBlock = safeHead >= maxSpan ? safeHead - maxSpan + 1n : 0n;
    }
  } else {
    fromBlock = params.lastIndexedBlock + 1n;
  }

  if (fromBlock > safeHead) {
    return null;
  }

  const maxTo = fromBlock + maxSpan - 1n;
  const toBlock = maxTo < safeHead ? maxTo : safeHead;
  return { fromBlock, toBlock, safeHead };
}

/**
 * Pure viem Dual-ABI decoder for Legacy `BondingCurveLaunchpad.sol` AND Canonical `BondingCurveLaunchpadCore.sol`.
 * Pass `fallbackTokenAddress` (resolved from `core.token()`) for single-token Core contracts.
 * Returns `null` for unrecognized or malformed logs without throwing.
 */
export function decodeLaunchpadEventLog(
  log: {
    address?: string;
    data: `0x${string}`;
    topics: readonly `0x${string}`[];
    blockNumber?: bigint | null;
    transactionHash?: `0x${string}` | null;
    logIndex?: number | null;
  },
  fallbackTokenAddress?: string | null
): MirroredLaunchpadEvent | null {
  if (!log.topics || log.topics.length === 0 || !log.transactionHash || log.blockNumber === null || log.blockNumber === undefined) {
    return null;
  }
  try {
    const decoded = decodeEventLog({
      abi: LAUNCHPAD_EVENT_ABIS,
      data: log.data,
      topics: log.topics as [`0x${string}`, ...`0x${string}`[]],
      strict: false,
    }) as { eventName?: string; args?: Record<string, any> };

    const args = (decoded.args || {}) as Record<string, any>;
    const cleanFallback =
      typeof fallbackTokenAddress === 'string' && /^0x[a-fA-F0-9]{40}$/.test(fallbackTokenAddress.trim())
        ? fallbackTokenAddress.trim()
        : '';
    const tokenAddress =
      typeof args.tokenAddress === 'string' && args.tokenAddress
        ? args.tokenAddress
        : cleanFallback || String(log.address || '');
    if (!tokenAddress) return null;

    const base = {
      contractAddress: String(log.address || tokenAddress),
      tokenAddress,
      blockNumber: BigInt(log.blockNumber),
      txHash: String(log.transactionHash),
      logIndex: Number(log.logIndex ?? 0),
    };

    // Legacy events
    if (decoded.eventName === 'TokenPurchased') {
      return {
        ...base,
        eventName: 'TokenPurchased',
        buyer: typeof args.buyer === 'string' ? args.buyer : undefined,
        amountTokensWei: args.amountTokens !== undefined ? String(args.amountTokens) : undefined,
        costWei: args.costWei !== undefined ? String(args.costWei) : undefined,
        newTotalRaisedWei: args.newTotalRaisedWei !== undefined ? String(args.newTotalRaisedWei) : undefined,
      };
    }

    if (decoded.eventName === 'TokenGraduated') {
      return {
        ...base,
        eventName: 'TokenGraduated',
        totalRaisedWei: args.totalRaisedWei !== undefined ? String(args.totalRaisedWei) : undefined,
        totalTokensSoldWei: args.totalTokensSold !== undefined ? String(args.totalTokensSold) : undefined,
      };
    }

    if (decoded.eventName === 'TokenCreated') {
      return {
        ...base,
        eventName: 'TokenCreated',
        creator: typeof args.creator === 'string' ? args.creator : undefined,
        name: typeof args.name === 'string' ? args.name : undefined,
        symbol: typeof args.symbol === 'string' ? args.symbol : undefined,
      };
    }

    // Canonical Base Mainnet BondingCurveLaunchpadCore.sol events
    if (decoded.eventName === 'TokensPurchased') {
      return {
        ...base,
        eventName: 'TokensPurchased',
        buyer: typeof args.buyer === 'string' ? args.buyer : undefined,
        amountTokensWei: args.tokensBought !== undefined ? String(args.tokensBought) : undefined,
        costWei: args.costWei !== undefined ? String(args.costWei) : undefined,
        newTotalRaisedWei: args.totalRaisedWei !== undefined ? String(args.totalRaisedWei) : undefined,
        newSupplyWei: args.newSupply !== undefined ? String(args.newSupply) : undefined,
      };
    }

    if (decoded.eventName === 'GraduationTriggered') {
      return {
        ...base,
        eventName: 'GraduationTriggered',
        totalRaisedWei: args.totalRaisedWei !== undefined ? String(args.totalRaisedWei) : undefined,
        totalTokensSoldWei: args.tokensSold !== undefined ? String(args.tokensSold) : undefined,
        poolEthWei: args.poolEth !== undefined ? String(args.poolEth) : undefined,
        feeEthWei: args.feeEth !== undefined ? String(args.feeEth) : undefined,
      };
    }

    if (decoded.eventName === 'LiquidityMigrated') {
      return {
        ...base,
        eventName: 'LiquidityMigrated',
        poolAddress: typeof args.pool === 'string' ? args.pool : undefined,
        poolEthWei: args.poolEth !== undefined ? String(args.poolEth) : undefined,
        feeEthWei: args.feeEth !== undefined ? String(args.feeEth) : undefined,
      };
    }

    return null;
  } catch {
    return null;
  }
}

export function weiStringToEthNumber(weiStr?: string): number {
  if (!weiStr) return 0;
  try {
    const ethNum = Number(formatEther(BigInt(weiStr)));
    return Number.isFinite(ethNum) && ethNum >= 0 ? Math.round(ethNum * 1e6) / 1e6 : 0;
  } catch {
    return 0;
  }
}

/**
 * Persists decoded launchpad events idempotently into `chain_events` and mirrors
 * monotonic state updates (`raised_amount`, `current_supply`, `is_graduated`, `dex_pair_address`)
 * into `token_launches` with 0 DDL changes.
 */
export async function applyMirroredEventsToPostgres(
  pool: { query: (sql: string, params?: unknown[]) => Promise<{ rowCount?: number | null; rows: any[] }> },
  networkId: string,
  events: readonly MirroredLaunchpadEvent[]
): Promise<{ eventsInserted: number; launchesUpdated: number }> {
  let eventsInserted = 0;
  let launchesUpdated = 0;

  for (const ev of events) {
    const eventId = computeDeterministicChainEventId(networkId, ev.txHash, ev.logIndex);
    const eventPayload = {
      tokenAddress: ev.tokenAddress,
      logIndex: ev.logIndex,
      ...(ev.buyer ? { buyer: ev.buyer } : {}),
      ...(ev.creator ? { creator: ev.creator } : {}),
      ...(ev.amountTokensWei ? { amountTokensWei: ev.amountTokensWei } : {}),
      ...(ev.costWei ? { costWei: ev.costWei } : {}),
      ...(ev.newTotalRaisedWei ? { newTotalRaisedWei: ev.newTotalRaisedWei } : {}),
      ...(ev.newSupplyWei ? { newSupplyWei: ev.newSupplyWei } : {}),
      ...(ev.totalRaisedWei ? { totalRaisedWei: ev.totalRaisedWei } : {}),
      ...(ev.totalTokensSoldWei ? { totalTokensSoldWei: ev.totalTokensSoldWei } : {}),
      ...(ev.poolAddress ? { poolAddress: ev.poolAddress } : {}),
      ...(ev.poolEthWei ? { poolEthWei: ev.poolEthWei } : {}),
      ...(ev.feeEthWei ? { feeEthWei: ev.feeEthWei } : {}),
      ...(ev.name ? { name: ev.name } : {}),
      ...(ev.symbol ? { symbol: ev.symbol } : {}),
    };

    const insRes = await pool.query(
      `INSERT INTO chain_events (
         id, network_id, block_number, tx_hash, event_name, contract_address, event_data, indexed_at
       ) VALUES ($1::uuid, $2, $3::bigint, $4, $5, $6, $7::jsonb, NOW())
       ON CONFLICT (id) DO NOTHING`,
      [
        eventId,
        networkId,
        ev.blockNumber.toString(),
        ev.txHash,
        ev.eventName,
        ev.contractAddress,
        JSON.stringify(eventPayload),
      ]
    );
    if ((insRes.rowCount ?? 0) > 0) {
      eventsInserted += 1;
    }

    if ((ev.eventName === 'TokenPurchased' || ev.eventName === 'TokensPurchased') && ev.newTotalRaisedWei) {
      const raisedEth = weiStringToEthNumber(ev.newTotalRaisedWei);
      const supplyNum = ev.newSupplyWei ? weiStringToEthNumber(ev.newSupplyWei) : 0;
      const updRes =
        supplyNum > 0
          ? await pool.query(
              `UPDATE token_launches
               SET raised_amount = GREATEST(COALESCE(raised_amount, 0), $1::numeric),
                   current_supply = GREATEST(COALESCE(current_supply, 0), $2::numeric)
               WHERE LOWER(contract_address) = LOWER($3)`,
              [raisedEth, supplyNum, ev.tokenAddress]
            )
          : await pool.query(
              `UPDATE token_launches
               SET raised_amount = GREATEST(COALESCE(raised_amount, 0), $1::numeric)
               WHERE LOWER(contract_address) = LOWER($2)`,
              [raisedEth, ev.tokenAddress]
            );
      if ((updRes.rowCount ?? 0) > 0) launchesUpdated += 1;
    } else if (ev.eventName === 'TokenGraduated' || ev.eventName === 'GraduationTriggered') {
      const raisedEth = weiStringToEthNumber(ev.totalRaisedWei);
      const updRes = await pool.query(
        `UPDATE token_launches
         SET is_graduated = true,
             graduated_at = COALESCE(graduated_at, NOW()),
             raised_amount = GREATEST(COALESCE(raised_amount, 0), $1::numeric)
         WHERE LOWER(contract_address) = LOWER($2)`,
        [raisedEth, ev.tokenAddress]
      );
      if ((updRes.rowCount ?? 0) > 0) launchesUpdated += 1;
    } else if (ev.eventName === 'LiquidityMigrated' && ev.poolAddress) {
      const updRes = await pool.query(
        `UPDATE token_launches
         SET is_graduated = true,
             graduated_at = COALESCE(graduated_at, NOW()),
             dex_pair_address = COALESCE($1, dex_pair_address)
         WHERE LOWER(contract_address) = LOWER($2)`,
        [ev.poolAddress, ev.tokenAddress]
      );
      if ((updRes.rowCount ?? 0) > 0) launchesUpdated += 1;
    }
  }

  return { eventsInserted, launchesUpdated };
}

export const CHAIN_SYNC_CURSOR_EVENT_NAME = '__CURSOR_CHECKPOINT__' as const;
const ZERO_TX_HASH = '0x0000000000000000000000000000000000000000000000000000000000000000';

export function computeCursorCheckpointId(networkId: string, contractAddress: string): string {
  return computeDeterministicChainEventId(
    networkId,
    `cursor-checkpoint:${String(contractAddress || '').trim().toLowerCase()}`,
    0
  );
}

/**
 * Advances a single deterministic PostgreSQL SSOT cursor checkpoint row per `(networkId, contractAddress)`
 * inside `chain_events` (`ON CONFLICT (id) DO UPDATE`) so quiet 2,000-block windows with 0 contract logs
 * never stall the incremental indexer (0 DDL, 0 table bloat).
 */
export async function upsertChainSyncCursorCheckpoint(
  pool: { query: (sql: string, params?: unknown[]) => Promise<{ rowCount?: number | null; rows: any[] }> },
  networkId: string,
  contractAddress: string,
  syncedToBlock: bigint
): Promise<void> {
  const checkpointId = computeCursorCheckpointId(networkId, contractAddress);
  const payload = {
    cursorCheckpoint: true,
    contractAddress,
    syncedToBlock: syncedToBlock.toString(),
    updatedAt: new Date().toISOString(),
  };
  await pool.query(
    `INSERT INTO chain_events (
       id, network_id, block_number, tx_hash, event_name, contract_address, event_data, indexed_at
     ) VALUES ($1::uuid, $2, $3::bigint, $4, $5, $6, $7::jsonb, NOW())
     ON CONFLICT (id) DO UPDATE SET
       block_number = GREATEST(chain_events.block_number, EXCLUDED.block_number),
       event_data = EXCLUDED.event_data,
       indexed_at = NOW()`,
    [
      checkpointId,
      networkId,
      syncedToBlock.toString(),
      ZERO_TX_HASH,
      CHAIN_SYNC_CURSOR_EVENT_NAME,
      contractAddress,
      JSON.stringify(payload),
    ]
  );
}
