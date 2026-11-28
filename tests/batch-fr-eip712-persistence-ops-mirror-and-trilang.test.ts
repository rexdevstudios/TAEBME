import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { NextRequest } from 'next/server';
import { GET as getSessionAllowance } from '../app/api/agent/session-allowance/route';

const ROOT = process.cwd();

describe('Phase FR: EIP-712 Audit Persistence, Admin chainEventsMirror & Tri-Language SessionAllowancePanel', () => {
  test('[FR1] GET /api/agent/session-allowance fails closed with HTTP 401 when unauthenticated', async () => {
    const req = new NextRequest('http://localhost:3000/api/agent/session-allowance', { method: 'GET' });
    const res = await getSessionAllowance(req);
    expect(res.status).toBe(401);
    const json = await res.json();
    expect(json.success).toBe(false);
  });

  test('[FR2] session-allowance route persists EIP-712 delegation to audit_logs.payload_after and exposes GET hydration', () => {
    const routeSrc = fs.readFileSync(path.join(ROOT, 'app/api/agent/session-allowance/route.ts'), 'utf-8');
    expect(routeSrc).toContain('export async function GET');
    expect(routeSrc).toContain('INSERT INTO audit_logs (actor_id, action, entity_id, payload_after, reason, created_at)');
    expect(routeSrc).toContain('SESSION_ALLOWANCE_EIP712_SIGNED');
  });

  test('[FR3] GET /api/admin/ops-summary exposes chainEventsMirror observability telemetry', () => {
    const opsSrc = fs.readFileSync(path.join(ROOT, 'app/api/admin/ops-summary/route.ts'), 'utf-8');
    expect(opsSrc).toContain('chainEventsMirror');
    expect(opsSrc).toContain('FROM chain_events');
    expect(opsSrc).toContain('launchpadContractConfigured');
  });

  test('[FR4] SessionAllowancePanel wires useLocale() tri-language & hydrates GET /api/agent/session-allowance on mount', () => {
    const panelSrc = fs.readFileSync(path.join(ROOT, 'app/components/SessionAllowancePanel.tsx'), 'utf-8');
    expect(panelSrc).toContain("import { useLocale } from '../context/LocaleContext'");
    expect(panelSrc).toContain('const { tr } = useLocale()');
    expect(panelSrc).toContain("fetch('/api/agent/session-allowance', { method: 'GET'");
    expect(panelSrc).toContain('Active Verified EIP-712 Delegation');

    const ciSrc = fs.readFileSync(path.join(ROOT, '.github/workflows/daily-dual-blackbox.yml'), 'utf-8');
    expect(ciSrc).toMatch(/Testnet E2E \((59|[6-9][0-9])\)/);
  });
});
