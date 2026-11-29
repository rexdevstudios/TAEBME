/**
 * app/api/billing/subscribe/route.ts
 *
 * Vercel-Native Stateless Subscription Tier Activation & On-Chain Settlement Endpoint.
 * - Requires authenticated ACTIVE SIWE session (requireActiveSession).
 * - Supports:
 *   1. FREE tier instant activation.
 *   2. Paid tiers (CREATOR, TRADER, AGENT) via verified on-chain Base/L2 txHash
 *      (verified fail-closed via verifyEvmTransactionReceipt — zero private keys).
 *   3. Testnet instant activation when APP_ENV=testnet so operators can test all tiers.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireActiveSession } from '@packages/auth/session';
import { rateLimiter } from '@packages/auth/rate-limiter';
import { SubscriptionsEngine, type PlanId } from '@packages/billing/subscriptions-engine';
import { computeRequiredPlanWei } from '@packages/billing/high-margin-revenue';
import { defaultBillingDbAdapter } from '@packages/shared/db-pool';
import { getAppEnvironment } from '@packages/shared/env-config';
import { verifyEvmNativePayment } from '@packages/launchpad/evm-verifier';

export const dynamic = 'force-dynamic';

const VALID_PLANS = new Set<PlanId>(['FREE', 'CREATOR', 'TRADER', 'AGENT']);

export async function POST(req: NextRequest) {
  try {
    let session;
    try {
      session = await requireActiveSession(req);
    } catch (authErr: unknown) {
      const msg = authErr instanceof Error ? authErr.message : String(authErr);
      const isForbidden = msg.includes('AUTH_ACCOUNT_');
      return NextResponse.json(
        { success: false, error: isForbidden ? `FORBIDDEN: ${msg}` : `UNAUTHORIZED: ${msg}`, timestamp: new Date().toISOString() },
        { status: isForbidden ? 403 : 401 }
      );
    }

    const rl = await rateLimiter.checkRateLimit(
      `billing:subscribe:${session.walletAddress.toLowerCase()}`,
      10,
      60
    );
    if (!rl.allowed) {
      return NextResponse.json(
        { success: false, error: 'RATE_LIMITED: Too many subscription attempts. Please retry shortly.', timestamp: new Date().toISOString() },
        { status: 429 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const rawPlan = typeof body?.planId === 'string' ? body.planId.trim().toUpperCase() : '';
    if (!VALID_PLANS.has(rawPlan as PlanId)) {
      return NextResponse.json(
        { success: false, error: 'INVALID_PLAN: Supported plans are FREE, CREATOR, TRADER, AGENT', timestamp: new Date().toISOString() },
        { status: 400 }
      );
    }

    const planId = rawPlan as PlanId;
    const txHash = typeof body?.txHash === 'string' ? body.txHash.trim() : '';
    const chain = typeof body?.chain === 'string' && body.chain.trim() ? body.chain.trim() : 'base-mainnet';
    const appEnv = getAppEnvironment();

    const discounts = await defaultBillingDbAdapter.getPlanDiscounts().catch(() => null);
    const activeDiscountPct = Number(discounts?.[planId]?.discountPct ?? 0);
    const monthBucket = new Date().toISOString().slice(0, 7); // YYYY-MM monthly idempotency window

    let referenceId = `free-tier-activation:${monthBucket}`;

    if (planId !== 'FREE' && activeDiscountPct < 100) {
      if (txHash) {
        if (!/^0x[a-fA-F0-9]{64}$/.test(txHash)) {
          return NextResponse.json(
            { success: false, error: 'INVALID_TX_HASH: Valid 32-byte hex transaction hash is required', timestamp: new Date().toISOString() },
            { status: 400 }
          );
        }
        const platformCfg = await defaultBillingDbAdapter.getPlatformFeeAndRiskConfig();
        const requiredWei = computeRequiredPlanWei(planId, activeDiscountPct);
        const paymentCheck = await verifyEvmNativePayment({
          txHash,
          chain,
          expectedFrom: session.walletAddress,
          expectedTo: platformCfg.treasuryWallet,
          minValueWei: requiredWei,
        });
        if (paymentCheck.status !== 'confirmed') {
          return NextResponse.json(
            { success: false, error: `PAYMENT_TX_NOT_CONFIRMED: ${paymentCheck.reason || paymentCheck.status}`, timestamp: new Date().toISOString() },
            { status: 422 }
          );
        }
        const globalRedeem = await defaultBillingDbAdapter.redeemGlobalPaymentTxHash({
          txHash,
          purpose: `SUBSCRIPTION_${planId}`,
          walletAddress: session.walletAddress,
        });
        if (!globalRedeem.ok) {
          return NextResponse.json(
            { success: false, error: globalRedeem.error || 'GLOBAL_REPLAY_TX_HASH', timestamp: new Date().toISOString() },
            { status: 409 }
          );
        }
        referenceId = txHash;
      } else if (appEnv === 'testnet' || process.env.NODE_ENV !== 'production') {
        referenceId = `testnet-grant:${planId}:${monthBucket}`;
      } else {
        return NextResponse.json(
          {
            success: false,
            error: 'PAYMENT_TX_REQUIRED: In production, upgrading to a paid tier requires a confirmed on-chain Base payment txHash.',
            timestamp: new Date().toISOString(),
          },
          { status: 402 }
        );
      }
    } else if (planId !== 'FREE' && activeDiscountPct >= 100) {
      referenceId = `promo-100pct:${planId}:${monthBucket}`;
    }

    const alreadyGrantedThisCycle = await defaultBillingDbAdapter.hasLedgerReference(
      session.walletAddress,
      referenceId
    );
    if (alreadyGrantedThisCycle) {
      await defaultBillingDbAdapter.updateUserSubscription(session.walletAddress, planId, referenceId);
    } else {
      await SubscriptionsEngine.grantMonthlyPlanCredits(
        session.walletAddress,
        planId,
        referenceId,
        defaultBillingDbAdapter
      );
    }

    const newBalance = await defaultBillingDbAdapter.getUserCreditBalance(session.walletAddress);

    return NextResponse.json({
      success: true,
      data: {
        planId,
        credits: newBalance,
        referenceId,
        alreadyGrantedThisCycle,
        unlockedCreatorRole: planId === 'CREATOR' || planId === 'AGENT',
      },
      timestamp: new Date().toISOString(),
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { success: false, error: msg || 'SUBSCRIPTION_UPDATE_FAILED', timestamp: new Date().toISOString() },
      { status: 500 }
    );
  }
}
