/**
 * packages/db/billing-repo.ts
 *
 * Modular Domain Repository for Subscriptions, Credit Ledger, Capacity Add-Ons,
 * Plan Discounts, Platform Fee/Risk Config, User Risk Limits, 24h Exposure, & Security Activity.
 * Extracted from packages/shared/db-pool.ts (Phase AI2) with zero breaking changes via barrel facade.
 */

import crypto from 'crypto';
import type { Pool } from 'pg';
import { compute24hRiskExposure } from '../trading/risk-gate';
import {
  filterActiveFeaturedBoosts,
  type FeaturedBoostRecord,
} from '../billing/high-margin-revenue';
import {
  computeMarketplaceSplit,
  type SignalPresetListing,
} from '../agent/signal-marketplace';
import {
  GENESIS_SBT_REFERRAL_BONUS_CREDITS,
  GENESIS_SBT_SUPPLY_CAP,
  GENESIS_SBT_WELCOME_CREDITS,
  computeGenesisReferralLeaderboard,
  type GenesisReferralLeaderRow,
  type GenesisSbtMintRecord,
} from '../billing/genesis-sbt';
import {
  PROP_CHALLENGE_RULES,
  evaluatePropChallengeMetrics,
  type PropChallengeRecord,
  type PropTradeSample,
} from '../trading/prop-challenge';
import type { WhiteLabelPartnerConfig } from '../billing/whitelabel-partner';
import {
  PlanId,
  BillingDbAdapter,
  UserRiskPolicy,
  UserAddonSlots,
  CapacityAddonType,
  CAPACITY_ADDON_CATALOG,
  SubscriptionsEngine,
} from '../billing/subscriptions-engine';

export interface BillingRepoDeps {
  getDbPool: () => Pool | null;
  ensureUserEntity: (pool: Pool, userIdentifier: string) => Promise<string>;
}

let registeredDeps: BillingRepoDeps | null = null;

export function registerBillingRepoDeps(deps: BillingRepoDeps): void {
  registeredDeps = deps;
}

export interface SubscriptionRecord {
  id: string;
  userId: string;
  planId: PlanId;
  status: 'ACTIVE' | 'SUSPENDED' | 'EXPIRED' | 'CANCELLED';
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  credits: number;
}

export interface AiFeatureWeights {
  arkham: number;
  firecrawl: number;
  ohlcv: number;
  defillama: number;
}

export const DEFAULT_AI_FEATURE_WEIGHTS: AiFeatureWeights = {
  arkham: 0.35,
  firecrawl: 0.25,
  ohlcv: 0.25,
  defillama: 0.15,
};

function normalizeAiFeatureWeights(raw?: Partial<AiFeatureWeights> | null): AiFeatureWeights {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_AI_FEATURE_WEIGHTS };
  const a = Number.isFinite(Number(raw.arkham)) ? Math.max(0, Number(raw.arkham)) : DEFAULT_AI_FEATURE_WEIGHTS.arkham;
  const f = Number.isFinite(Number(raw.firecrawl)) ? Math.max(0, Number(raw.firecrawl)) : DEFAULT_AI_FEATURE_WEIGHTS.firecrawl;
  const o = Number.isFinite(Number(raw.ohlcv)) ? Math.max(0, Number(raw.ohlcv)) : DEFAULT_AI_FEATURE_WEIGHTS.ohlcv;
  const d = Number.isFinite(Number(raw.defillama)) ? Math.max(0, Number(raw.defillama)) : DEFAULT_AI_FEATURE_WEIGHTS.defillama;
  const sum = a + f + o + d;
  if (sum <= 0) return { ...DEFAULT_AI_FEATURE_WEIGHTS };
  return {
    arkham: Math.round((a / sum) * 10000) / 10000,
    firecrawl: Math.round((f / sum) * 10000) / 10000,
    ohlcv: Math.round((o / sum) * 10000) / 10000,
    defillama: Math.round((d / sum) * 10000) / 10000,
  };
}

export interface PlatformFeeAndRiskConfig {
  studioCostCr: number;
  deskCostCr: number;
  launchCostCr: number;
  maxOrderValueUsd: number;
  maxDailyLossUsd: number;
  maxSlippagePct: number;
  dexSwapFeeBps?: number;
  treasuryWallet: string;
  launchpadContractAddress?: string;
  aiFeatureWeights?: AiFeatureWeights;
  updatedBy?: string;
  updatedAt?: string;
}

const PROHIBITED_TREASURY_LOWER = '0x408fca5f7abf0a1c014bf12095fbd3c0e4131621';
const ZERO_EVM_ADDRESS_LOWER = '0x0000000000000000000000000000000000000000';
const DUMMY_EVM_ADDRESS_LOWER = '0x1111111111111111111111111111111111111111';

function assertSafePlatformEvmAddress(addr: string, fieldName: 'treasuryWallet' | 'launchpadContractAddress'): void {
  const lower = addr.trim().toLowerCase();
  if (lower === ZERO_EVM_ADDRESS_LOWER) {
    throw new Error(`ZERO_ADDRESS_PROHIBITED: ${fieldName} cannot be the zero address.`);
  }
  if (lower === PROHIBITED_TREASURY_LOWER) {
    throw new Error(`PROHIBITED_TREASURY_ADDRESS: ${fieldName} matches permanently blocked compromised address.`);
  }
  if (lower === DUMMY_EVM_ADDRESS_LOWER) {
    throw new Error(`DUMMY_CONTRACT_REJECTED: ${fieldName} cannot be a dummy placeholder address (0x111...111).`);
  }
}

