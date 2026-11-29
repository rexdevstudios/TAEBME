import { NextRequest, NextResponse } from 'next/server';
import { ApiResponse } from '@packages/shared/contracts/api-contracts';
import { KolService } from '@packages/social/kol-service';
import { upstashRedis } from '@packages/shared/redis-client';
import { formatRedisKey } from '@packages/shared/env-config';

/**
 * POST /api/social/attest-nonce
 *
 * SEC-01: Server-issued single-use attestation nonce endpoint.
 *
 * Flow:
 *   1. Client sends { walletAddress, twitterHandle }
 *   2. Rate limit check: max 5 nonce requests per wallet per hour (Redis INCR).
 *      Fail-closed: if Redis is unavailable, the request is rejected (429).
 *   3. Server generates a 128-bit random nonce, stores it in Redis under
 *      key `attest_nonce:<walletAddress>:<handle>` with 600s TTL (SET NX EX).
 *   4. Returns { nonce, expiresInSeconds } — client must sign
 *      `getAttestationMessage(wallet, handle, timestamp, nonce)` and call
 *      POST /api/social/verify-twitter with { walletAddress, twitterHandle,
 *      signature, timestamp, nonce } within the TTL window.
 *
 * Rate limiting:
 *   - Max 5 nonce requests per wallet address per rolling 1-hour window.
 *   - Stored in Redis with key `ratelimit:attest_nonce:<walletAddress>` and 3600s TTL.
 *   - Counter is created atomically via INCR; TTL is set only on first request.
 *   - If Redis is unavailable, the request is rejected (fail-closed).
 *   - Reason: without rate limiting, an unauthenticated actor could lock any
 *     (wallet, handle) pair from obtaining a nonce for 600s per request.
 *     The 5/hour limit bounds the DoS window while allowing normal usage.
 *
 * Replay prevention: Each (wallet, handle) pair can have at most one live nonce.
 * If a nonce already exists (or Redis is unavailable), returns 429.
 * The nonce is consumed atomically (GETDEL) by /api/social/verify-twitter.
 */

/** Maximum nonce requests per wallet per rate-limit window */
const RATE_LIMIT_MAX = 5;
/** Rate-limit window in seconds (1 hour) */
const RATE_LIMIT_WINDOW_SECONDS = 3600;

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const { walletAddress, twitterHandle } = body;

    if (!walletAddress || !twitterHandle) {
      const res: ApiResponse<null> = {
        success: false,
        error: { code: 'INVALID_INPUT', message: 'walletAddress and twitterHandle are required' },
        timestamp: new Date().toISOString(),
      };
      return NextResponse.json(res, { status: 400 });
    }

    const cleanHandle = String(twitterHandle).replace(/^@/, '').trim().toLowerCase();
    if (!KolService.isValidTwitterHandle(cleanHandle)) {
      const res: ApiResponse<null> = {
        success: false,
        error: {
          code: 'INVALID_TWITTER_HANDLE',
          message: 'Twitter handle must be 1-15 characters containing only letters, numbers, and underscores',
        },
        timestamp: new Date().toISOString(),
      };
      return NextResponse.json(res, { status: 400 });
    }

    // SEC-01 Rate Limiting: max 5 nonce requests per wallet per hour.
    // Fail-closed: if Redis is unavailable (INCR returns null), reject the request.
    // This prevents unauthenticated actors from locking arbitrary (wallet, handle)
    // pairs by flooding the nonce endpoint.
    const cleanWallet = String(walletAddress).toLowerCase();
    const rateLimitKey = formatRedisKey(`ratelimit:attest_nonce:${cleanWallet}`);

    if (!upstashRedis.isConfigured()) {
      // Redis required for both rate limiting and nonce storage — fail-closed.
      const res: ApiResponse<null> = {
        success: false,
        error: {
          code: 'NONCE_UNAVAILABLE',
          message: 'Nonce service is temporarily unavailable. Please try again later.',
        },
        timestamp: new Date().toISOString(),
      };
      return NextResponse.json(res, { status: 429 });
    }

    const requestCount = await upstashRedis.incr(rateLimitKey);
    if (requestCount === null) {
      // Redis INCR failed (network error, etc.) — fail-closed
      const res: ApiResponse<null> = {
        success: false,
        error: {
          code: 'NONCE_UNAVAILABLE',
          message: 'Nonce service is temporarily unavailable. Please try again later.',
        },
        timestamp: new Date().toISOString(),
      };
      return NextResponse.json(res, { status: 429 });
    }

    if (requestCount === 1) {
      // First request in this window: set the TTL so the window expires automatically.
      // We do not await — if this fails the key will persist without TTL until Redis evicts it.
      // The INCR already succeeded so rate limiting is already active.
      upstashRedis.expire(rateLimitKey, RATE_LIMIT_WINDOW_SECONDS).catch(() => {});
    }

    if (requestCount > RATE_LIMIT_MAX) {
      const res: ApiResponse<null> = {
        success: false,
        error: {
          code: 'RATE_LIMITED',
          message: `Too many nonce requests for this wallet. Maximum ${RATE_LIMIT_MAX} requests per hour.`,
        },
        timestamp: new Date().toISOString(),
      };
      return NextResponse.json(res, { status: 429 });
    }

    // Generate and store nonce atomically (SET NX EX)
    const nonce = await KolService.generateAttestationNonce(String(walletAddress), cleanHandle);

    if (nonce === null) {
      // Redis unavailable or a live nonce already exists for this wallet+handle pair.
      // Fail-closed: do not issue a second nonce. Client must wait for TTL expiry (~10 min).
      const res: ApiResponse<null> = {
        success: false,
        error: {
          code: 'NONCE_UNAVAILABLE',
          message:
            'A nonce is already pending for this wallet and handle, or the nonce service is temporarily unavailable. ' +
            'Please wait up to 10 minutes before requesting a new nonce.',
        },
        timestamp: new Date().toISOString(),
      };
      return NextResponse.json(res, { status: 429 });
    }

    const response: ApiResponse<{ nonce: string; expiresInSeconds: number }> = {
      success: true,
      data: {
        nonce,
        expiresInSeconds: 600,
      },
      timestamp: new Date().toISOString(),
    };
    return NextResponse.json(response, { status: 201 });
  } catch (error) {
    const res: ApiResponse<null> = {
      success: false,
      error: { code: 'NONCE_ISSUANCE_ERROR', message: (error as Error).message },
      timestamp: new Date().toISOString(),
    };
    return NextResponse.json(res, { status: 500 });
  }
}

