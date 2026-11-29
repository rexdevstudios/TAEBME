/**
 * app/api/cron/chain-events-sync/route.ts
 *
 * Vercel-Native Stateless Incremental On-Chain Event Mirror Cron (Phase FN).
 * - Strictly fail-closed via `Authorization: Bearer <CRON_SECRET>` (`isCronAuthorized`).
 * - 100% read-only on-chain `eth_getLogs` using Phase FM Multi-RPC `fallback()`.
 * - Mirrors `TokenCreated`, `TokenPurchased`, and `TokenGraduated` into Neon PostgreSQL
 *   (`chain_events` + `token_launches`) with deterministic UUID `ON CONFLICT` idempotency.
 */

import { NextRequest, NextResponse } from 'next/server';
import { parseAbi } from 'viem';
import { isCronAuthorized } from '@packages/auth/cron-auth';
import { defaultBillingDbAdapter, getDbPool } from '@packages/shared/db-pool';
import { getAppEnvironment } from '@packages/shared/env-config';
import { getEvmPublicClient } from '@packages/launchpad/evm-verifier';
import {
  applyMirroredEventsToPostgres,
  computeIncrementalBlockWindow,
  decodeLaunchpadEventLog,
  upsertChainSyncCursorCheckpoint,
  type MirroredLaunchpadEvent,
} from '@packages/launchpad/chain-event-mirror';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const startMs = performance.now();

  if (!isCronAuthorized(req)) {
    return NextResponse.json(
      {
        success: false,
        error: 'UNAUTHORIZED: Valid Authorization: Bearer <CRON_SECRET> header is required',
        timestamp: new Date().toISOString(),
      },
      { status: 401 }
    );
  }

  try {
    const { searchParams } = new URL(req.url);
    const explicitChainId = Number(process.env.NEXT_PUBLIC_DEFAULT_CHAIN_ID || '');
    const defaultNet =
      getAppEnvironment() === 'testnet' || explicitChainId === 84532 ? 'base-sepolia' : 'base-mainnet';
    const networkId = (searchParams.get('networkId') || defaultNet).trim().toLowerCase();
    const overrideContract = (searchParams.get('contractAddress') || '').trim();

    const platformCfg = await defaultBillingDbAdapter.getPlatformFeeAndRiskConfig().catch(() => null);
    const launchpadContract =
      /^0x[a-fA-F0-9]{40}$/.test(overrideContract)
        ? overrideContract
        : platformCfg?.launchpadContractAddress && /^0x[a-fA-F0-9]{40}$/.test(platformCfg.launchpadContractAddress)
          ? platformCfg.launchpadContractAddress
          : null;

    if (!launchpadContract) {
      return NextResponse.json(
        {
          success: true,
          data: {
            status: 'SKIPPED_NO_CONTRACT',
            networkId,
            elapsedMs: Math.round(performance.now() - startMs),
          },
          timestamp: new Date().toISOString(),
        },
        { status: 200 }
      );
    }

    const pool = getDbPool();
    if (!pool) {
      return NextResponse.json(
        {
          success: false,
          error: 'DATABASE_UNAVAILABLE: PostgreSQL SSOT pool is not connected',
          timestamp: new Date().toISOString(),
        },
        { status: 503 }
      );
    }

    const client = getEvmPublicClient(networkId);
    if (!client) {
      return NextResponse.json(
        {
          success: false,
          error: `UNSUPPORTED_NETWORK: No EVM RPC client configured for '${networkId}'`,
          timestamp: new Date().toISOString(),
        },
        { status: 400 }
      );
    }

    const [cursorRes, latestBlock] = await Promise.all([
      pool.query(
        `SELECT MAX(block_number)::text AS last_block
         FROM chain_events
         WHERE network_id = $1`,
        [networkId]
      ),
      client.getBlockNumber(),
    ]);

    const rawLast = cursorRes.rows[0]?.last_block;
    let cursorBlock = rawLast !== null && rawLast !== undefined ? BigInt(rawLast) : null;

    const rawStartBlock = (searchParams.get('startBlock') || process.env.LAUNCHPAD_DEPLOY_BLOCK || '').trim();
    const startBlock = /^\d+$/.test(rawStartBlock) ? BigInt(rawStartBlock) : null;

    const firstWindow = computeIncrementalBlockWindow({
      lastIndexedBlock: cursorBlock,
      latestBlock,
      startBlock,
      maxBlockSpan: 2000n,
      finalityLag: 1n,
    });

    if (!firstWindow) {
      return NextResponse.json(
        {
          success: true,
          data: {
            status: 'CAUGHT_UP',
            networkId,
            launchpadContract,
            latestBlock: latestBlock.toString(),
            lastIndexedBlock: cursorBlock?.toString() ?? null,
            logsScanned: 0,
            eventsInserted: 0,
            launchesUpdated: 0,
            chunksProcessed: 0,
            elapsedMs: Math.round(performance.now() - startMs),
          },
          timestamp: new Date().toISOString(),
        },
        { status: 200 }
      );
    }

    // Best-effort resolve bound token() for single-token BondingCurveLaunchpadCore contracts
    let boundTokenAddress: string | null = null;
    try {
      const resolved = await (client.readContract as any)({
        address: launchpadContract as `0x${string}`,
        abi: parseAbi(['function token() view returns (address)']),
        functionName: 'token',
      });
      if (typeof resolved === 'string' && /^0x[a-fA-F0-9]{40}$/.test(resolved) && resolved !== '0x0000000000000000000000000000000000000000') {
        boundTokenAddress = resolved;
      }
    } catch {
      // Legacy multi-token contract does not expose token() — safe no-op
    }

    const maxChunks = 3;
    const timeBudgetMs = 8_000;
    let chunksProcessed = 0;
    let totalLogsScanned = 0;
    let totalEventsDecoded = 0;
    let totalEventsInserted = 0;
    let totalLaunchesUpdated = 0;
    let overallFromBlock: bigint = firstWindow.fromBlock;
    let overallToBlock: bigint = firstWindow.toBlock;

    let currentWindow: ReturnType<typeof computeIncrementalBlockWindow> = firstWindow;
    while (currentWindow && chunksProcessed < maxChunks) {
      const rawLogs = await client.getLogs({
        address: launchpadContract as `0x${string}`,
        fromBlock: currentWindow.fromBlock,
        toBlock: currentWindow.toBlock,
      });

      const decodedEvents: MirroredLaunchpadEvent[] = [];
      for (const log of rawLogs) {
        const rawTopics = Array.isArray((log as any).topics) ? ((log as any).topics as readonly `0x${string}`[]) : [];
        const parsed = decodeLaunchpadEventLog(
          {
            address: log.address,
            data: log.data,
            topics: rawTopics,
            blockNumber: log.blockNumber,
            transactionHash: log.transactionHash,
            logIndex: log.logIndex,
          },
          boundTokenAddress
        );
        if (parsed) decodedEvents.push(parsed);
      }

      const applied = await applyMirroredEventsToPostgres(pool, networkId, decodedEvents);
      // Advance PostgreSQL SSOT cursor checkpoint even on 0-log quiet windows to prevent infinite stall
      await upsertChainSyncCursorCheckpoint(pool, networkId, launchpadContract, currentWindow.toBlock);

      totalLogsScanned += rawLogs.length;
      totalEventsDecoded += decodedEvents.length;
      totalEventsInserted += applied.eventsInserted;
      totalLaunchesUpdated += applied.launchesUpdated;
      overallToBlock = currentWindow.toBlock;
      cursorBlock = currentWindow.toBlock;
      chunksProcessed += 1;

      if (performance.now() - startMs >= timeBudgetMs) {
        break;
      }

      currentWindow = computeIncrementalBlockWindow({
        lastIndexedBlock: cursorBlock,
        latestBlock,
        maxBlockSpan: 2000n,
        finalityLag: 1n,
      });
    }

    return NextResponse.json(
      {
        success: true,
        data: {
          status: 'SYNCED',
          networkId,
          launchpadContract,
          fromBlock: overallFromBlock.toString(),
          toBlock: overallToBlock.toString(),
          latestBlock: latestBlock.toString(),
          chunksProcessed,
          logsScanned: totalLogsScanned,
          eventsDecoded: totalEventsDecoded,
          eventsInserted: totalEventsInserted,
          launchesUpdated: totalLaunchesUpdated,
          elapsedMs: Math.round(performance.now() - startMs),
        },
        timestamp: new Date().toISOString(),
      },
      { status: 200 }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      {
        success: false,
        error: err instanceof Error ? err.message : 'CHAIN_EVENTS_SYNC_FAILED',
        timestamp: new Date().toISOString(),
      },
      { status: 500 }
    );
  }
}
