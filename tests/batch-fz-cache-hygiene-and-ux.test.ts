import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { PostgresBountyDbAdapter } from '../packages/db/bounty-repo';

describe('Phase FZ — Data Hygiene, Redis/Edge Caching, Bundle Splitting & UX Hardening', () => {
  const root = path.resolve(import.meta.dir, '..');

  test('FZ-1b: PostgresBountyDbAdapter.listCampaigns returns [] when DB pool is active and 0 rows match', async () => {
    const fakePool = {
      query: async () => ({ rows: [] }),
    } as any;
    const adapter = new PostgresBountyDbAdapter({
      getDbPool: () => fakePool,
      ensureUserEntity: async () => '00000000-0000-4000-8000-000000000001',
      isUuid: (v) => Boolean(v && /^[0-9a-f-]{36}$/i.test(v)),
    });

    const rows = await adapter.listCampaigns('00000000-0000-4000-8000-000000000099');
    expect(rows).toEqual([]);
  });

  test('FZ-1c & FZ-1d: Transparency queries live pg_tables/pg_indexes and Billing removes hardcoded 100% HEALTHY', () => {
    const transparencyRoute = fs.readFileSync(
      path.join(root, 'app/api/system/transparency/route.ts'),
      'utf-8'
    );
    expect(transparencyRoute).toContain('FROM pg_tables');
    expect(transparencyRoute).toContain('FROM pg_indexes');
    expect(transparencyRoute).not.toContain('databaseIndexes: 120');

    const billingPage = fs.readFileSync(path.join(root, 'app/billing/page.tsx'), 'utf-8');
    expect(billingPage).not.toContain('100% HEALTHY');
    expect(billingPage).toContain('MULTI-RPC ACTIVE');
  });

  test('FZ-2: Public API routes use Upstash Redis caching + Cache-Control + POST invalidation', () => {
    const plansRoute = fs.readFileSync(path.join(root, 'app/api/billing/plans/route.ts'), 'utf-8');
    expect(plansRoute).toContain('BILLING_PLANS_CACHE_KEY');
    expect(plansRoute).toContain('upstashRedis.del(BILLING_PLANS_CACHE_KEY)');
    expect(plansRoute).toContain('s-maxage=30');

    const bountyRoute = fs.readFileSync(path.join(root, 'app/api/launchpad/bounty/route.ts'), 'utf-8');
    expect(bountyRoute).toContain('BOUNTY_LIST_CACHE_KEY');
    expect(bountyRoute).toContain('upstashRedis.del(BOUNTY_LIST_CACHE_KEY)');
    expect(bountyRoute).toContain('s-maxage=15');

    const genesisRoute = fs.readFileSync(path.join(root, 'app/api/gamefi/genesis-sbt/route.ts'), 'utf-8');
    expect(genesisRoute).toContain('GENESIS_PUBLIC_CACHE_KEY');
    expect(genesisRoute).toContain('upstashRedis.del(GENESIS_PUBLIC_CACHE_KEY)');

    const marketRoute = fs.readFileSync(path.join(root, 'app/api/agent/marketplace/route.ts'), 'utf-8');
    expect(marketRoute).toContain('MARKETPLACE_CACHE_KEY');
    expect(marketRoute).toContain('upstashRedis.del(MARKETPLACE_CACHE_KEY)');

    const registryRoute = fs.readFileSync(path.join(root, 'app/api/providers/registry/route.ts'), 'utf-8');
    expect(registryRoute).toContain('s-maxage=300');

    const overviewRoute = fs.readFileSync(path.join(root, 'app/api/system/overview/route.ts'), 'utf-8');
    expect(overviewRoute).toContain('SYSTEM_OVERVIEW_CACHE_KEY');
    expect(overviewRoute).toContain('s-maxage=15');

    const chartRoute = fs.readFileSync(path.join(root, 'app/api/market/chart/route.ts'), 'utf-8');
    expect(chartRoute).toContain('market:chart:v1:');
    expect(chartRoute).toContain('upstashRedis.set(chartCacheKey');
  });

  test('FZ-2b: Trading uses adaptive timeframe polling & Transparency does not bypass cache on initial mount', () => {
    const tradingPage = fs.readFileSync(path.join(root, 'app/trading/page.tsx'), 'utf-8');
    expect(tradingPage).toContain('pollIntervalMs');
    expect(tradingPage).toContain('25000');
    expect(tradingPage).toContain('60000');

    const transparencyPage = fs.readFileSync(path.join(root, 'app/transparency/page.tsx'), 'utf-8');
    expect(transparencyPage).toContain('loadTransparency(false, controller.signal)');
    expect(transparencyPage).toContain('loadTransparency(true)');
    expect(transparencyPage).toContain('new AbortController()');
  });

  test('FZ-3: Heavy pages use next/dynamic + lazy ethers + UX hardening (zero alert() in KOL, ?tab= sync in Leaderboard)', () => {
    const launchpadPage = fs.readFileSync(path.join(root, 'app/launchpad/page.tsx'), 'utf-8');
    expect(launchpadPage).toContain("import dynamic from 'next/dynamic'");
    expect(launchpadPage).not.toContain("import { ethers } from 'ethers'");
    expect(launchpadPage).toContain("await import('ethers')");
    expect(launchpadPage).toContain('new AbortController()');
    expect(launchpadPage).toContain('tokensLoadError');

    const billingPage = fs.readFileSync(path.join(root, 'app/billing/page.tsx'), 'utf-8');
    expect(billingPage).toContain("import dynamic from 'next/dynamic'");
    expect(billingPage).not.toContain("import { ethers } from 'ethers'");
    expect(billingPage).toContain("await import('ethers')");

    const agentPage = fs.readFileSync(path.join(root, 'app/agent/page.tsx'), 'utf-8');
    expect(agentPage).toContain("import dynamic from 'next/dynamic'");
    expect(agentPage).toContain('if (!isAdminWeightRole) return;');

    const homePage = fs.readFileSync(path.join(root, 'app/page.tsx'), 'utf-8');
    expect(homePage).toContain("import dynamic from 'next/dynamic'");

    const kolPage = fs.readFileSync(path.join(root, 'app/kol/page.tsx'), 'utf-8');
    expect(kolPage).not.toMatch(/\balert\(/);
    expect(kolPage).toContain('new AbortController()');
    expect(kolPage).toContain('profileFeedback');

    const leaderboardPage = fs.readFileSync(path.join(root, 'app/leaderboard/page.tsx'), 'utf-8');
    expect(leaderboardPage).toContain('window.history.replaceState');
    expect(leaderboardPage).toContain('new AbortController()');
    expect(leaderboardPage).toContain('loadError');

    const propPage = fs.readFileSync(path.join(root, 'app/prop/page.tsx'), 'utf-8');
    expect(propPage).toContain('!state?.treasuryWallet');
    expect(propPage).toContain('new AbortController()');
  });
});
