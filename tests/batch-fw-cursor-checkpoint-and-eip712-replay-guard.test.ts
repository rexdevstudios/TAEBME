import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import {
  CHAIN_SYNC_CURSOR_EVENT_NAME,
  computeCursorCheckpointId,
  upsertChainSyncCursorCheckpoint,
} from '../packages/launchpad/chain-event-mirror';

const ROOT = process.cwd();

describe('Phase FW: Anti-Stall Cursor Checkpoint & EIP-712 Digest Anti-Replay Guard', () => {
  test('[FW1] computeCursorCheckpointId & upsertChainSyncCursorCheckpoint advance cursor monotonically via ON CONFLICT DO UPDATE', async () => {
    const contract = '0x5aFe000000000000000000000000000000000203';
    const id1 = computeCursorCheckpointId('base-mainnet', contract);
    const id2 = computeCursorCheckpointId('BASE-MAINNET', contract.toLowerCase());
    expect(id1).toBe(id2);

    const executed: Array<{ sql: string; params?: unknown[] }> = [];
    const mockPool = {
      query: async (sql: string, params?: unknown[]) => {
        executed.push({ sql, params });
        return { rowCount: 1, rows: [] };
      },
    };

    await upsertChainSyncCursorCheckpoint(mockPool, 'base-mainnet', contract, 14000n);
    expect(executed.length).toBe(1);
    expect(executed[0].sql).toContain('ON CONFLICT (id) DO UPDATE');
    expect(executed[0].sql).toContain('GREATEST(chain_events.block_number, EXCLUDED.block_number)');
    expect(executed[0].params?.[4]).toBe(CHAIN_SYNC_CURSOR_EVENT_NAME);
    expect(executed[0].params?.[2]).toBe('14000');
  });

  test('[FW2] chain-events-sync uses bounded multi-chunk loop with checkpoint upsert and ops-summary excludes checkpoints from event count', () => {
    const cronSrc = fs.readFileSync(path.join(ROOT, 'app/api/cron/chain-events-sync/route.ts'), 'utf-8');
    expect(cronSrc).toContain('upsertChainSyncCursorCheckpoint');
    expect(cronSrc).toContain('maxChunks = 3');
    expect(cronSrc).toContain('chunksProcessed');

    const opsSrc = fs.readFileSync(path.join(ROOT, 'app/api/admin/ops-summary/route.ts'), 'utf-8');
    expect(opsSrc).toContain("COUNT(*) FILTER (WHERE event_name <> '__CURSOR_CHECKPOINT__')");
  });

  test('[FW3] POST /api/agent/session-allowance enforces HTTP 409 REPLAYED_EIP712_DIGEST and CI tracks 61 E2E assertions', () => {
    const saSrc = fs.readFileSync(path.join(ROOT, 'app/api/agent/session-allowance/route.ts'), 'utf-8');
    expect(saSrc).toContain('REPLAYED_EIP712_DIGEST');
    expect(saSrc).toContain('{ status: 409 }');

    const ciSrc = fs.readFileSync(path.join(ROOT, '.github/workflows/daily-dual-blackbox.yml'), 'utf-8');
    expect(ciSrc).toMatch(/Testnet E2E \(61\)/);
  });
});
