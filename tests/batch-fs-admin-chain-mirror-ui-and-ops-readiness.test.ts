import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';

const ROOT = process.cwd();

describe('Phase FS: Admin chainEventsMirror UI Card & Operational Go-Live Readiness', () => {
  test('[FS1] AdminOpsHealthPanel renders chainEventsMirror telemetry card cleanly', () => {
    const src = fs.readFileSync(path.join(ROOT, 'app/components/AdminOpsHealthPanel.tsx'), 'utf-8');
    expect(src).toContain('chainEventsMirror?:');
    expect(src).toContain('On-Chain Event Mirror (chain_events)');
    expect(src).toContain('data.chainEventsMirror.launchpadContractConfigured');
    expect(src).toContain('data.chainEventsMirror.totalEvents');
    expect(src).toContain('lastIndexedBlock');
  });

  test('[FS2] Cloudflare Worker & Mainnet preflight runbook stay opt-in until Base Mainnet contract is live', () => {
    const wrangler = fs.readFileSync(path.join(ROOT, 'workers/cloudflare-autopilot-cron/wrangler.jsonc'), 'utf-8');
    expect(wrangler).toContain('"ENABLE_EXECUTION_PULSE": "1"');
    expect(wrangler).not.toContain('"ENABLE_CHAIN_EVENTS_PULSE": "1"');
  });
});
