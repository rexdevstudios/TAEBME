/**
 * app/api/agent/marketplace/route.ts
 *
 * Copy-Trading / Auto-Pilot Signal Preset Marketplace Endpoint (Phase DE).
 * - GET: Public (Edge cached 15s), lists published strategy presets & 80/20 split terms.
 * - POST: Authenticated SIWE session:
 *     - action === 'PUBLISH': publishes a risk-gated Auto-Pilot preset to Neon SSOT.
 *     - action === 'SUBSCRIBE': deducts priceCredits from subscriber, credits 80% to creator
 *       and 20% to platform treasury atomically in credit_ledger.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireActiveSession } from '@packages/auth/session';
import { rateLimiter } from '@packages/auth/rate-limiter';
import { defaultBillingDbAdapter, getDbPool } from '@packages/shared/db-pool';
import { upstashRedis } from '@packages/shared/redis-client';
import {
  MARKETPLACE_CREATOR_SHARE_PCT,
  MARKETPLACE_PLATFORM_FEE_PCT,
  validateSignalPresetInput,
} from '@packages/agent/signal-marketplace';
import {
  enrichMarketplacePresetsWithKolStatus,
  type KolProfileSample,
} from '@packages/intelligence/kol-chart-overlay';
import { notifyPublicTelegramChannelBestEffort } from '@packages/notifications/webhook-dispatcher';

export const dynamic = 'force-dynamic';

const MARKETPLACE_CACHE_KEY = 'agent:marketplace:v1';
const MARKETPLACE_CACHE_TTL_SEC = 30;

export async function GET() {
  try {
    if (upstashRedis.isConfigured()) {
      try {
        const cached = await upstashRedis.get<string>(MARKETPLACE_CACHE_KEY);
        if (cached) {
          const parsed = typeof cached === 'string' ? JSON.parse(cached) : cached;
          if (parsed && Array.isArray(parsed.presets)) {
            return NextResponse.json(
              {
                success: true,
                cached: true,
                data: parsed,
                timestamp: new Date().toISOString(),
              },
              {
                status: 200,
                headers: { 'Cache-Control': 'public, s-maxage=15, stale-while-revalidate=45' },
              }
            );
          }
        }
      } catch {
        // Non-blocking cache fallback
      }
    }

    const rawPresets = await defaultBillingDbAdapter.getMarketplacePresets();
    const kolMap = new Map<string, KolProfileSample>();
    const pool = getDbPool();
    if (pool && rawPresets.length > 0) {
      try {
        const wallets = Array.from(
          new Set(rawPresets.map((p) => String(p.creatorWallet || '').trim().toLowerCase()).filter(Boolean))
        );
        if (wallets.length > 0) {
          const res = await pool.query(
            `SELECT LOWER(w.address) AS wallet_address, kp.twitter_handle, kp.trust_score, kp.is_verified
             FROM wallets w
             JOIN kol_profiles kp ON kp.user_id = w.user_id
             WHERE LOWER(w.address) = ANY($1::text[])`,
            [wallets]
          );
          for (const row of res.rows) {
            kolMap.set(String(row.wallet_address).toLowerCase(), {
              walletAddress: String(row.wallet_address),
              twitterHandle: row.twitter_handle,
              trustScore: Number(row.trust_score ?? 0),
              isVerified: row.is_verified === false ? false : undefined,
            });
          }
        }
      } catch {
        // Non-blocking enrichment fallback
      }
    }
    const presets = enrichMarketplacePresetsWithKolStatus(rawPresets, kolMap);
    const payload = {
      presets,
      creatorSharePct: MARKETPLACE_CREATOR_SHARE_PCT,
      platformFeePct: MARKETPLACE_PLATFORM_FEE_PCT,
    };
    if (upstashRedis.isConfigured()) {
      await upstashRedis.set(MARKETPLACE_CACHE_KEY, payload, MARKETPLACE_CACHE_TTL_SEC).catch(() => {});
    }
    return NextResponse.json(
      {
        success: true,
        data: payload,
        timestamp: new Date().toISOString(),
      },
      {
        status: 200,
        headers: {
          'Cache-Control': 'public, s-maxage=15, stale-while-revalidate=45',
        },
      }
    );
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || 'MARKETPLACE_LOAD_FAILED', timestamp: new Date().toISOString() },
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

    const rl = await rateLimiter.checkRateLimit(
      `agent:marketplace:${session.walletAddress.toLowerCase()}`,
      15,
      60
    );
    if (!rl.allowed) {
      return NextResponse.json(
        { success: false, error: 'RATE_LIMITED: Too many marketplace actions. Please retry shortly.', timestamp: new Date().toISOString() },
        { status: 429 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const action = typeof body?.action === 'string' ? body.action.trim().toUpperCase() : '';

    if (action === 'PUBLISH') {
      const check = validateSignalPresetInput(body);
      if (!check.ok || !check.sanitized) {
        return NextResponse.json(
          { success: false, error: check.error || 'INVALID_PRESET', timestamp: new Date().toISOString() },
          { status: 400 }
        );
      }
      const created = await defaultBillingDbAdapter.publishMarketplacePreset({
        ...check.sanitized,
        creatorWallet: session.walletAddress,
      });

      if (upstashRedis.isConfigured()) {
        await upstashRedis.del(MARKETPLACE_CACHE_KEY).catch(() => {});
      }

      await notifyPublicTelegramChannelBestEffort({
        event: 'SIGNAL_PRESET_PUBLISHED',
        title: `New Signal Strategy Preset: ${created.title}`,
        message: `Rail: ${created.rail} · TP +${created.takeProfitPct}% / SL -${created.stopLossPct}% / Trail ${created.trailingStopPct}% · Price: ${created.priceCredits} cr (80/20 Rev-Share)\nApply Draft in Auto-Pilot: https://pndigi.site/agent?tab=autopilot&presetId=${encodeURIComponent(created.id)}`,
        metadata: {
          presetId: created.id,
          rail: created.rail,
          priceCredits: created.priceCredits,
        },
        buttons: [
          {
            text: 'Apply Strategy Draft →',
            url: `https://pndigi.site/agent?tab=autopilot&presetId=${encodeURIComponent(created.id)}`,
          },
          {
            text: 'View Leaderboard',
            url: 'https://pndigi.site/leaderboard',
          },
        ],
      });

      return NextResponse.json(
        { success: true, data: created, timestamp: new Date().toISOString() },
        { status: 201 }
      );
    }

    if (action === 'SUBSCRIBE') {
      const presetId = typeof body?.presetId === 'string' ? body.presetId.trim() : '';
      if (!presetId) {
        return NextResponse.json(
          { success: false, error: 'MISSING_PRESET_ID: presetId is required', timestamp: new Date().toISOString() },
          { status: 400 }
        );
      }
      const subRes = await defaultBillingDbAdapter.subscribeMarketplacePreset(
        session.walletAddress,
        presetId
      );
      if (!subRes.ok) {
        const status = subRes.error?.includes('INSUFFICIENT_CREDITS')
          ? 402
          : subRes.error?.includes('NOT_FOUND')
            ? 404
            : 400;
        return NextResponse.json(
          { success: false, error: subRes.error || 'SUBSCRIBE_FAILED', timestamp: new Date().toISOString() },
          { status }
        );
      }
      if (upstashRedis.isConfigured()) {
        await upstashRedis.del(MARKETPLACE_CACHE_KEY).catch(() => {});
      }
      return NextResponse.json(
        { success: true, data: subRes, timestamp: new Date().toISOString() },
        { status: 200 }
      );
    }

    return NextResponse.json(
      { success: false, error: 'INVALID_ACTION: Supported actions are PUBLISH and SUBSCRIBE', timestamp: new Date().toISOString() },
      { status: 400 }
    );
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || 'MARKETPLACE_ERROR', timestamp: new Date().toISOString() },
      { status: 500 }
    );
  }
}
