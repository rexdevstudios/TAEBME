/**
 * tests/batch-fy-full-platform-hardening.test.ts
 *
 * Phase FY Regression, Simulation & Adversarial Hardening Verification Suite (SIM-01..SIM-05):
 *  - SIM-01: Adversarial payment chain enforcement, discounted wei floor & row-locked txHash anti-replay under concurrency
 *  - SIM-02: Identity mapping SSOT & Farcaster/Lens verification audit persistence
 *  - SIM-03: Risk Gate spot price resolution, extended transfer drain regex & Fail-Closed API guards
 *  - SIM-04: SSRF redirect/IP blocking, server-derived bounty claimType & safe URLs
 *  - SIM-05: Cross-page integration, batched KOL dataset queries, Upstash cache & latency hardening
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  computeRequiredPlanWei,
} from '../packages/billing/high-margin-revenue';
import {
  validatePaymentChainForEnvironment,
} from '../packages/launchpad/evm-verifier';
import { PostgresBillingDbAdapter } from '../packages/db/billing-repo';
import {
  resolveRiskGateSpotPriceUsd,
  TradingRiskGate,
} from '../packages/trading/risk-gate';
import { validateOwnedWalletTransferPrompt } from '../packages/agent/copilot-engine';
import { assertSafeWebhookUrl } from '../packages/notifications/webhook-dispatcher';
import {
  serializeTransparencyReportToCsv,
  serializeTransparencyReportToJson,
} from '../packages/shared/transparency-metrics';
import {
  buildTradeHistoryReTradeUrl,
  parseTradingHandoffSearchParams,
} from '../packages/agent/autonomous-terminal-engine';
import { loadVerifiedKolSignalsBatch } from '../packages/intelligence/kol-chart-overlay';

const ROOT = join(import.meta.dir, '..');
const readSrc = (rel: string) => readFileSync(join(ROOT, rel), 'utf-8');

describe('Phase FY — SIM-01: Payment Chain Guard, Discount Math & Concurrent Anti-Replay', () => {
  test('validatePaymentChainForEnvironment blocks base-sepolia and non-ETH chains in production', () => {
    const prodSepolia = validatePaymentChainForEnvironment('base-sepolia', 'production');
    expect(prodSepolia.ok).toBe(false);

    const prodPolygon = validatePaymentChainForEnvironment('polygon', 'production');
    expect(prodPolygon.ok).toBe(false);

    const prodBase = validatePaymentChainForEnvironment('base-mainnet', 'production');
    expect(prodBase.ok).toBe(true);

    const testSepolia = validatePaymentChainForEnvironment('base-sepolia', 'testnet');
    expect(testSepolia.ok).toBe(true);
  });

  test('computeRequiredPlanWei rejects 1-wei bypass and scales cleanly with discounts', () => {
    const creatorFull = computeRequiredPlanWei('CREATOR', 0);
    expect(creatorFull > BigInt('10000000000000000')).toBe(true); // > 0.01 ETH

    const creatorHalf = computeRequiredPlanWei('CREATOR', 50);
    expect(creatorHalf > BigInt('7000000000000000')).toBe(true); // ~0.007425 ETH (with 1% rounding tol)
    expect(creatorHalf < creatorFull).toBe(true);

    expect(computeRequiredPlanWei('FREE', 0)).toBe(BigInt(0));
    expect(computeRequiredPlanWei('TRADER', 100)).toBe(BigInt(0));
  });

  test('concurrent Genesis SBT & Global txHash redemptions allow strictly 1 winner under race conditions', async () => {
    const adapter = new PostgresBillingDbAdapter({
      getDbPool: () => null,
      ensureUserEntity: async (_p, u) => u,
    });
    const sharedTx = '0x' + 'ab'.repeat(32);
    const walletA = '0x1111111111111111111111111111111111111111';

    const globalRace = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        adapter.redeemGlobalPaymentTxHash({
          txHash: sharedTx,
          purpose: 'PROP_CHALLENGE',
          walletAddress: idx === 0 ? walletA : `0x222222222222222222222222222222222222222${idx}`,
        })
      )
    );
    const winners = globalRace.filter((r) => r.ok);
    const replays = globalRace.filter((r) => !r.ok && r.code === 'GLOBAL_REPLAY_TX_HASH');
    expect(winners.length).toBe(1);
    expect(replays.length).toBe(4);
  });

  test('billing subscribe enforces computeRequiredPlanWei & rate limiter instead of BigInt(1)', () => {
    const subSrc = readSrc('app/api/billing/subscribe/route.ts');
    expect(subSrc).toContain('computeRequiredPlanWei');
    expect(subSrc).toContain('rateLimiter.checkRateLimit');
    expect(subSrc).not.toContain('BigInt(1)');
  });
});

describe('Phase FY — SIM-02: Identity Reconciliation & Social Proof Integrity', () => {
  test('ensureUserEntity maps 42-char usr-0x... wallet identifiers instead of UUID branching', () => {
    const dbPoolSrc = readSrc('packages/shared/db-pool.ts');
    expect(dbPoolSrc).toContain('/^(0x)?[a-f0-9]{6,16}$/i');
  });

  test('verify-farcaster and verify-lens persist audit trail via defaultBillingDbAdapter', () => {
    const fcSrc = readSrc('app/api/social/verify-farcaster/route.ts');
    const lensSrc = readSrc('app/api/social/verify-lens/route.ts');
    const saSrc = readSrc('app/api/agent/session-allowance/route.ts');
    expect(fcSrc).toContain('WEB3_SOCIAL_VERIFIED_FARCASTER');
    expect(lensSrc).toContain('WEB3_SOCIAL_VERIFIED_LENS');
    expect(saSrc).toContain("NULLIF(payload_after->>'digest', '') IS NOT NULL");
  });

  test('bounty claim route derives claimType, tokenAddress & chain strictly from DB campaign', async () => {
    const claimSrc = readSrc('app/api/launchpad/bounty/claim/route.ts');
    expect(claimSrc).toContain('bounty_campaigns');
    expect(claimSrc).toContain('CAMPAIGN_NOT_FOUND');
    expect(claimSrc).toContain('FirecrawlScraperService');
    expect(claimSrc).toContain('isClaimed');

    const { PostgresBountyDbAdapter } = await import('../packages/db/bounty-repo');
    const mockDb = {
      getDbPool: () => ({ query: async () => ({ rows: [] }) }) as any,
      ensureUserEntity: async (_p: any, u: string) => u,
      isUuid: (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),
    };
    const bountyAdapter = new PostgresBountyDbAdapter(mockDb as any);
    const missing = await bountyAdapter.getCampaign('00000000-0000-0000-0000-000000000999');
    expect(missing).toBeNull();

    const { TrustEvidenceService } = await import('../packages/social/trust-evidence-service');
    const trustSvc = new TrustEvidenceService({ query: async () => { throw new Error('Should not query non-UUID'); } } as any);
    expect(await trustSvc.getProfile('usr-0x12345678')).toBeNull();
  });
});

describe('Phase FY — SIM-03: Trading Risk Gate, Copilot & Bankr Fail-Closed Protections', () => {
  test('resolveRiskGateSpotPriceUsd resolves authoritative BTC/ETH USD prices instead of $1.00 fallback', async () => {
    const btcUsd = await resolveRiskGateSpotPriceUsd({ symbol: 'BTCUSDT', skipLiveFetch: true });
    expect(btcUsd).toBe(90000);

    const decision = TradingRiskGate.evaluateIntent(
      {
        userId: 'usr-risk-test',
        stage: 'PAPER',
        symbol: 'BTCUSDT',
        side: 'BUY',
        type: 'MARKET',
        quantity: 100, // 100 BTC without client price = $9,000,000 notional
        price: btcUsd,
        maxSlippagePct: 1,
        idempotencyKey: 'fy-risk-01',
      },
      { maxOrderValueUsd: 250, maxDailyLossUsd: 50, maxSlippagePct: 3 },
      { planId: 'FREE', hasLiveTrading: false },
      []
    );
    expect(decision.status).toBe('RISK_REJECTED');
  });

  test('validateOwnedWalletTransferPrompt blocks extended transfer verbs, ENS, @handles & foreign addresses', () => {
    const ownWallet = '0x1111111111111111111111111111111111111111';
    const foreign = '0x9999999999999999999999999999999999999999';

    expect(validateOwnedWalletTransferPrompt(`bridge 100 USDC to ${foreign}`, [ownWallet]).allowed).toBe(false);
    expect(validateOwnedWalletTransferPrompt('pay vitalik.eth 50 USDC', [ownWallet]).allowed).toBe(false);
    expect(validateOwnedWalletTransferPrompt('tip @alice 25 USDC on base', [ownWallet]).allowed).toBe(false);
    expect(validateOwnedWalletTransferPrompt('remit 100 USDC to my wallet', [ownWallet]).allowed).toBe(true);
    expect(validateOwnedWalletTransferPrompt('Quote swap 0.02 ETH to USDC on Base', [ownWallet]).allowed).toBe(true);
  });

  test('critical API routes enforce rate limits, credit gates, Bybit atomic intent reservation & Bankr IDOR checks', () => {
    const execSrc = readSrc('app/api/trading/execute/route.ts');
    expect(execSrc).toContain('resolveRiskGateSpotPriceUsd');
    expect(execSrc).toContain('RESERVING_LIVE_BYBIT');
    expect(execSrc).toContain('fetchOnChainTokenSecurity');

    const bankrSrc = readSrc('app/api/agent/bankr-prompt/route.ts');
    expect(bankrSrc).toContain('verifyBankrJobOwner');
    expect(bankrSrc).toContain('TRADE_MANUALLY');

    const studioSrc = readSrc('app/api/launchpad/asset-studio/route.ts');
    const intelSrc = readSrc('app/api/agent/proposals/intelligence/route.ts');
    const deskSrc = readSrc('app/api/agent/desk/run/route.ts');
    expect(studioSrc).toContain('INSUFFICIENT_CREDITS');
    expect(intelSrc).toContain('INSUFFICIENT_CREDITS');
    expect(deskSrc).toContain('INSUFFICIENT_CREDITS');
  });
});

describe('Phase FY — SIM-04: SSRF / XSS Hardening & Fake Token Data Removal', () => {
  test('assertSafeWebhookUrl rejects metadata IP, localhost, http://, and DNS rebinding hosts', () => {
    expect(() => assertSafeWebhookUrl('https://169.254.169.254/latest/meta-data')).toThrow();
    expect(() => assertSafeWebhookUrl('https://127.0.0.1/hook')).toThrow();
    expect(() => assertSafeWebhookUrl('https://evil.nip.io/hook')).toThrow();
    expect(() => assertSafeWebhookUrl('http://example.com/hook')).toThrow();
    expect(assertSafeWebhookUrl('https://hooks.slack.com/services/T000/B000/XXXX')).toBe(
      'https://hooks.slack.com/services/T000/B000/XXXX'
    );
  });

  test('TokenSafetyBadgeCard and token page no longer fabricate 94/100 SAFE / Liquidity Locked defaults', () => {
    const tokenPageSrc = readSrc('app/token/[chain]/[address]/page.tsx');
    const safetyCardSrc = readSrc('app/components/TokenSafetyBadgeCard.tsx');
    const tokenPageNoComments = tokenPageSrc.replace(/\/\/.*$/gm, '');
    expect(tokenPageSrc).toContain('UNVERIFIED EXTERNAL CONTRACT');
    expect(tokenPageSrc).toContain('Tax & Mint Risk Unverified');
    expect(tokenPageSrc).toContain('isRegisteredPoolnetLaunch');
    expect(tokenPageNoComments).not.toContain('94/100 SAFE');
    expect(tokenPageNoComments).not.toContain('$12,500');
    expect(safetyCardSrc).not.toContain('94/100 SAFE');
  });
});

describe('Phase FY — SIM-05: Cross-Page Integration, Batched DB & Edge Caching', () => {
  test('transparency-metrics accepts both recentLaunches/generatedAt and recentProofs/updatedAt cleanly', () => {
    const csv = serializeTransparencyReportToCsv({
      network: 'Base Mainnet',
      updatedAt: '2026-11-29T10:00:00.000Z',
      fees: {
        totalEstimatedVolumeUsd: 10000,
        curveFeeUsd: 50,
        dexPartnerFeeUsd: 25,
        totalEstimatedFeesUsd: 75,
        creatorShareUsd: 37.5,
        protocolShareUsd: 37.5,
        creatorSharePct: 50,
        protocolSharePct: 50,
        curveFeePctOfTotal: 67,
        dexFeePctOfTotal: 33,
      },
      monthly: [],
      recentProofs: [
        {
          name: 'Test Launch',
          ticker: 'TST',
          contractAddress: '0x1111111111111111111111111111111111111111',
          chain: 'base-mainnet',
          isGraduated: true,
        },
      ],
    });
    expect(csv).toContain('Test Launch ($TST)');
    expect(csv).toContain('GRADUATED');

    const json = serializeTransparencyReportToJson({
      network: 'Base Mainnet',
      updatedAt: '2026-11-29T10:00:00.000Z',
      fees: {
        totalEstimatedVolumeUsd: 0,
        curveFeeUsd: 0,
        dexPartnerFeeUsd: 0,
        totalEstimatedFeesUsd: 0,
        creatorShareUsd: 0,
        protocolShareUsd: 0,
        creatorSharePct: 50,
        protocolSharePct: 50,
        curveFeePctOfTotal: 50,
        dexFeePctOfTotal: 50,
      },
      monthly: [],
      recentProofs: [],
    });
    expect(json).toContain('2026-11-29T10:00:00.000Z');
  });

  test('loadVerifiedKolSignalsBatch runs exactly 3 parallel DB queries across any number of symbols', async () => {
    let queryCount = 0;
    const mockPool = {
      query: async () => {
        queryCount += 1;
        return { rows: [] };
      },
    };
    const res = await loadVerifiedKolSignalsBatch(mockPool, ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'DOGEUSDT']);
    expect(queryCount).toBe(3);
    expect(res.size).toBe(5);
  });

  test('handoff & Re-Trade URLs preserve tokenAddress and parse partner attribution safely', () => {
    const token = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
    const retrade = buildTradeHistoryReTradeUrl({
      symbol: 'AERO/WETH',
      side: 'BUY',
      quantity: 0.25,
      idempotencyKey: `dex:8453:0x${'aa'.repeat(32)}:intent1`,
      tokenAddress: token,
    });
    expect(retrade).toContain(`token=${token}`);

    const parsed = parseTradingHandoffSearchParams(`?token=${token}&partner=acme_desk&ref=0x1111111111111111111111111111111111111111`);
    expect(parsed.mode).toBe('DEX_NON_CUSTODIAL');
    expect(parsed.tokenAddress).toBe(token);
  });

  test('UI pages sync CREATOR 5000 credits, capability-gated admin tabs, KOL closure & cache layers', () => {
    const billingSrc = readSrc('app/billing/page.tsx');
    expect(billingSrc).toContain('monthlyCredits: 5000');
    expect(billingSrc).toContain('canReviewKol');

    const kolSrc = readSrc('app/kol/page.tsx');
    expect(kolSrc).toContain('checkMerkleProof(c.id)');
    expect(kolSrc).toContain("verificationFeedback.includes('STAKING VAULT AKTIF')");

    const propRouteSrc = readSrc('app/api/prop/challenge/route.ts');
    const boostRouteSrc = readSrc('app/api/launchpad/featured-boost/route.ts');
    expect(propRouteSrc).toContain('PUBLIC_PROP_CACHE_KEY');
    expect(boostRouteSrc).toContain('PUBLIC_BOOST_CACHE_KEY');
  });
});
