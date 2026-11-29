import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { NextRequest } from 'next/server';
import { encodeAbiParameters, encodeEventTopics, parseAbiParameters } from 'viem';
import {
  LAUNCHPAD_EVENT_ABIS,
  applyMirroredEventsToPostgres,
  computeIncrementalBlockWindow,
  decodeLaunchpadEventLog,
} from '../packages/launchpad/chain-event-mirror';
import { DELETE as deleteSessionAllowance } from '../app/api/agent/session-allowance/route';

const ROOT = process.cwd();

describe('Phase FV: Dual-ABI Core Event Mirror, Cold-Start startBlock, EIP-712 Revoke & LIKELY_REVERT Guard', () => {
  test('[FV1] decodeLaunchpadEventLog & applyMirroredEventsToPostgres decode BondingCurveLaunchpadCore TokensPurchased & LiquidityMigrated -> dex_pair_address', async () => {
    const coreAddr = '0x3333333333333333333333333333333333333333';
    const boundToken = '0x5aFe000000000000000000000000000000000203';
    const buyerAddr = '0x2222222222222222222222222222222222222222';
    const poolAddr = '0x7777777777777777777777777777777777777777';
    const treasuryAddr = '0x8888888888888888888888888888888888888888';
    const deadAddr = '0x000000000000000000000000000000000000dEaD';
    const tx1 = ('0x' + 'aa'.repeat(32)) as `0x${string}`;
    const tx2 = ('0x' + 'bb'.repeat(32)) as `0x${string}`;

    const buyTopics = encodeEventTopics({
      abi: LAUNCHPAD_EVENT_ABIS,
      eventName: 'TokensPurchased',
      args: { buyer: buyerAddr },
    });
    const buyData = encodeAbiParameters(
      parseAbiParameters('uint256, uint256, uint256, uint256'),
      [5_000_000n * 10n ** 18n, 1_000_000_000_000_000_000n, 4_500_000_000_000_000_000n, 120_000_000n * 10n ** 18n]
    );

    const decodedBuy = decodeLaunchpadEventLog(
      { address: coreAddr, topics: buyTopics as `0x${string}`[], data: buyData, blockNumber: 20001n, transactionHash: tx1, logIndex: 0 },
      boundToken
    );
    expect(decodedBuy?.eventName).toBe('TokensPurchased');
    expect(decodedBuy?.tokenAddress).toBe(boundToken);
    expect(decodedBuy?.newTotalRaisedWei).toBe('4500000000000000000');

    const migTopics = encodeEventTopics({
      abi: LAUNCHPAD_EVENT_ABIS,
      eventName: 'LiquidityMigrated',
      args: { pool: poolAddr, treasury: treasuryAddr, lpRecipient: deadAddr },
    });
    const migData = encodeAbiParameters(
      parseAbiParameters('uint256, uint256, uint256'),
      [331_103_678n * 10n ** 18n, 23_760_000_000_000_000_000n, 240_000_000_000_000_000n]
    );
    const decodedMig = decodeLaunchpadEventLog(
      { address: coreAddr, topics: migTopics as `0x${string}`[], data: migData, blockNumber: 20050n, transactionHash: tx2, logIndex: 1 },
      boundToken
    );
    expect(decodedMig?.eventName).toBe('LiquidityMigrated');
    expect(decodedMig?.poolAddress?.toLowerCase()).toBe(poolAddr.toLowerCase());

    const sqlCalls: string[] = [];
    const mockPool = {
      query: async (sql: string) => {
        sqlCalls.push(sql);
        return { rowCount: 1, rows: [] };
      },
    };
    const res = await applyMirroredEventsToPostgres(mockPool, 'base-mainnet', [decodedBuy!, decodedMig!]);
    expect(res.eventsInserted).toBe(2);
    expect(res.launchesUpdated).toBe(2);
    expect(sqlCalls.some((q) => q.includes('current_supply = GREATEST'))).toBe(true);
    expect(sqlCalls.some((q) => q.includes('dex_pair_address = COALESCE'))).toBe(true);
  });

  test('[FV2] computeIncrementalBlockWindow honors cold-start startBlock without missing early deploy events', () => {
    const win = computeIncrementalBlockWindow({
      lastIndexedBlock: null,
      latestBlock: 50000n,
      startBlock: 12000n,
      maxBlockSpan: 2000n,
      finalityLag: 1n,
    });
    expect(win?.fromBlock).toBe(12000n);
    expect(win?.toBlock).toBe(13999n);
  });

  test('[FV3] DELETE /api/agent/session-allowance fails closed 401 when unauthenticated and UI wires Revoke + LIKELY_REVERT guard', async () => {
    const req = new NextRequest('http://localhost:3000/api/agent/session-allowance', { method: 'DELETE' });
    const res = await deleteSessionAllowance(req);
    expect(res.status).toBe(401);

    const panelSrc = fs.readFileSync(path.join(ROOT, 'app/components/SessionAllowancePanel.tsx'), 'utf-8');
    expect(panelSrc).toContain("method: 'DELETE'");
    expect(panelSrc).toContain('Revoke Delegation');

    const tradingSrc = fs.readFileSync(path.join(ROOT, 'app/trading/page.tsx'), 'utf-8');
    expect(tradingSrc).toContain('confirmLikelyRevertOverride');
    expect(tradingSrc).toContain('Confirm Pre-Flight Warning Above to Unlock Sign');

    const ciSrc = fs.readFileSync(path.join(ROOT, '.github/workflows/daily-dual-blackbox.yml'), 'utf-8');
    expect(ciSrc).toMatch(/Testnet E2E \(6[0-9]\)/);
  });
});
