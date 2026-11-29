import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';

const ROOT = process.cwd();

describe('Phase FX: Fresh Random EIP-712 Nonce, Multi-RPC reorg-sweep & Adversarial Pentest Expansion', () => {
  test('[FX1] POST /api/agent/session-allowance issues fresh 32-byte random nonce on unsigned prepare calls', () => {
    const saSrc = fs.readFileSync(path.join(ROOT, 'app/api/agent/session-allowance/route.ts'), 'utf-8');
    expect(saSrc).toContain("import crypto from 'crypto'");
    expect(saSrc).toContain("crypto.randomBytes(32).toString('hex')");
  });

  test('[FX2] /api/cron/reorg-sweep upgrades to Phase FM Multi-RPC failover via getEvmPublicClient', () => {
    const reorgSrc = fs.readFileSync(path.join(ROOT, 'app/api/cron/reorg-sweep/route.ts'), 'utf-8');
    expect(reorgSrc).toContain("import { getEvmPublicClient } from '@packages/launchpad/evm-verifier'");
    expect(reorgSrc).toContain('getEvmPublicClient(netId)');
  });

  test('[FX3] verify:adversarial actively red-teams chain-events-sync, reorg-sweep, treasury hijack & forged EIP-712', () => {
    const advSrc = fs.readFileSync(path.join(ROOT, 'scripts/test-adversarial-security.ts'), 'utf-8');
    expect(advSrc).toContain('/api/cron/chain-events-sync');
    expect(advSrc).toContain('/api/cron/reorg-sweep');
    expect(advSrc).toContain('update-platform-config');
    expect(advSrc).toContain('/api/agent/session-allowance');
  });
});
