/**
 * app/api/prop/challenge/route.ts
 *
 * Web3 Proof-of-Skill Prop Challenge Endpoint (Phase DG).
 * - GET: Public (Edge cached 15s for guests), returns challenge rules, Verified Traders leaderboard,
 *   and the authenticated user's active/latest challenge.
 * - POST: Authenticated SIWE session:
 *     - action === 'START': enrolls via 100 Credits (atomic deduction) OR verified Base L2 0.005 ETH txHash.
 *     - action === 'EVALUATE': evaluates active challenge against real persisted trade_intents in Neon SSOT.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateSession, requireActiveSession } from '@packages/auth/session';
import { defaultBillingDbAdapter, getDbPool } from '@packages/shared/db-pool';
import { upstashRedis } from '@packages/shared/redis-client';
import { getAppEnvironment } from '@packages/shared/env-config';
import { ethStringToWei, verifyEvmNativePayment } from '@packages/launchpad/evm-verifier';
import { isValidEvmTxHash } from '@packages/billing/high-margin-revenue';
import {
  PROP_CHALLENGE_RULES,
  type PropTradeSample,
} from '@packages/trading/prop-challenge';
import { notifyPublicTelegramChannelBestEffort } from '@packages/notifications/webhook-dispatcher';

export const dynamic = 'force-dynamic';
const PUBLIC_PROP_CACHE_KEY = 'public:prop:challenge:v1';
const PUBLIC_PROP_CACHE_TTL_SEC = 15;

export async function GET(req: NextRequest) {
  try {
    const session = await authenticateSession(req).catch(() => null);
    if (!session && upstashRedis.isConfigured()) {
      const cached = await upstashRedis.get<string>(PUBLIC_PROP_CACHE_KEY).catch(() => null);
      if (cached) {
        const parsed = typeof cached === 'string' ? JSON.parse(cached) : cached;
        return NextResponse.json(
          { success: true, cached: true, data: parsed, timestamp: new Date().toISOString() },
          {
            status: 200,
            headers: { 'Cache-Control': 'public, s-maxage=15, stale-while-revalidate=45' },
          }
        );
      }
    }

    const [state, platformCfg] = await Promise.all([
      defaultBillingDbAdapter.getPropChallengeState(session?.walletAddress),
      defaultBillingDbAdapter.getPlatformFeeAndRiskConfig(),
    ]);

    const data = {
      rules: PROP_CHALLENGE_RULES,
      treasuryWallet: platformCfg.treasuryWallet,
      ...state,
    };

    if (!session && upstashRedis.isConfigured()) {
      await upstashRedis.set(PUBLIC_PROP_CACHE_KEY, JSON.stringify(data), PUBLIC_PROP_CACHE_TTL_SEC).catch(() => {});
    }

    return NextResponse.json(
      {
        success: true,
        cached: false,
        data,
        timestamp: new Date().toISOString(),
      },
      {
        status: 200,
        headers: session
          ? { 'Cache-Control': 'no-store' }
          : { 'Cache-Control': 'public, s-maxage=15, stale-while-revalidate=45' },
      }
    );
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || 'PROP_CHALLENGE_LOAD_FAILED', timestamp: new Date().toISOString() },
      { status: 500 }
    );
  }
}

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

    const body = await req.json().catch(() => ({}));
    const action = typeof body?.action === 'string' ? body.action.trim().toUpperCase() : '';

    if (action === 'START') {
      const paymentMode: 'CREDITS' | 'ETH' = body?.paymentMode === 'ETH' ? 'ETH' : 'CREDITS';
      let paymentRef = `credits-${Date.now()}`;

      if (paymentMode === 'ETH') {
        const rawTx = typeof body?.txHash === 'string' ? body.txHash.trim() : '';
        const chain = typeof body?.chain === 'string' && body.chain.trim() ? body.chain.trim() : 'base-mainnet';
        const appEnv = getAppEnvironment();

        if (rawTx) {
          if (!isValidEvmTxHash(rawTx)) {
            return NextResponse.json(
              { success: false, error: 'INVALID_TX_HASH: Valid 32-byte EVM txHash is required.', timestamp: new Date().toISOString() },
              { status: 400 }
            );
          }
          const platformCfg = await defaultBillingDbAdapter.getPlatformFeeAndRiskConfig();
          const paymentCheck = await verifyEvmNativePayment({
            txHash: rawTx,
            chain,
            expectedFrom: session.walletAddress,
            expectedTo: platformCfg.treasuryWallet,
            minValueWei: ethStringToWei(PROP_CHALLENGE_RULES.entryFeeEth),
          });
          if (paymentCheck.status !== 'confirmed') {
            return NextResponse.json(
              { success: false, error: `CHALLENGE_TX_NOT_CONFIRMED: ${paymentCheck.reason || paymentCheck.status}`, timestamp: new Date().toISOString() },
              { status: 422 }
            );
          }
          const globalRedeem = await defaultBillingDbAdapter.redeemGlobalPaymentTxHash({
            txHash: rawTx,
            purpose: 'PROP_CHALLENGE',
            walletAddress: session.walletAddress,
          });
          if (!globalRedeem.ok) {
            return NextResponse.json(
              { success: false, error: globalRedeem.error || 'GLOBAL_REPLAY_TX_HASH', timestamp: new Date().toISOString() },
              { status: 409 }
            );
          }
          paymentRef = rawTx;
        } else if (appEnv === 'testnet' || process.env.NODE_ENV !== 'production') {
          paymentRef = `testnet-prop-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
        } else {
          return NextResponse.json(
            {
              success: false,
              error: `PAYMENT_TX_REQUIRED: Sending ${PROP_CHALLENGE_RULES.entryFeeEth} ETH on Base L2 is required to start with ETH.`,
              timestamp: new Date().toISOString(),
            },
            { status: 402 }
          );
        }
      }

      const startRes = await defaultBillingDbAdapter.startPropChallenge({
        walletAddress: session.walletAddress,
        paymentMode,
        paymentRef,
      });

      if (!startRes.ok) {
        const status =
          startRes.code === 'INSUFFICIENT_CREDITS'
            ? 402
            : startRes.code === 'ACTIVE_CHALLENGE_EXISTS' || startRes.code === 'REPLAY_TX_HASH'
              ? 409
              : 400;
        return NextResponse.json(
          { success: false, error: startRes.error || startRes.code || 'START_FAILED', timestamp: new Date().toISOString() },
          { status }
        );
      }

      if (upstashRedis.isConfigured()) {
        await upstashRedis.del(PUBLIC_PROP_CACHE_KEY).catch(() => {});
      }

      return NextResponse.json(
        { success: true, data: startRes.challenge, timestamp: new Date().toISOString() },
        { status: 201 }
      );
    }

    if (action === 'EVALUATE') {
      const state = await defaultBillingDbAdapter.getPropChallengeState(session.walletAddress);
      const active = state.activeChallenge;
      if (!active || active.status !== 'ACTIVE') {
        return NextResponse.json(
          { success: false, error: 'NO_ACTIVE_CHALLENGE: No active Prop Challenge found for this wallet.', timestamp: new Date().toISOString() },
          { status: 404 }
        );
      }

      const trades: PropTradeSample[] = [];
      const pool = getDbPool();
      if (pool) {
        try {
          const res = await pool.query(
            `SELECT ti.symbol, ti.side, ti.quantity, ti.price, ti.created_at
             FROM trade_intents ti
             JOIN wallets w ON w.user_id = ti.user_id
             WHERE LOWER(w.address) = LOWER($1)
               AND ti.status = 'EXECUTED'
               AND ti.created_at >= $2
             ORDER BY ti.created_at ASC
             LIMIT 200`,
            [session.walletAddress, active.startedAt]
          );
          // FIFO average-entry realized PnL across paired BUY -> SELL executions (supports both profit and loss)
          const openLots = new Map<string, { qty: number; avgPrice: number }>();
          for (const row of res.rows) {
            const sym = String(row.symbol || 'UNKNOWN').trim().toUpperCase();
            const side = String(row.side || '').trim().toUpperCase();
            const qty = Number(row.quantity || 0);
            const price = Number(row.price || 0);
            if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price <= 0) {
              continue;
            }
            const cur = openLots.get(sym) || { qty: 0, avgPrice: 0 };
            if (side === 'BUY') {
              const totalQty = cur.qty + qty;
              const nextAvg = totalQty > 0 ? (cur.qty * cur.avgPrice + qty * price) / totalQty : price;
              openLots.set(sym, { qty: totalQty, avgPrice: nextAvg });
              trades.push({
                pnlUsd: 0,
                executedAt: new Date(row.created_at).toISOString(),
              });
            } else if (side === 'SELL') {
              const matchedQty = Math.min(cur.qty, qty);
              const realizedPnl = matchedQty > 0 ? (price - cur.avgPrice) * matchedQty : 0;
              openLots.set(sym, { qty: Math.max(0, cur.qty - matchedQty), avgPrice: cur.avgPrice });
              trades.push({
                pnlUsd: Number.isFinite(realizedPnl) ? realizedPnl : 0,
                executedAt: new Date(row.created_at).toISOString(),
              });
            }
          }
        } catch {
          // Graceful empty-trade evaluation
        }
      }

      const evalRes = await defaultBillingDbAdapter.evaluatePropChallenge(
        session.walletAddress,
        trades
      );
      if (!evalRes.ok) {
        return NextResponse.json(
          { success: false, error: evalRes.error || 'EVALUATE_FAILED', timestamp: new Date().toISOString() },
          { status: 400 }
        );
      }
      if (evalRes.challenge?.status === 'PASSED') {
        const maskedWallet = `${session.walletAddress.slice(0, 6)}...${session.walletAddress.slice(-4)}`;
        await notifyPublicTelegramChannelBestEffort({
          event: 'PROP_CHALLENGE_PASSED',
          title: 'New POOLNET Verified Prop Trader',
          message:
            `Wallet ${maskedWallet} PASSED the POOLNET Proof-of-Skill Prop Trading Cup (+${evalRes.challenge.pnlPct.toFixed(2)}% PnL, +${PROP_CHALLENGE_RULES.passRewardCredits} Credits).\n` +
            `Join the Cup: https://pndigi.site/prop`,
          metadata: {
            pnlPct: evalRes.challenge.pnlPct,
            tradingDays: evalRes.challenge.tradingDaysCount,
            rewardCredits: PROP_CHALLENGE_RULES.passRewardCredits,
          },
        });
      }

      if (upstashRedis.isConfigured()) {
        await upstashRedis.del(PUBLIC_PROP_CACHE_KEY).catch(() => {});
      }

      return NextResponse.json(
        { success: true, data: evalRes.challenge, timestamp: new Date().toISOString() },
        { status: 200 }
      );
    }

    return NextResponse.json(
      { success: false, error: 'INVALID_ACTION: Supported actions are START and EVALUATE', timestamp: new Date().toISOString() },
      { status: 400 }
    );
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || 'PROP_CHALLENGE_ERROR', timestamp: new Date().toISOString() },
      { status: 500 }
    );
  }
}