function isSafePlatformEvmAddress(addr: string | undefined): addr is string {
  if (typeof addr !== 'string') return false;
  const trimmed = addr.trim();
  if (!/^0x[a-fA-F0-9]{40}$/.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  return (
    lower !== ZERO_EVM_ADDRESS_LOWER &&
    lower !== PROHIBITED_TREASURY_LOWER &&
    lower !== DUMMY_EVM_ADDRESS_LOWER
  );
}

export class PostgresBillingDbAdapter implements BillingDbAdapter {
  private readonly deps?: BillingRepoDeps;
  private inMemorySubscriptions: Map<string, SubscriptionRecord> = new Map();
  private inMemoryPlanDiscounts: Map<
    PlanId,
    { discountPct: number; promoLabel?: string; updatedBy?: string; updatedAt?: string }
  > = new Map();
  private inMemoryFeeAndRiskConfig: PlatformFeeAndRiskConfig = {
    studioCostCr: 1,
    deskCostCr: 5,
    launchCostCr: 50,
    maxOrderValueUsd: 10000,
    maxDailyLossUsd: 1000,
    maxSlippagePct: 3.0,
    dexSwapFeeBps: 25,
    treasuryWallet: '0x0c9f4a82b5ae258e8e65ca40ac4f1abc455c34b6',
    aiFeatureWeights: { ...DEFAULT_AI_FEATURE_WEIGHTS },
  };
  private inMemoryUserRiskPolicies = new Map<string, UserRiskPolicy>();
  private inMemoryAddonSlots = new Map<string, UserAddonSlots>();

  constructor(deps?: BillingRepoDeps) {
    this.deps = deps;
  }

  private resolveDeps(): BillingRepoDeps | null {
    return this.deps || registeredDeps;
  }

  seedSubscription(
    userId: string,
    sub: {
      planId: PlanId;
      status?: 'ACTIVE' | 'SUSPENDED' | 'EXPIRED' | 'CANCELLED';
      currentPeriodEnd?: Date;
      credits?: number;
    }
  ): void {
    this.inMemorySubscriptions.set(userId, {
      id: crypto.randomUUID(),
      userId,
      planId: sub.planId,
      status: sub.status || 'ACTIVE',
      currentPeriodStart: new Date(),
      currentPeriodEnd: sub.currentPeriodEnd || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      credits: sub.credits ?? 5000,
    });
  }

  clearSubscriptions(): void {
    this.inMemorySubscriptions.clear();
    this.inMemoryPlanDiscounts.clear();
    this.inMemoryFeeAndRiskConfig = {
      studioCostCr: 1,
      deskCostCr: 5,
      launchCostCr: 50,
      maxOrderValueUsd: 10000,
      maxDailyLossUsd: 1000,
      maxSlippagePct: 3.0,
      treasuryWallet: '0x0c9f4a82b5ae258e8e65ca40ac4f1abc455c34b6',
      aiFeatureWeights: { ...DEFAULT_AI_FEATURE_WEIGHTS },
    };
  }

  async getPlatformFeeAndRiskConfig(): Promise<PlatformFeeAndRiskConfig> {
    const base: PlatformFeeAndRiskConfig = {
      ...this.inMemoryFeeAndRiskConfig,
      aiFeatureWeights: normalizeAiFeatureWeights(this.inMemoryFeeAndRiskConfig.aiFeatureWeights),
    };
    const pool = this.resolveDeps()?.getDbPool() || null;
    if (pool) {
      try {
        const res = await pool.query(`SELECT features FROM plans WHERE id = 'FREE' LIMIT 1`);
        if (res.rows.length > 0) {
          const feat =
            typeof res.rows[0].features === 'string'
              ? JSON.parse(res.rows[0].features || '{}')
              : res.rows[0].features || {};
          const cfg = feat.platformFeeAndRiskConfig;
          if (cfg && typeof cfg === 'object') {
            if (Number.isFinite(Number(cfg.studioCostCr))) base.studioCostCr = Math.max(0, Math.round(Number(cfg.studioCostCr)));
            if (Number.isFinite(Number(cfg.deskCostCr))) base.deskCostCr = Math.max(0, Math.round(Number(cfg.deskCostCr)));
            if (Number.isFinite(Number(cfg.launchCostCr))) base.launchCostCr = Math.max(0, Math.round(Number(cfg.launchCostCr)));
            if (Number.isFinite(Number(cfg.maxOrderValueUsd))) base.maxOrderValueUsd = Math.max(100, Math.round(Number(cfg.maxOrderValueUsd)));
            if (Number.isFinite(Number(cfg.maxDailyLossUsd))) base.maxDailyLossUsd = Math.max(50, Math.round(Number(cfg.maxDailyLossUsd)));
            if (Number.isFinite(Number(cfg.maxSlippagePct))) base.maxSlippagePct = Math.max(0.1, Math.min(10, Number(cfg.maxSlippagePct)));
            if (Number.isFinite(Number(cfg.dexSwapFeeBps))) base.dexSwapFeeBps = Math.max(0, Math.min(100, Math.round(Number(cfg.dexSwapFeeBps))));
            if (isSafePlatformEvmAddress(cfg.treasuryWallet)) {
              base.treasuryWallet = cfg.treasuryWallet.trim();
            }
            if (isSafePlatformEvmAddress(cfg.launchpadContractAddress)) {
              base.launchpadContractAddress = cfg.launchpadContractAddress.trim();
            }
            if (cfg.aiFeatureWeights && typeof cfg.aiFeatureWeights === 'object') {
              base.aiFeatureWeights = normalizeAiFeatureWeights(cfg.aiFeatureWeights);
            }
            if (typeof cfg.updatedBy === 'string') base.updatedBy = cfg.updatedBy;
            if (typeof cfg.updatedAt === 'string') base.updatedAt = cfg.updatedAt;
          }
        }
      } catch {
        // Fallback to in-memory
      }
    }
    if (!isSafePlatformEvmAddress(base.launchpadContractAddress)) {
      const envContract =
        process.env.LAUNCHPAD_CONTRACT_ADDRESS?.trim() ||
        process.env.NEXT_PUBLIC_LAUNCHPAD_CONTRACT_ADDRESS?.trim();
      if (isSafePlatformEvmAddress(envContract)) {
        base.launchpadContractAddress = envContract;
      } else {
        base.launchpadContractAddress = undefined;
      }
    }
    return base;
  }

  async setPlatformFeeAndRiskConfig(
    params: Partial<PlatformFeeAndRiskConfig> & { actorId: string }
  ): Promise<PlatformFeeAndRiskConfig> {
    if (typeof params.treasuryWallet === 'string' && params.treasuryWallet.trim() !== '') {
      assertSafePlatformEvmAddress(params.treasuryWallet, 'treasuryWallet');
    }
    if (typeof params.launchpadContractAddress === 'string' && params.launchpadContractAddress.trim() !== '') {
      assertSafePlatformEvmAddress(params.launchpadContractAddress, 'launchpadContractAddress');
    }
    const current = await this.getPlatformFeeAndRiskConfig();
    const updated: PlatformFeeAndRiskConfig = {
      studioCostCr: params.studioCostCr !== undefined ? Math.max(0, Math.round(Number(params.studioCostCr))) : current.studioCostCr,
      deskCostCr: params.deskCostCr !== undefined ? Math.max(0, Math.round(Number(params.deskCostCr))) : current.deskCostCr,
      launchCostCr: params.launchCostCr !== undefined ? Math.max(0, Math.round(Number(params.launchCostCr))) : current.launchCostCr,
      maxOrderValueUsd: params.maxOrderValueUsd !== undefined ? Math.max(100, Math.round(Number(params.maxOrderValueUsd))) : current.maxOrderValueUsd,
      maxDailyLossUsd: params.maxDailyLossUsd !== undefined ? Math.max(50, Math.round(Number(params.maxDailyLossUsd))) : current.maxDailyLossUsd,
      maxSlippagePct: params.maxSlippagePct !== undefined ? Math.max(0.1, Math.min(10, Number(params.maxSlippagePct))) : current.maxSlippagePct,
      dexSwapFeeBps:
        params.dexSwapFeeBps !== undefined
          ? Math.max(0, Math.min(100, Math.round(Number(params.dexSwapFeeBps))))
          : (current.dexSwapFeeBps ?? 25),
      treasuryWallet:
        typeof params.treasuryWallet === 'string' && /^0x[a-fA-F0-9]{40}$/.test(params.treasuryWallet)
          ? params.treasuryWallet
          : current.treasuryWallet,
      launchpadContractAddress:
        typeof params.launchpadContractAddress === 'string' && /^0x[a-fA-F0-9]{40}$/.test(params.launchpadContractAddress)
          ? params.launchpadContractAddress
          : params.launchpadContractAddress === ''
            ? undefined
            : current.launchpadContractAddress,
      aiFeatureWeights: params.aiFeatureWeights
        ? normalizeAiFeatureWeights(params.aiFeatureWeights)
        : normalizeAiFeatureWeights(current.aiFeatureWeights),
      updatedBy: params.actorId,
      updatedAt: new Date().toISOString(),
    };

    this.inMemoryFeeAndRiskConfig = { ...updated };

    const pool = this.resolveDeps()?.getDbPool() || null;
    if (pool) {
      try {
        const patch = JSON.stringify({ platformFeeAndRiskConfig: updated });
        await pool.query(
          `INSERT INTO plans (id, name, base_price_cents, monthly_credits, features)
           VALUES ('FREE', 'FREE Tier', 0, 100, $1::jsonb)
           ON CONFLICT (id) DO UPDATE SET
             features = COALESCE(plans.features, '{}'::jsonb) || EXCLUDED.features`,
          [patch]
        );
      } catch (err: any) {
        console.warn('[PostgresBillingDbAdapter] setPlatformFeeAndRiskConfig warning:', err?.message);
      }
    }

    return updated;
  }

  async getUserRiskPolicy(userId: string): Promise<UserRiskPolicy | null> {
    const norm = userId.toLowerCase();
    const deps = this.resolveDeps();
    const pool = deps?.getDbPool() || null;
    if (pool && deps) {
      try {
        const validUserId = await deps.ensureUserEntity(pool, userId);
        const res = await pool.query(
          `SELECT max_order_value_usd, max_daily_loss_usd, max_slippage_pct, allowed_symbols, updated_at
           FROM user_risk_limits
           WHERE user_id = $1
           LIMIT 1`,
          [validUserId]
        );
        if (res.rows.length > 0) {
          const r = res.rows[0];
          return {
            maxOrderValueUsd: Number(r.max_order_value_usd),
            maxDailyLossUsd: Number(r.max_daily_loss_usd),
            maxSlippagePct: Number(r.max_slippage_pct),
            allowedSymbols: Array.isArray(r.allowed_symbols) ? r.allowed_symbols.map(String) : [],
            updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : undefined,
          };
        }
        return null;
      } catch (err: any) {
        console.warn('[PostgresBillingDbAdapter] getUserRiskPolicy fallback:', err?.message);
      }
    }
    return this.inMemoryUserRiskPolicies.get(norm) || null;
  }

  async upsertUserRiskPolicy(userId: string, policy: UserRiskPolicy): Promise<UserRiskPolicy> {
    const norm = userId.toLowerCase();
    const clean: UserRiskPolicy = {
      maxOrderValueUsd: Math.max(1, Number(policy.maxOrderValueUsd)),
      maxDailyLossUsd: Math.max(1, Number(policy.maxDailyLossUsd)),
      maxSlippagePct: Math.max(0.1, Math.min(10, Number(policy.maxSlippagePct))),
      allowedSymbols: Array.isArray(policy.allowedSymbols)
        ? policy.allowedSymbols.map((s) => String(s).trim().toUpperCase()).filter(Boolean).slice(0, 20)
        : [],
      updatedAt: new Date().toISOString(),
    };

    this.inMemoryUserRiskPolicies.set(norm, clean);

    const deps = this.resolveDeps();
    const pool = deps?.getDbPool() || null;
    if (pool && deps) {
      try {
        const validUserId = await deps.ensureUserEntity(pool, userId);
        await pool.query(
          `INSERT INTO user_risk_limits (user_id, max_order_value_usd, max_daily_loss_usd, max_slippage_pct, allowed_symbols, updated_at)
           VALUES ($1, $2, $3, $4, $5::text[], NOW())
           ON CONFLICT (user_id) DO UPDATE SET
             max_order_value_usd = EXCLUDED.max_order_value_usd,
             max_daily_loss_usd = EXCLUDED.max_daily_loss_usd,
             max_slippage_pct = EXCLUDED.max_slippage_pct,
             allowed_symbols = EXCLUDED.allowed_symbols,
             updated_at = NOW()`,
          [validUserId, clean.maxOrderValueUsd, clean.maxDailyLossUsd, clean.maxSlippagePct, clean.allowedSymbols]
        );
        await this.createAuditLog(
          validUserId,
          'USER_RISK_POLICY_UPDATED',
          validUserId,
          `Updated risk policy: maxOrder=$${clean.maxOrderValueUsd}, maxDailyLoss=$${clean.maxDailyLossUsd}, maxSlippage=${clean.maxSlippagePct}%`
        );
      } catch (err: any) {
        console.warn('[PostgresBillingDbAdapter] upsertUserRiskPolicy fallback:', err?.message);
      }
    }

    return clean;
  }

  async getUserAddonSlots(userId: string): Promise<UserAddonSlots> {
    const norm = userId.toLowerCase();
    const deps = this.resolveDeps();
    const pool = deps?.getDbPool() || null;
    if (pool && deps) {
      try {
        const validUserId = await deps.ensureUserEntity(pool, userId);
        const res = await pool.query(
          `SELECT type, COALESCE(SUM(amount), 0)::int AS total_slots
           FROM ledger_entries
           WHERE user_id = $1 AND currency = 'SLOTS'
             AND type IN ('ADDON_BANKR_SLOTS', 'ADDON_BINANCE_SLOTS')
           GROUP BY type`,
          [validUserId]
        );
        let bankrExtraSlots = 0;
        let binanceExtraSlots = 0;
        for (const r of res.rows) {
          if (r.type === 'ADDON_BANKR_SLOTS') bankrExtraSlots = Math.max(0, Number(r.total_slots || 0));
          if (r.type === 'ADDON_BINANCE_SLOTS') binanceExtraSlots = Math.max(0, Number(r.total_slots || 0));
        }
        return { bankrExtraSlots, binanceExtraSlots };
      } catch (err: any) {
        console.warn('[PostgresBillingDbAdapter] getUserAddonSlots fallback:', err?.message);
      }
    }
    return this.inMemoryAddonSlots.get(norm) || { bankrExtraSlots: 0, binanceExtraSlots: 0 };
  }

  async purchaseCapacityAddon(
    userId: string,
    addonType: CapacityAddonType
  ): Promise<{
    addonType: CapacityAddonType;
    slotsAdded: number;
    creditsCharged: number;
    remainingCredits: number;
    totalAddonSlots: UserAddonSlots;
  }> {
    const item = CAPACITY_ADDON_CATALOG[addonType];
    if (!item) {
      throw new Error(`INVALID_ADDON_TYPE: Unknown add-on "${addonType}"`);
    }

    const refId = `addon-${addonType.toLowerCase()}-${Date.now()}`;
    await SubscriptionsEngine.deductMeteredCredits(userId, item.creditCost, addonType, refId, this);

    await this.recordLedgerEntry({
      userId,
      amount: item.slotsAdded,
      currency: 'SLOTS',
      type: addonType,
      referenceId: refId,
      description: `Permanent slot add-on: ${item.name}`,
    });

    const norm = userId.toLowerCase();
    const cur = this.inMemoryAddonSlots.get(norm) || { bankrExtraSlots: 0, binanceExtraSlots: 0 };
    const nextMem: UserAddonSlots = {
      bankrExtraSlots: cur.bankrExtraSlots + (addonType === 'ADDON_BANKR_SLOTS' ? item.slotsAdded : 0),
      binanceExtraSlots: cur.binanceExtraSlots + (addonType === 'ADDON_BINANCE_SLOTS' ? item.slotsAdded : 0),
    };
    this.inMemoryAddonSlots.set(norm, nextMem);

    await this.createAuditLog(
      userId,
      'ADDON_SLOT_PURCHASED',
      addonType,
      `Purchased ${item.name} (+${item.slotsAdded} slots) for ${item.creditCost} Credits`
    );

    const [remainingCredits, totalAddonSlots] = await Promise.all([
      this.getUserCreditBalance(userId),
      this.getUserAddonSlots(userId),
    ]);

    return {
      addonType,
      slotsAdded: item.slotsAdded,
      creditsCharged: item.creditCost,
      remainingCredits,
      totalAddonSlots,
    };
  }

  async getUser24hRiskExposure(userId: string): Promise<{ currentDailyLossUsd: number; currentOpenPositions: number }> {
    const deps = this.resolveDeps();
    const pool = deps?.getDbPool() || null;
    if (!pool || !deps) {
      return { currentDailyLossUsd: 0, currentOpenPositions: 0 };
    }
    try {
      const validUserId = await deps.ensureUserEntity(pool, userId);
      const [fillsRes, openRes] = await Promise.all([
        pool.query(
          `SELECT ti.side, COALESCE(o.cummulative_quote_qty, 0)::numeric AS quote_val, o.status
           FROM orders o
           JOIN trade_intents ti ON o.intent_id = ti.id
           WHERE ti.user_id = $1 AND o.created_at >= NOW() - INTERVAL '24 hours'`,
          [validUserId]
        ),
        pool.query(
          `SELECT COUNT(*)::int AS cnt
           FROM trade_intents
           WHERE user_id = $1
             AND status IN ('APPROVED', 'EXECUTING')
             AND created_at >= NOW() - INTERVAL '24 hours'`,
          [validUserId]
        ),
      ]);
      const fills = fillsRes.rows.map((r: any) => ({
        side: (String(r.side || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY') as 'BUY' | 'SELL',
        quoteValueUsd: Number(r.quote_val || 0),
        status: String(r.status || ''),
      }));
      const openIntentCount = Number(openRes.rows[0]?.cnt || 0);
      return compute24hRiskExposure({ fills, openIntentCount });
    } catch {
      return { currentDailyLossUsd: 0, currentOpenPositions: 0 };
    }
  }

  async getUserSecurityActivity(
    userId: string,
    limit: number = 10
  ): Promise<Array<{ id: string; action: string; reason: string | null; createdAt: string }>> {
    const safeLimit = Math.max(1, Math.min(25, Math.floor(limit)));
    const deps = this.resolveDeps();
    const pool = deps?.getDbPool() || null;
    if (!pool || !deps) {
      return [];
    }
    try {
      const validUserId = await deps.ensureUserEntity(pool, userId);
      const res = await pool.query(
        `SELECT id, action, reason, created_at
         FROM audit_logs
         WHERE actor_id = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [validUserId, safeLimit]
      );
      return res.rows.map((r: any) => ({
        id: String(r.id),
        action: String(r.action),
        reason: r.reason ? String(r.reason) : null,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
      }));
    } catch {
      return [];
    }
  }

  async getPlanDiscounts(): Promise<
    Record<PlanId, { discountPct: number; promoLabel?: string; updatedBy?: string; updatedAt?: string }>
  > {
    const result: Record<PlanId, { discountPct: number; promoLabel?: string; updatedBy?: string; updatedAt?: string }> = {
      FREE: { discountPct: 0 },
      CREATOR: { discountPct: 0 },
      TRADER: { discountPct: 0 },
      AGENT: { discountPct: 0 },
    };

    for (const [planId, cfg] of this.inMemoryPlanDiscounts.entries()) {
      result[planId] = { ...cfg };
    }

    const pool = this.resolveDeps()?.getDbPool() || null;
    if (pool) {
      try {
        const res = await pool.query(`SELECT id, features FROM plans`);
        for (const row of res.rows) {
          const pid = String(row.id || '').toUpperCase() as PlanId;
          if (pid === 'FREE' || pid === 'CREATOR' || pid === 'TRADER' || pid === 'AGENT') {
            const feat = typeof row.features === 'string' ? JSON.parse(row.features || '{}') : row.features || {};
            const pct = Math.max(0, Math.min(100, Math.round(Number(feat.discountPct ?? 0))));
            result[pid] = {
              discountPct: pct,
              promoLabel: typeof feat.promoLabel === 'string' && feat.promoLabel.trim() ? feat.promoLabel.trim() : undefined,
              updatedBy: typeof feat.updatedBy === 'string' ? feat.updatedBy : undefined,
              updatedAt: typeof feat.updatedAt === 'string' ? feat.updatedAt : undefined,
            };
          }
        }
      } catch {
        // Fallback to in-memory
      }
    }

    return result;
  }

  async setPlanDiscount(params: {
    planId: PlanId;
    discountPct: number;
    promoLabel?: string;
    actorId: string;
  }): Promise<{ planId: PlanId; discountPct: number; promoLabel?: string; updatedAt: string }> {
    const planId = params.planId;
    const discountPct = Math.max(0, Math.min(100, Math.round(Number(params.discountPct ?? 0))));
    const promoLabel = params.promoLabel?.trim() || undefined;
    const updatedAt = new Date().toISOString();

    this.inMemoryPlanDiscounts.set(planId, {
      discountPct,
      promoLabel,
      updatedBy: params.actorId,
      updatedAt,
    });

    const pool = this.resolveDeps()?.getDbPool() || null;
    if (pool) {
      try {
        const basePricesCents: Record<PlanId, number> = {
          FREE: 0,
          CREATOR: 4900,
          TRADER: 7900,
          AGENT: 14900,
        };
        const planCredits: Record<PlanId, number> = {
          FREE: 100,
          CREATOR: 2000,
          TRADER: 5000,
          AGENT: 15000,
        };
        const discountedCents = Math.max(0, Math.round(basePricesCents[planId] * (1 - discountPct / 100)));
        const featurePatch = JSON.stringify({
          discountPct,
          promoLabel: promoLabel || null,
          updatedBy: params.actorId,
          updatedAt,
        });

        await pool.query(
          `INSERT INTO plans (id, name, base_price_cents, monthly_credits, features)
           VALUES ($1, $2, $3, $4, $5::jsonb)
           ON CONFLICT (id) DO UPDATE SET
             base_price_cents = EXCLUDED.base_price_cents,
             features = COALESCE(plans.features, '{}'::jsonb) || EXCLUDED.features`,
          [planId, `${planId} Tier`, discountedCents, planCredits[planId] ?? 100, featurePatch]
        );
      } catch (err: any) {
        console.warn('[PostgresBillingDbAdapter] setPlanDiscount warning:', err?.message);
      }
    }

    return { planId, discountPct, promoLabel, updatedAt };
  }

  async getUserPlan(userId: string): Promise<PlanId> {
    const deps = this.resolveDeps();
    const pool = deps?.getDbPool() || null;
    if (!pool) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('DATABASE_UNAVAILABLE: Neon connection pool is not available in production.');
      }
      if (process.env.NODE_ENV !== 'test') {
        return 'FREE';
      }
    }

    if (pool && deps) {
      try {
        const validUserId = await deps.ensureUserEntity(pool, userId);
        const res = await pool.query(
          `SELECT plan_id, status, current_period_end
           FROM subscriptions
           WHERE user_id = $1
           ORDER BY created_at DESC
           LIMIT 1`,
          [validUserId]
        );
        if (res.rows.length === 0) {
          return 'FREE';
        }
        const row = res.rows[0];
        const isActive = row.status === 'ACTIVE';
        const isNotExpired = new Date(row.current_period_end).getTime() > Date.now();
        if (isActive && isNotExpired) {
          const plan = row.plan_id?.toUpperCase();
          if (plan === 'TRADER' || plan === 'AGENT' || plan === 'CREATOR' || plan === 'FREE') {
            return plan as PlanId;
          }
        }
        return 'FREE';
      } catch (err: any) {
        throw new Error(`DATABASE_UNAVAILABLE: Failed to query user subscription: ${err?.message || err}`);
      }
    }

    const sub = this.inMemorySubscriptions.get(userId);
    if (!sub) return 'FREE';
    const isActive = sub.status === 'ACTIVE';
    const isNotExpired = new Date(sub.currentPeriodEnd).getTime() > Date.now();
    if (isActive && isNotExpired) {
      return sub.planId;
    }
    return 'FREE';
  }

  async getUserEntitlement(userId: string): Promise<{ planId: PlanId; hasLiveTrading: boolean; paperTrading: boolean }> {
    const planId = await this.getUserPlan(userId);
    const hasLiveTrading = planId === 'TRADER' || planId === 'AGENT';
    return {
      planId,
      hasLiveTrading,
      paperTrading: true,
    };
  }

  async getUserCreditBalance(userId: string): Promise<number> {
    const deps = this.resolveDeps();
    const pool = deps?.getDbPool() || null;
    if (pool && deps) {
      try {
        const validUserId = await deps.ensureUserEntity(pool, userId);
        const res = await pool.query(
          `SELECT COALESCE(SUM(amount), 0)::numeric AS balance, COUNT(*)::int AS cnt
           FROM ledger_entries
           WHERE user_id = $1 AND currency = 'CREDITS'`,
          [validUserId]
        );
        const cnt = Number(res.rows[0]?.cnt ?? 0);
        if (cnt > 0) {
          return Math.max(0, Math.round(Number(res.rows[0]?.balance ?? 0)));
        }
        const plan = await this.getUserPlan(userId).catch(() => 'FREE' as PlanId);
        const defaultCredits: Record<PlanId, number> = {
          FREE: 100,
          CREATOR: 5000,
          TRADER: 5000,
          AGENT: 15000,
        };
        const initialGrant = defaultCredits[plan] ?? 100;
        await pool
          .query(
            `INSERT INTO ledger_entries (
               id, user_id, amount, currency, type, reference_id, description, created_at
             ) VALUES ($1, $2, $3, 'CREDITS', 'INITIAL_PLAN_GRANT', $4, $5, NOW())`,
            [
              crypto.randomUUID(),
              validUserId,
              initialGrant,
              `init-${plan.toLowerCase()}`,
              `Initial credit allocation for ${plan} tier`,
            ]
          )
          .catch(() => {});
        return initialGrant;
      } catch {
        // Fallback to in-memory
      }
    }
    const sub = this.inMemorySubscriptions.get(userId);
    return sub?.credits ?? 100;
  }

  async getUserLedgerEntries(
    userId: string,
    limit: number = 25
  ): Promise<
    Array<{
      id: string;
      amount: number;
      currency: string;
      type: string;
      referenceId: string | null;
      description: string;
      createdAt: string;
    }>
  > {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit || 25)));
    const deps = this.resolveDeps();
    const pool = deps?.getDbPool() || null;
    if (pool && deps) {
      try {
        const validUserId = await deps.ensureUserEntity(pool, userId);
        await this.getUserCreditBalance(userId);
        const res = await pool.query(
          `SELECT id, amount::numeric AS amount, currency, type, reference_id AS "referenceId",
                  COALESCE(description, '') AS description, created_at AS "createdAt"
           FROM ledger_entries
           WHERE user_id = $1 AND currency = 'CREDITS'
           ORDER BY created_at DESC
           LIMIT $2`,
          [validUserId, safeLimit]
        );
        return res.rows.map((r: any) => ({
          id: String(r.id),
          amount: Math.round(Number(r.amount ?? 0)),
          currency: String(r.currency || 'CREDITS'),
          type: String(r.type || 'LEDGER_ENTRY'),
          referenceId: r.referenceId ? String(r.referenceId) : null,
          description: String(r.description || ''),
          createdAt: r.createdAt?.toISOString ? r.createdAt.toISOString() : String(r.createdAt || new Date().toISOString()),
        }));
      } catch {
        // Fallback to in-memory
      }
    }
    const balance = await this.getUserCreditBalance(userId);
    const plan = await this.getUserPlan(userId).catch(() => 'FREE' as PlanId);
    return [
      {
        id: `mem-init-${plan.toLowerCase()}`,
        amount: balance,
        currency: 'CREDITS',
        type: 'INITIAL_PLAN_GRANT',
        referenceId: `init-${plan.toLowerCase()}`,
        description: `Initial credit allocation for ${plan} tier`,
        createdAt: new Date().toISOString(),
      },
    ];
  }

  private inMemoryLedgerRefs: Set<string> = new Set();

  /**
   * Executes an atomic, row-locked Read-Modify-Write transaction on `plans WHERE id = 'FREE'`.
   * Prevents TOCTOU concurrent double-spend and lost JSONB updates across serverless invocations.
   * Gracefully supports mock Pool objects without `.connect()` in unit tests.
   */
  private async withPlansFeaturesLock<T = any>(
    pool: Pool,
    fn: (
      queryFn: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>,
      currentFeatures: Record<string, any>
    ) => Promise<{ patch?: Record<string, any>; result: any }>
  ): Promise<T> {
    const parseFeat = (raw: unknown): Record<string, any> => {
      if (!raw) return {};
      if (typeof raw === 'string') {
        try {
          return JSON.parse(raw);
        } catch {
          return {};
        }
      }
      return typeof raw === 'object' ? (raw as Record<string, any>) : {};
    };

    if (typeof (pool as any).connect === 'function') {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO plans (id, name, base_price_cents, monthly_credits, features)
           VALUES ('FREE', 'FREE Tier', 0, 100, '{}'::jsonb)
           ON CONFLICT (id) DO NOTHING`
        );
        const lockRes = await client.query(`SELECT features FROM plans WHERE id = 'FREE' FOR UPDATE`);
        const currentFeatures = lockRes.rows.length > 0 ? parseFeat(lockRes.rows[0].features) : {};
        const boundQuery = (sql: string, params?: unknown[]) => client.query(sql, params as any[]);
        const { patch, result } = await fn(boundQuery, currentFeatures);
        if (patch && Object.keys(patch).length > 0) {
          await client.query(
            `UPDATE plans SET features = COALESCE(features, '{}'::jsonb) || $1::jsonb WHERE id = 'FREE'`,
            [JSON.stringify(patch)]
          );
        }
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    }

    // Unit-test mock pool fallback (no `.connect()`)
    const res = await pool.query(`SELECT features FROM plans WHERE id = 'FREE' LIMIT 1`);
    const currentFeatures = res.rows.length > 0 ? parseFeat(res.rows[0].features) : {};
    const boundQuery = (sql: string, params?: unknown[]) => pool.query(sql, params as any[]);
    const { patch, result } = await fn(boundQuery, currentFeatures);
    if (patch && Object.keys(patch).length > 0) {
      await pool.query(
        `INSERT INTO plans (id, name, base_price_cents, monthly_credits, features)
         VALUES ('FREE', 'FREE Tier', 0, 100, $1::jsonb)
         ON CONFLICT (id) DO UPDATE SET
           features = COALESCE(plans.features, '{}'::jsonb) || $1::jsonb`,
        [JSON.stringify(patch)]
      );
    }
    return result;
  }

  async hasLedgerReference(userId: string, referenceId: string): Promise<boolean> {
    const cleanRef = String(referenceId || '').trim();
    if (!cleanRef) return false;
    const memKey = `${userId.trim().toLowerCase()}:${cleanRef}`;
    if (this.inMemoryLedgerRefs.has(memKey)) return true;

    const deps = this.resolveDeps();
    const pool = deps?.getDbPool() || null;
    if (pool && deps) {
      try {
        const validUserId = await deps.ensureUserEntity(pool, userId);
        const res = await pool.query(
          `SELECT 1 FROM ledger_entries WHERE user_id = $1::uuid AND reference_id = $2 LIMIT 1`,
          [validUserId, cleanRef]
        );
        if (res.rows.length > 0) {
          this.inMemoryLedgerRefs.add(memKey);
          return true;
        }
      } catch {
        // Fail open only for read check; caller may still enforce idempotency
      }
    }
    return false;
  }

  async recordLedgerEntry(entry: {
    userId: string;
    amount: number;
    currency: string;
    type: string;
    referenceId?: string;
    description: string;
  }): Promise<void> {
    const sub = this.inMemorySubscriptions.get(entry.userId);
    if (sub) {
      sub.credits = Math.max(0, (sub.credits ?? 0) + entry.amount);
    }
    if (entry.referenceId) {
      this.inMemoryLedgerRefs.add(`${entry.userId.trim().toLowerCase()}:${entry.referenceId.trim()}`);
    }
    const deps = this.resolveDeps();
    const pool = deps?.getDbPool() || null;
    if (pool && deps) {
      try {
        const validUserId = await deps.ensureUserEntity(pool, entry.userId);
        await pool.query(
          `INSERT INTO ledger_entries (
             id, user_id, amount, currency, type, reference_id, description, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
          [
            crypto.randomUUID(),
            validUserId,
            entry.amount,
            entry.currency || 'CREDITS',
            entry.type,
            entry.referenceId ?? null,
            entry.description,
          ]
        );
      } catch (err: any) {
        console.warn('[PostgresBillingDbAdapter] recordLedgerEntry warning:', err?.message);
      }
    }
  }

  async updateUserSubscription(userId: string, planId: PlanId, stripeSubId?: string): Promise<void> {
    const planCredits: Record<PlanId, number> = {
      FREE: 100,
      CREATOR: 5000,
      TRADER: 5000,
      AGENT: 15000,
    };
    this.seedSubscription(userId, { planId, status: 'ACTIVE', credits: planCredits[planId] ?? 100 });
    const deps = this.resolveDeps();
    const pool = deps?.getDbPool() || null;
    if (pool && deps) {
      try {
        const validUserId = await deps.ensureUserEntity(pool, userId);
        const priceCents: Record<PlanId, number> = {
          FREE: 0,
          CREATOR: 4900,
          TRADER: 7900,
          AGENT: 14900,
        };
        await pool.query(
          `INSERT INTO plans (id, name, base_price_cents, monthly_credits, features)
           VALUES ($1, $2, $3, $4, '{}'::jsonb)
           ON CONFLICT (id) DO NOTHING`,
          [planId, `${planId} Tier`, priceCents[planId] ?? 0, planCredits[planId] ?? 100]
        );
        // Supersede previous ACTIVE subscriptions so each user has at most 1 ACTIVE row
        await pool.query(
          `UPDATE subscriptions SET status = 'SUPERSEDED', updated_at = NOW()
           WHERE user_id = $1 AND status = 'ACTIVE'`,
          [validUserId]
        );
        await pool.query(
          `INSERT INTO subscriptions (
             id, user_id, plan_id, stripe_subscription_id, status,
             current_period_start, current_period_end, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, 'ACTIVE', NOW(), NOW() + INTERVAL '30 days', NOW(), NOW())`,
          [crypto.randomUUID(), validUserId, planId, stripeSubId ?? null]
        );
        if (planId === 'CREATOR' || planId === 'AGENT') {
          await pool.query(
            `INSERT INTO user_roles (user_id, role, created_at)
             VALUES ($1, 'CREATOR', NOW())
             ON CONFLICT (user_id, role) DO NOTHING`,
            [validUserId]
          );
        }
      } catch (err: any) {
        console.warn('[PostgresBillingDbAdapter] updateUserSubscription warning:', err?.message);
      }
    }
  }

  private inMemoryFeaturedBoosts: FeaturedBoostRecord[] = [];
  private inMemoryRedeemedBoostTxHashes: Set<string> = new Set();

  async getActiveFeaturedBoosts(): Promise<FeaturedBoostRecord[]> {
    const pool = this.resolveDeps()?.getDbPool() || null;
    if (pool) {
      try {
        const res = await pool.query(`SELECT features FROM plans WHERE id = 'FREE' LIMIT 1`);
        if (res.rows.length > 0) {
          const feat =
            typeof res.rows[0].features === 'string'
              ? JSON.parse(res.rows[0].features)
              : res.rows[0].features || {};
          if (Array.isArray(feat.featuredBoosts)) {
            return filterActiveFeaturedBoosts(feat.featuredBoosts as FeaturedBoostRecord[]);
          }
        }
      } catch (err: any) {
        console.warn('[PostgresBillingDbAdapter] getActiveFeaturedBoosts warning:', err?.message);
      }
    }
    return filterActiveFeaturedBoosts(this.inMemoryFeaturedBoosts);
  }

  async recordFeaturedBoost(record: FeaturedBoostRecord): Promise<{
    ok: boolean;
    replay?: boolean;
    activeBoosts: FeaturedBoostRecord[];
  }> {
    const normTx = record.txHash.trim().toLowerCase();
    const pool = this.resolveDeps()?.getDbPool() || null;

    if (pool) {
      return await this.withPlansFeaturesLock(pool, async (_q, feat) => {
        const existingBoosts: FeaturedBoostRecord[] = Array.isArray(feat.featuredBoosts)
          ? feat.featuredBoosts
          : [];
        const redeemedTxs: string[] = Array.isArray(feat.redeemedBoostTxHashes)
          ? feat.redeemedBoostTxHashes
          : [];

        if (redeemedTxs.some((t) => String(t).toLowerCase() === normTx)) {
          return {
            result: {
              ok: false,
              replay: true,
              activeBoosts: filterActiveFeaturedBoosts(existingBoosts),
            },
          };
        }

        const nextBoosts = filterActiveFeaturedBoosts([record, ...existingBoosts]);
        const nextRedeemed = [normTx, ...redeemedTxs].slice(0, 500);
        this.inMemoryFeaturedBoosts = nextBoosts;
        this.inMemoryRedeemedBoostTxHashes.add(normTx);

        return {
          patch: {
            featuredBoosts: nextBoosts,
            redeemedBoostTxHashes: nextRedeemed,
          },
          result: { ok: true, activeBoosts: nextBoosts },
        };
      });
    }

    if (this.inMemoryRedeemedBoostTxHashes.has(normTx)) {
      return {
        ok: false,
        replay: true,
        activeBoosts: filterActiveFeaturedBoosts(this.inMemoryFeaturedBoosts),
      };
    }
    this.inMemoryRedeemedBoostTxHashes.add(normTx);
    this.inMemoryFeaturedBoosts = filterActiveFeaturedBoosts([record, ...this.inMemoryFeaturedBoosts]);
    return { ok: true, activeBoosts: this.inMemoryFeaturedBoosts };
  }

  private inMemoryMarketplacePresets: SignalPresetListing[] = [];
  private inMemoryMarketplaceSubscriptions: Set<string> = new Set();

  async getMarketplacePresets(): Promise<SignalPresetListing[]> {
    const pool = this.resolveDeps()?.getDbPool() || null;
    if (pool) {
      try {
        const res = await pool.query(`SELECT features FROM plans WHERE id = 'FREE' LIMIT 1`);
        if (res.rows.length > 0) {
          const feat =
            typeof res.rows[0].features === 'string'
              ? JSON.parse(res.rows[0].features)
              : res.rows[0].features || {};
          if (Array.isArray(feat.signalMarketplacePresets)) {
            return feat.signalMarketplacePresets as SignalPresetListing[];
          }
        }
      } catch (err: any) {
        console.warn('[PostgresBillingDbAdapter] getMarketplacePresets warning:', err?.message);
      }
    }
    return [...this.inMemoryMarketplacePresets];
  }

  async publishMarketplacePreset(
    input: Omit<SignalPresetListing, 'id' | 'subscribersCount' | 'createdAt'>
  ): Promise<SignalPresetListing> {
    const record: SignalPresetListing = {
      ...input,
      id: `preset-${crypto.randomUUID().slice(0, 12)}`,
      subscribersCount: 0,
      createdAt: new Date().toISOString(),
    };
    const existing = await this.getMarketplacePresets();
    const next = [record, ...existing].slice(0, 50);

    const pool = this.resolveDeps()?.getDbPool() || null;
    if (pool) {
      try {
        const patch = JSON.stringify({ signalMarketplacePresets: next });
        await pool.query(
          `INSERT INTO plans (id, name, base_price_cents, monthly_credits, features)
           VALUES ('FREE', 'FREE Tier', 0, 100, $1::jsonb)
           ON CONFLICT (id) DO UPDATE SET
             features = COALESCE(plans.features, '{}'::jsonb) || $1::jsonb`,
          [patch]
        );
      } catch (err: any) {
        console.warn('[PostgresBillingDbAdapter] publishMarketplacePreset warning:', err?.message);
      }
    }
    this.inMemoryMarketplacePresets = next;
    return record;
  }

  async subscribeMarketplacePreset(
    subscriberWallet: string,
    presetId: string
  ): Promise<{
    ok: boolean;
    alreadySubscribed?: boolean;
    error?: string;
    preset?: SignalPresetListing;
    split?: { totalCredits: number; creatorCredits: number; platformCredits: number };
  }> {
    const normSub = subscriberWallet.trim().toLowerCase();
    const deps = this.resolveDeps();
    const pool = deps?.getDbPool() || null;

    if (pool && deps) {
      // Ensure user entities exist before locking the plans row so nested queries stay inside transaction cleanly
      const validSubscriberId = await deps.ensureUserEntity(pool, subscriberWallet);
      return await this.withPlansFeaturesLock(pool, async (q, feat) => {
        const presets: SignalPresetListing[] = Array.isArray(feat.signalMarketplacePresets)
          ? (feat.signalMarketplacePresets as SignalPresetListing[])
          : [...this.inMemoryMarketplacePresets];
        const target = presets.find((p) => p.id === presetId);
        if (!target) {
          return { result: { ok: false, error: 'PRESET_NOT_FOUND: Strategy preset does not exist.' } };
        }
        if (target.creatorWallet.toLowerCase() === normSub) {
          return { result: { ok: false, error: 'SELF_SUBSCRIBE_FORBIDDEN: You cannot subscribe to your own preset.' } };
        }

        const subKey = `${normSub}:${target.id}`;
        const dupRes = await q(
          `SELECT 1 FROM ledger_entries
           WHERE user_id = $1::uuid
             AND type = 'MARKETPLACE_PRESET_SUBSCRIBE'
             AND reference_id LIKE $2
           LIMIT 1`,
          [validSubscriberId, `mkt-sub:${target.id}:%`]
        );
        if (dupRes.rows.length > 0 || this.inMemoryMarketplaceSubscriptions.has(subKey)) {
          this.inMemoryMarketplaceSubscriptions.add(subKey);
          return {
            result: {
              ok: true,
              alreadySubscribed: true,
              preset: target,
              split: { totalCredits: 0, creatorCredits: 0, platformCredits: 0 },
            },
          };
        }

        const balRes = await q(
          `SELECT COALESCE(SUM(amount), 0)::float AS bal FROM ledger_entries WHERE user_id = $1::uuid AND currency = 'CREDITS'`,
          [validSubscriberId]
        );
        const balance = Number(balRes.rows[0]?.bal ?? 0);
        if (balance < target.priceCredits) {
          return {
            result: {
              ok: false,
              error: `INSUFFICIENT_CREDITS: Required ${target.priceCredits} cr, available ${balance} cr.`,
            },
          };
        }

        const split = computeMarketplaceSplit(target.priceCredits);
        const refId = `mkt-sub:${target.id}:${validSubscriberId}`;
        await q(
          `INSERT INTO ledger_entries (id, user_id, amount, currency, type, reference_id, description, created_at)
           VALUES ($1, $2::uuid, $3, 'CREDITS', 'MARKETPLACE_PRESET_SUBSCRIBE', $4, $5, NOW())`,
          [
            crypto.randomUUID(),
            validSubscriberId,
            -split.totalCredits,
            refId,
            `Subscribed to preset "${target.title}" (${split.totalCredits} cr)`,
          ]
        );

        if (split.creatorCredits > 0) {
          const validCreatorId = await deps.ensureUserEntity(pool, target.creatorWallet);
          await q(
            `INSERT INTO ledger_entries (id, user_id, amount, currency, type, reference_id, description, created_at)
             VALUES ($1, $2::uuid, $3, 'CREDITS', 'MARKETPLACE_CREATOR_REVENUE', $4, $5, NOW())`,
            [
              crypto.randomUUID(),
              validCreatorId,
              split.creatorCredits,
              `${refId}:creator`,
              `80% Creator revenue share for preset "${target.title}"`,
            ]
          );
        }

        const updatedList = presets.map((p) =>
          p.id === target.id ? { ...p, subscribersCount: (p.subscribersCount || 0) + 1 } : p
        );
        this.inMemoryMarketplaceSubscriptions.add(subKey);
        this.inMemoryMarketplacePresets = updatedList;

        return {
          patch: { signalMarketplacePresets: updatedList },
          result: {
            ok: true,
            preset: updatedList.find((p) => p.id === target.id) || target,
            split,
          },
        };
      });
    }

    // In-memory unit test path (no Postgres pool)
    const presets = await this.getMarketplacePresets();
    const target = presets.find((p) => p.id === presetId);
    if (!target) {
      return { ok: false, error: 'PRESET_NOT_FOUND: Strategy preset does not exist.' };
    }
    if (target.creatorWallet.toLowerCase() === normSub) {
      return { ok: false, error: 'SELF_SUBSCRIBE_FORBIDDEN: You cannot subscribe to your own preset.' };
    }

    const subKey = `${normSub}:${target.id}`;
    if (this.inMemoryMarketplaceSubscriptions.has(subKey)) {
      return {
        ok: true,
        alreadySubscribed: true,
        preset: target,
        split: { totalCredits: 0, creatorCredits: 0, platformCredits: 0 },
      };
    }

    const balance = await this.getUserCreditBalance(subscriberWallet);
    if (balance < target.priceCredits) {
      return {
        ok: false,
        error: `INSUFFICIENT_CREDITS: Required ${target.priceCredits} cr, available ${balance} cr.`,
      };
    }

    const split = computeMarketplaceSplit(target.priceCredits);
    const refId = `mkt-sub:${target.id}:${Date.now()}`;

    await this.recordLedgerEntry({
      userId: subscriberWallet,
      amount: -split.totalCredits,
      currency: 'CREDITS',
      type: 'MARKETPLACE_PRESET_SUBSCRIBE',
      referenceId: refId,
      description: `Subscribed to preset "${target.title}" (${split.totalCredits} cr)`,
    });
    this.inMemoryMarketplaceSubscriptions.add(subKey);

    if (split.creatorCredits > 0) {
      await this.recordLedgerEntry({
        userId: target.creatorWallet,
        amount: split.creatorCredits,
        currency: 'CREDITS',
        type: 'MARKETPLACE_CREATOR_REVENUE',
        referenceId: `${refId}:creator`,
        description: `80% Creator revenue share for preset "${target.title}"`,
      });
    }

    const updatedList = presets.map((p) =>
      p.id === target.id ? { ...p, subscribersCount: (p.subscribersCount || 0) + 1 } : p
    );
    this.inMemoryMarketplacePresets = updatedList;

    return {
      ok: true,
      preset: updatedList.find((p) => p.id === target.id) || target,
      split,
    };
  }

  private inMemoryGenesisSbtRecords: GenesisSbtMintRecord[] = [];
  private inMemoryGenesisTxHashes: Set<string> = new Set();

  async getGenesisSbtState(walletAddress?: string): Promise<{
    totalMinted: number;
    userPass: GenesisSbtMintRecord | null;
    leaderboard: GenesisReferralLeaderRow[];
  }> {
    let records = [...this.inMemoryGenesisSbtRecords];
    const pool = this.resolveDeps()?.getDbPool() || null;
    if (pool) {
      try {
        const res = await pool.query(`SELECT features FROM plans WHERE id = 'FREE' LIMIT 1`);
        if (res.rows.length > 0) {
          const feat =
            typeof res.rows[0].features === 'string'
              ? JSON.parse(res.rows[0].features)
              : res.rows[0].features || {};
          if (Array.isArray(feat.genesisSbtMints)) {
            records = feat.genesisSbtMints as GenesisSbtMintRecord[];
          }
        }
      } catch (err: any) {
        console.warn('[PostgresBillingDbAdapter] getGenesisSbtState warning:', err?.message);
      }
    }

    const normWallet = (walletAddress || '').trim().toLowerCase();
    const userPass = normWallet
      ? records.find((r) => r.walletAddress.trim().toLowerCase() === normWallet) || null
      : null;

    return {
      totalMinted: records.length,
      userPass,
      leaderboard: computeGenesisReferralLeaderboard(records, 10),
    };
  }

  async getAllGenesisSbtRecords(): Promise<GenesisSbtMintRecord[]> {
    let records = [...this.inMemoryGenesisSbtRecords];
    const pool = this.resolveDeps()?.getDbPool() || null;
    if (pool) {
      try {
        const res = await pool.query(`SELECT features FROM plans WHERE id = 'FREE' LIMIT 1`);
        if (res.rows.length > 0) {
          const feat =
            typeof res.rows[0].features === 'string'
              ? JSON.parse(res.rows[0].features)
              : res.rows[0].features || {};
          if (Array.isArray(feat.genesisSbtMints)) {
            records = feat.genesisSbtMints as GenesisSbtMintRecord[];
          }
        }
      } catch (err: any) {
        console.warn('[PostgresBillingDbAdapter] getAllGenesisSbtRecords warning:', err?.message);
      }
    }
    return records;
  }

  async recordGenesisSbtMint(params: {
    walletAddress: string;
    txHash: string;
    chain: string;
    referredBy: string | null;
  }): Promise<{
    ok: boolean;
    code?: 'ALREADY_MINTED' | 'REPLAY_TX_HASH' | 'SUPPLY_EXHAUSTED';
    error?: string;
    pass?: GenesisSbtMintRecord;
    totalMinted?: number;
    leaderboard?: GenesisReferralLeaderRow[];
  }> {
    const normWallet = params.walletAddress.trim().toLowerCase();
    const normTx = params.txHash.trim().toLowerCase();
    const deps = this.resolveDeps();
    const pool = deps?.getDbPool() || null;

    if (pool && deps) {
      const mintOutcome = await this.withPlansFeaturesLock(pool, async (_q, feat) => {
        const existing: GenesisSbtMintRecord[] = Array.isArray(feat.genesisSbtMints)
          ? (feat.genesisSbtMints as GenesisSbtMintRecord[])
          : [];
        const redeemedTxs: string[] = Array.isArray(feat.genesisSbtTxHashes)
          ? (feat.genesisSbtTxHashes as string[])
          : [];

        if (existing.some((r) => r.walletAddress.trim().toLowerCase() === normWallet)) {
          return {
            result: {
              ok: false,
              code: 'ALREADY_MINTED' as const,
              error: 'ALREADY_MINTED: This wallet has already claimed its Genesis Pioneer SBT.',
            },
          };
        }
        if (redeemedTxs.some((t) => String(t).toLowerCase() === normTx)) {
          return {
            result: {
              ok: false,
              code: 'REPLAY_TX_HASH' as const,
              error: 'REPLAY_TX_HASH: This transaction hash has already been redeemed.',
            },
          };
        }
        if (existing.length >= GENESIS_SBT_SUPPLY_CAP) {
          return {
            result: {
              ok: false,
              code: 'SUPPLY_EXHAUSTED' as const,
              error: 'SUPPLY_EXHAUSTED: All 10,000 Genesis Pioneer SBTs have been minted.',
            },
          };
        }

        const pass: GenesisSbtMintRecord = {
          serialNumber: existing.length + 1,
          walletAddress: params.walletAddress.trim(),
          txHash: params.txHash.trim(),
          chain: params.chain,
          referredBy: params.referredBy,
          mintedAt: new Date().toISOString(),
        };
        const nextRecords = [...existing, pass];
        const nextTxs = [normTx, ...redeemedTxs].slice(0, 12000);
        this.inMemoryGenesisSbtRecords = nextRecords;
        this.inMemoryGenesisTxHashes.add(normTx);

        return {
          patch: {
            genesisSbtMints: nextRecords,
            genesisSbtTxHashes: nextTxs,
          },
          result: {
            ok: true,
            pass,
            totalMinted: nextRecords.length,
            leaderboard: computeGenesisReferralLeaderboard(nextRecords, 10),
          },
        };
      });

      if (!mintOutcome.ok || !mintOutcome.pass) {
        return mintOutcome;
      }

      const pass = mintOutcome.pass;
      await this.recordLedgerEntry({
        userId: pass.walletAddress,
        amount: GENESIS_SBT_WELCOME_CREDITS,
        currency: 'CREDITS',
        type: 'GENESIS_SBT_WELCOME_BONUS',
        referenceId: `genesis-sbt:${pass.serialNumber}`,
        description: `Genesis Pioneer SBT #${pass.serialNumber} welcome bonus (+${GENESIS_SBT_WELCOME_CREDITS} cr)`,
      });

      if (pass.referredBy) {
        await this.recordLedgerEntry({
          userId: pass.referredBy,
          amount: GENESIS_SBT_REFERRAL_BONUS_CREDITS,
          currency: 'CREDITS',
          type: 'GENESIS_SBT_REFERRAL_BONUS',
          referenceId: `genesis-ref:${pass.serialNumber}`,
          description: `Genesis Pioneer referral bonus for inviting #${pass.serialNumber} (+${GENESIS_SBT_REFERRAL_BONUS_CREDITS} cr)`,
        });
      }
      return mintOutcome;
    }

    // In-memory unit test fallback
    const existing = [...this.inMemoryGenesisSbtRecords];
    const redeemedTxs = Array.from(this.inMemoryGenesisTxHashes);
    if (existing.some((r) => r.walletAddress.trim().toLowerCase() === normWallet)) {
      return {
        ok: false,
        code: 'ALREADY_MINTED',
        error: 'ALREADY_MINTED: This wallet has already claimed its Genesis Pioneer SBT.',
      };
    }
    if (redeemedTxs.some((t) => String(t).toLowerCase() === normTx)) {
      return {
        ok: false,
        code: 'REPLAY_TX_HASH',
        error: 'REPLAY_TX_HASH: This transaction hash has already been redeemed.',
      };
    }
    if (existing.length >= GENESIS_SBT_SUPPLY_CAP) {
      return {
        ok: false,
        code: 'SUPPLY_EXHAUSTED',
        error: 'SUPPLY_EXHAUSTED: All 10,000 Genesis Pioneer SBTs have been minted.',
      };
    }

    const pass: GenesisSbtMintRecord = {
      serialNumber: existing.length + 1,
      walletAddress: params.walletAddress.trim(),
      txHash: params.txHash.trim(),
      chain: params.chain,
      referredBy: params.referredBy,
      mintedAt: new Date().toISOString(),
    };
    const nextRecords = [...existing, pass];
    this.inMemoryGenesisSbtRecords = nextRecords;
    this.inMemoryGenesisTxHashes.add(normTx);

    await this.recordLedgerEntry({
      userId: pass.walletAddress,
      amount: GENESIS_SBT_WELCOME_CREDITS,
      currency: 'CREDITS',
      type: 'GENESIS_SBT_WELCOME_BONUS',
      referenceId: `genesis-sbt:${pass.serialNumber}`,
      description: `Genesis Pioneer SBT #${pass.serialNumber} welcome bonus (+${GENESIS_SBT_WELCOME_CREDITS} cr)`,
    });
    if (pass.referredBy) {
      await this.recordLedgerEntry({
        userId: pass.referredBy,
        amount: GENESIS_SBT_REFERRAL_BONUS_CREDITS,
        currency: 'CREDITS',
        type: 'GENESIS_SBT_REFERRAL_BONUS',
        referenceId: `genesis-ref:${pass.serialNumber}`,
        description: `Genesis Pioneer referral bonus for inviting #${pass.serialNumber} (+${GENESIS_SBT_REFERRAL_BONUS_CREDITS} cr)`,
      });
    }

    return {
      ok: true,
      pass,
      totalMinted: nextRecords.length,
      leaderboard: computeGenesisReferralLeaderboard(nextRecords, 10),
    };
  }

  private inMemoryPropChallenges: PropChallengeRecord[] = [];
  private inMemoryPropTxHashes: Set<string> = new Set();

  async getPropChallengeState(walletAddress?: string): Promise<{
    totalChallenges: number;
    verifiedTradersCount: number;
    leaderboard: PropChallengeRecord[];
    activeChallenge: PropChallengeRecord | null;
  }> {
    let records = [...this.inMemoryPropChallenges];
    const pool = this.resolveDeps()?.getDbPool() || null;
    if (pool) {
      try {
        const res = await pool.query(`SELECT features FROM plans WHERE id = 'FREE' LIMIT 1`);
        if (res.rows.length > 0) {
          const feat =
            typeof res.rows[0].features === 'string'
              ? JSON.parse(res.rows[0].features)
              : res.rows[0].features || {};
          if (Array.isArray(feat.propChallenges)) {
            records = feat.propChallenges as PropChallengeRecord[];
          }
        }
      } catch (err: any) {
        console.warn('[PostgresBillingDbAdapter] getPropChallengeState warning:', err?.message);
      }
    }

    const passed = records
      .filter((r) => r.status === 'PASSED')
      .sort((a, b) => b.pnlPct - a.pnlPct);
    const normWallet = (walletAddress || '').trim().toLowerCase();
    const activeChallenge = normWallet
      ? records.find(
          (r) => r.walletAddress.trim().toLowerCase() === normWallet && r.status === 'ACTIVE'
        ) ||
        records.find((r) => r.walletAddress.trim().toLowerCase() === normWallet) ||
        null
      : null;

    return {
      totalChallenges: records.length,
      verifiedTradersCount: passed.length,
      leaderboard: passed.slice(0, 20),
      activeChallenge,
    };
  }

  async startPropChallenge(params: {
    walletAddress: string;
    paymentMode: 'CREDITS' | 'ETH';
    paymentRef: string;
  }): Promise<{
    ok: boolean;
    code?: 'ACTIVE_CHALLENGE_EXISTS' | 'INSUFFICIENT_CREDITS' | 'REPLAY_TX_HASH';
    error?: string;
    challenge?: PropChallengeRecord;
  }> {
    const normWallet = params.walletAddress.trim().toLowerCase();
    const normRef = params.paymentRef.trim().toLowerCase();
    const deps = this.resolveDeps();
    const pool = deps?.getDbPool() || null;

    if (pool && deps) {
      const validUserId = await deps.ensureUserEntity(pool, params.walletAddress);
      return await this.withPlansFeaturesLock(pool, async (q, feat) => {
        const existing: PropChallengeRecord[] = Array.isArray(feat.propChallenges) ? feat.propChallenges : [];
        const redeemedTxs: string[] = Array.isArray(feat.propTxHashes) ? feat.propTxHashes : [];

        if (existing.some((r) => r.walletAddress.trim().toLowerCase() === normWallet && r.status === 'ACTIVE')) {
          return {
            result: {
              ok: false,
              code: 'ACTIVE_CHALLENGE_EXISTS' as const,
              error: 'ACTIVE_CHALLENGE_EXISTS: You already have an active Prop Challenge.',
            },
          };
        }
        if (params.paymentMode === 'ETH' && redeemedTxs.some((t) => String(t).toLowerCase() === normRef)) {
          return {
            result: {
              ok: false,
              code: 'REPLAY_TX_HASH' as const,
              error: 'REPLAY_TX_HASH: This transaction hash was already used to start a challenge.',
            },
          };
        }
        if (params.paymentMode === 'CREDITS') {
          const balRes = await q(
            `SELECT COALESCE(SUM(amount), 0)::float AS bal FROM ledger_entries WHERE user_id = $1::uuid AND currency = 'CREDITS'`,
            [validUserId]
          );
          const balance = Number(balRes.rows[0]?.bal ?? 0);
          if (balance < PROP_CHALLENGE_RULES.entryFeeCredits) {
            return {
              result: {
                ok: false,
                code: 'INSUFFICIENT_CREDITS' as const,
                error: `INSUFFICIENT_CREDITS: Required ${PROP_CHALLENGE_RULES.entryFeeCredits} cr, available ${balance} cr.`,
              },
            };
          }
          await q(
            `INSERT INTO ledger_entries (id, user_id, amount, currency, type, reference_id, description, created_at)
             VALUES ($1, $2::uuid, $3, 'CREDITS', 'PROP_CHALLENGE_ENTRY', $4, $5, NOW())`,
            [
              crypto.randomUUID(),
              validUserId,
              -PROP_CHALLENGE_RULES.entryFeeCredits,
              params.paymentRef,
              `Web3 Proof-of-Skill Prop Challenge entry (${PROP_CHALLENGE_RULES.entryFeeCredits} cr)`,
            ]
          );
        }

        const nowMs = Date.now();
        const challenge: PropChallengeRecord = {
          id: `prop-${crypto.randomUUID().slice(0, 12)}`,
          walletAddress: params.walletAddress.trim(),
          status: 'ACTIVE',
          paymentMode: params.paymentMode,
          paymentRef: params.paymentRef.trim(),
          startingEquityUsd: PROP_CHALLENGE_RULES.startingEquityUsd,
          currentEquityUsd: PROP_CHALLENGE_RULES.startingEquityUsd,
          pnlPct: 0,
          maxDrawdownPct: 0,
          worstDailyLossPct: 0,
          tradingDaysCount: 0,
          startedAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(nowMs + PROP_CHALLENGE_RULES.maxDurationDays * 86_400_000).toISOString(),
        };

        const nextRecords = [challenge, ...existing].slice(0, 500);
        const nextTxs = params.paymentMode === 'ETH' ? [normRef, ...redeemedTxs].slice(0, 500) : redeemedTxs;
        this.inMemoryPropChallenges = nextRecords;
        if (params.paymentMode === 'ETH') this.inMemoryPropTxHashes.add(normRef);

        return {
          patch: { propChallenges: nextRecords, propTxHashes: nextTxs },
          result: { ok: true, challenge },
        };
      });
    }

    // In-memory unit test fallback
    const existing = [...this.inMemoryPropChallenges];
    const redeemedTxs = Array.from(this.inMemoryPropTxHashes);
    if (existing.some((r) => r.walletAddress.trim().toLowerCase() === normWallet && r.status === 'ACTIVE')) {
      return {
        ok: false,
        code: 'ACTIVE_CHALLENGE_EXISTS',
        error: 'ACTIVE_CHALLENGE_EXISTS: You already have an active Prop Challenge.',
      };
    }
    if (params.paymentMode === 'ETH' && redeemedTxs.some((t) => String(t).toLowerCase() === normRef)) {
      return {
        ok: false,
        code: 'REPLAY_TX_HASH',
        error: 'REPLAY_TX_HASH: This transaction hash was already used to start a challenge.',
      };
    }
    if (params.paymentMode === 'CREDITS') {
      const balance = await this.getUserCreditBalance(params.walletAddress);
      if (balance < PROP_CHALLENGE_RULES.entryFeeCredits) {
        return {
          ok: false,
          code: 'INSUFFICIENT_CREDITS',
          error: `INSUFFICIENT_CREDITS: Required ${PROP_CHALLENGE_RULES.entryFeeCredits} cr, available ${balance} cr.`,
        };
      }
      await this.recordLedgerEntry({
        userId: params.walletAddress,
        amount: -PROP_CHALLENGE_RULES.entryFeeCredits,
        currency: 'CREDITS',
        type: 'PROP_CHALLENGE_ENTRY',
        referenceId: params.paymentRef,
        description: `Web3 Proof-of-Skill Prop Challenge entry (${PROP_CHALLENGE_RULES.entryFeeCredits} cr)`,
      });
    }

    const nowMs = Date.now();
    const challenge: PropChallengeRecord = {
      id: `prop-${crypto.randomUUID().slice(0, 12)}`,
      walletAddress: params.walletAddress.trim(),
      status: 'ACTIVE',
      paymentMode: params.paymentMode,
      paymentRef: params.paymentRef.trim(),
      startingEquityUsd: PROP_CHALLENGE_RULES.startingEquityUsd,
      currentEquityUsd: PROP_CHALLENGE_RULES.startingEquityUsd,
      pnlPct: 0,
      maxDrawdownPct: 0,
      worstDailyLossPct: 0,
      tradingDaysCount: 0,
      startedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + PROP_CHALLENGE_RULES.maxDurationDays * 86_400_000).toISOString(),
    };
    const nextRecords = [challenge, ...existing].slice(0, 500);
    this.inMemoryPropChallenges = nextRecords;
    if (params.paymentMode === 'ETH') this.inMemoryPropTxHashes.add(normRef);
    return { ok: true, challenge };
  }

  async evaluatePropChallenge(
    walletAddress: string,
    trades: readonly PropTradeSample[],
    nowMs: number = Date.now()
  ): Promise<{ ok: boolean; error?: string; challenge?: PropChallengeRecord }> {
    const normWallet = walletAddress.trim().toLowerCase();
    const deps = this.resolveDeps();
    const pool = deps?.getDbPool() || null;

    if (pool && deps) {
      const validUserId = await deps.ensureUserEntity(pool, walletAddress);
      return await this.withPlansFeaturesLock(pool, async (q, feat) => {
        const existing: PropChallengeRecord[] = Array.isArray(feat.propChallenges) ? feat.propChallenges : [];
        const idx = existing.findIndex(
          (r) => r.walletAddress.trim().toLowerCase() === normWallet && r.status === 'ACTIVE'
        );
        if (idx < 0) {
          return { result: { ok: false, error: 'NO_ACTIVE_CHALLENGE' } };
        }
        const current = existing[idx];
        const outcome = evaluatePropChallengeMetrics({
          startingEquityUsd: current.startingEquityUsd,
          trades,
          expiresAt: current.expiresAt,
          nowMs,
        });
        const updated: PropChallengeRecord = {
          ...current,
          ...outcome,
          evaluatedAt: new Date(nowMs).toISOString(),
        };
        const nextRecords = [...existing];
        nextRecords[idx] = updated;
        this.inMemoryPropChallenges = nextRecords;

        if (updated.status === 'PASSED') {
          const passRef = `prop-pass:${updated.id}`;
          await q(
            `INSERT INTO ledger_entries (id, user_id, amount, currency, type, reference_id, description, created_at)
             SELECT $1, $2::uuid, $3, 'CREDITS', 'PROP_CHALLENGE_PASS_REWARD', $4, $5, NOW()
             WHERE NOT EXISTS (SELECT 1 FROM ledger_entries WHERE user_id = $2::uuid AND reference_id = $4)`,
            [
              crypto.randomUUID(),
              validUserId,
              PROP_CHALLENGE_RULES.passRewardCredits,
              passRef,
              `Verified Trader Prop Challenge passed (+${PROP_CHALLENGE_RULES.passRewardCredits} cr)`,
            ]
          );
        }

        return {
          patch: { propChallenges: nextRecords },
          result: { ok: true, challenge: updated },
        };
      });
    }

    // In-memory unit test fallback
    const existing = [...this.inMemoryPropChallenges];
    const idx = existing.findIndex(
      (r) => r.walletAddress.trim().toLowerCase() === normWallet && r.status === 'ACTIVE'
    );
    if (idx < 0) {
      return { ok: false, error: 'NO_ACTIVE_CHALLENGE' };
    }
    const current = existing[idx];
    const outcome = evaluatePropChallengeMetrics({
      startingEquityUsd: current.startingEquityUsd,
      trades,
      expiresAt: current.expiresAt,
      nowMs,
    });
    const updated: PropChallengeRecord = {
      ...current,
      ...outcome,
      evaluatedAt: new Date(nowMs).toISOString(),
    };
    const nextRecords = [...existing];
    nextRecords[idx] = updated;
    this.inMemoryPropChallenges = nextRecords;

    if (updated.status === 'PASSED') {
      await this.recordLedgerEntry({
        userId: updated.walletAddress,
        amount: PROP_CHALLENGE_RULES.passRewardCredits,
        currency: 'CREDITS',
        type: 'PROP_CHALLENGE_PASS_REWARD',
        referenceId: `prop-pass:${updated.id}`,
        description: `Verified Trader Prop Challenge passed (+${PROP_CHALLENGE_RULES.passRewardCredits} cr)`,
      });
    }
    return { ok: true, challenge: updated };
  }

  private inMemoryWhiteLabelPartners: WhiteLabelPartnerConfig[] = [];

  async getWhiteLabelPartners(): Promise<WhiteLabelPartnerConfig[]> {
    const pool = this.resolveDeps()?.getDbPool() || null;
    if (pool) {
      try {
        const res = await pool.query(`SELECT features FROM plans WHERE id = 'FREE' LIMIT 1`);
        if (res.rows.length > 0) {
          const feat =
            typeof res.rows[0].features === 'string'
              ? JSON.parse(res.rows[0].features)
              : res.rows[0].features || {};
          if (Array.isArray(feat.whiteLabelPartners)) {
            return feat.whiteLabelPartners as WhiteLabelPartnerConfig[];
          }
        }
      } catch (err: any) {
        console.warn('[PostgresBillingDbAdapter] getWhiteLabelPartners warning:', err?.message);
      }
    }
    return [...this.inMemoryWhiteLabelPartners];
  }

  async upsertWhiteLabelPartner(
    input: Omit<WhiteLabelPartnerConfig, 'createdAt' | 'updatedAt'>
  ): Promise<WhiteLabelPartnerConfig> {
    const existing = await this.getWhiteLabelPartners();
    const nowIso = new Date().toISOString();
    const prev = existing.find((p) => p.slug === input.slug);
    const record: WhiteLabelPartnerConfig = {
      ...input,
      createdAt: prev?.createdAt || nowIso,
      updatedAt: nowIso,
    };
    const next = [record, ...existing.filter((p) => p.slug !== input.slug)].slice(0, 100);

    const pool = this.resolveDeps()?.getDbPool() || null;
    if (pool) {
      try {
        const patch = JSON.stringify({ whiteLabelPartners: next });
        await pool.query(
          `INSERT INTO plans (id, name, base_price_cents, monthly_credits, features)
           VALUES ('FREE', 'FREE Tier', 0, 100, $1::jsonb)
           ON CONFLICT (id) DO UPDATE SET
             features = COALESCE(plans.features, '{}'::jsonb) || $1::jsonb`,
          [patch]
        );
      } catch (err: any) {
        console.warn('[PostgresBillingDbAdapter] upsertWhiteLabelPartner warning:', err?.message);
      }
    }
    this.inMemoryWhiteLabelPartners = next;
    return record;
  }

  async deleteWhiteLabelPartner(slug: string): Promise<boolean> {
    const clean = slug.trim().toLowerCase();
    const existing = await this.getWhiteLabelPartners();
    const next = existing.filter((p) => p.slug !== clean);
    const deleted = next.length < existing.length;

    const pool = this.resolveDeps()?.getDbPool() || null;
    if (pool && deleted) {
      try {
        const patch = JSON.stringify({ whiteLabelPartners: next });
        await pool.query(
          `UPDATE plans SET features = COALESCE(features, '{}'::jsonb) || $1::jsonb WHERE id = 'FREE'`,
          [patch]
        );
      } catch (err: any) {
        console.warn('[PostgresBillingDbAdapter] deleteWhiteLabelPartner warning:', err?.message);
      }
    }
    this.inMemoryWhiteLabelPartners = next;
    return deleted;
  }

  private inMemoryGlobalRedeemedTxHashes: Set<string> = new Set();

  /**
   * Global cross-endpoint anti-replay registry for on-chain payment txHashes (Phase DR).
   * Prevents reusing a single ETH payment across multiple endpoints (subscribe, genesis-sbt,
   * featured-boost, boosted check-in, prop challenge). Zero DB migration.
   */
  async redeemGlobalPaymentTxHash(params: {
    txHash: string;
    purpose: string;
    walletAddress: string;
  }): Promise<{ ok: boolean; code?: 'GLOBAL_REPLAY_TX_HASH' | 'PAYMENT_REGISTRY_UNAVAILABLE'; error?: string }> {
    const normTx = String(params.txHash || '').trim().toLowerCase();
    if (!normTx) return { ok: true };

    const pool = this.resolveDeps()?.getDbPool() || null;

    if (pool) {
      try {
        return await this.withPlansFeaturesLock(pool, async (_q, feat) => {
          const existing: string[] = Array.isArray(feat.globalRedeemedTxHashes)
            ? (feat.globalRedeemedTxHashes as string[])
            : [];

          if (existing.some((h) => String(h).toLowerCase() === normTx)) {
            this.inMemoryGlobalRedeemedTxHashes.add(normTx);
            return {
              result: {
                ok: false,
                code: 'GLOBAL_REPLAY_TX_HASH' as const,
                error: `GLOBAL_REPLAY_TX_HASH: This transaction hash has already been redeemed (${params.purpose}).`,
              },
            };
          }

          const next = [normTx, ...existing].slice(0, 20000);
          this.inMemoryGlobalRedeemedTxHashes.add(normTx);
          return {
            patch: { globalRedeemedTxHashes: next },
            result: { ok: true },
          };
        });
      } catch (err: any) {
        // FAIL CLOSED: never permit txHash redemption if anti-replay persistence fails
        console.error('[PostgresBillingDbAdapter] redeemGlobalPaymentTxHash FAIL-CLOSED:', err?.message);
        return {
          ok: false,
          code: 'PAYMENT_REGISTRY_UNAVAILABLE',
          error: 'PAYMENT_REGISTRY_UNAVAILABLE: Could not atomically verify payment txHash anti-replay registry. Please retry.',
        };
      }
    }

    if (this.inMemoryGlobalRedeemedTxHashes.has(normTx)) {
      return {
        ok: false,
        code: 'GLOBAL_REPLAY_TX_HASH',
        error: `GLOBAL_REPLAY_TX_HASH: This transaction hash has already been redeemed (${params.purpose}).`,
      };
    }

    this.inMemoryGlobalRedeemedTxHashes.add(normTx);
    return { ok: true };
  }

  async createAuditLog(actorId: string, action: string, entityId?: string, reason?: string): Promise<void> {
    const deps = this.resolveDeps();
    const pool = deps?.getDbPool() || null;
    if (!pool || !deps) return;
    try {
      const validActorId = await deps.ensureUserEntity(pool, actorId);
      const validEntityId =
        entityId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entityId)
          ? entityId
          : null;
      await pool.query(
        `INSERT INTO audit_logs (id, actor_id, action, entity_id, payload_after, reason, created_at)
         VALUES ($1, $2::uuid, $3, $4::uuid, $5::jsonb, $6, NOW())`,
        [
          crypto.randomUUID(),
          validActorId,
          action,
          validEntityId,
          entityId && !validEntityId ? JSON.stringify({ entityRef: entityId }) : null,
          reason ?? null,
        ]
      );
    } catch (err: any) {
      console.warn('[PostgresBillingDbAdapter] createAuditLog warning:', err?.message);
    }
  }
}
