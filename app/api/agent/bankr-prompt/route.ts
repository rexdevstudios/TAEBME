/**
 * app/api/agent/bankr-prompt/route.ts
 *
 * Stateless Bankr Agent API Execution Rail (Phase DK).
 * - POST: Submits a natural-language prompt to Bankr Agent API (POST /agent/prompt)
 *   gated by SIWE session, Rate Limiter, Global Kill-Switch, and BYOK Bankr Vault.
 * - GET ?jobId=...: Polls async Bankr Agent job status (GET /agent/job/{job_id}).
 * - 100% Non-Custodial: Zero private keys in Vercel or Postgres.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@packages/auth/session';
import { rateLimiter } from '@packages/auth/rate-limiter';
import {
  defaultBillingDbAdapter,
  defaultKillSwitchDbAdapter,
  defaultProviderKeyVaultAdapter,
  listUserOwnedWallets,
} from '@packages/shared/db-pool';
import { upstashRedis } from '@packages/shared/redis-client';
import {
  getBankrAgentJobStatus,
  submitBankrAgentPrompt,
  validateBankrAgentPromptInput,
} from '@packages/launchpad/bankr-client';
import { validateOwnedWalletTransferPrompt } from '@packages/agent/copilot-engine';

export const dynamic = 'force-dynamic';

const inMemoryBankrJobOwners = new Map<string, string>();

async function recordBankrJobOwner(jobId: string, walletAddress: string): Promise<void> {
  const normWallet = walletAddress.trim().toLowerCase();
  inMemoryBankrJobOwners.set(jobId, normWallet);
  if (upstashRedis.isConfigured()) {
    await upstashRedis.set(`bankr:job-owner:${jobId}`, normWallet, 86400).catch(() => {});
  }
}

async function verifyBankrJobOwner(jobId: string, walletAddress: string): Promise<boolean> {
  const normWallet = walletAddress.trim().toLowerCase();
  const memOwner = inMemoryBankrJobOwners.get(jobId);
  if (memOwner) return memOwner === normWallet;
  if (upstashRedis.isConfigured()) {
    const redisOwner = await upstashRedis.get<string>(`bankr:job-owner:${jobId}`).catch(() => null);
    if (redisOwner) return String(redisOwner).trim().toLowerCase() === normWallet;
  }
  return false;
}

async function resolveUserBankrApiKey(walletAddress: string, providerKeyId?: string): Promise<string | undefined> {
  if (!providerKeyId || providerKeyId === 'PLATFORM_DEFAULT') return undefined;
  const resolved = await defaultProviderKeyVaultAdapter.resolveDecryptedKeyForDeploy({
    userIdentifier: walletAddress,
    targetChain: 'base',
    keyId: providerKeyId,
    provider: 'BANKR',
  });
  return resolved?.apiKey;
}

export async function POST(req: NextRequest) {
  try {
    const ip = req.headers.get('x-forwarded-for') || '127.0.0.1';
    const rateCheck = await rateLimiter.checkRateLimit(`ratelimit:bankr:agent:${ip}`, 15, 60);
    if (!rateCheck.allowed) {
      return NextResponse.json(
        {
          success: false,
          error: 'TOO_MANY_REQUESTS: Bankr Agent rate limit exceeded',
          timestamp: new Date().toISOString(),
        },
        { status: 429 }
      );
    }

    let session;
    try {
      session = await requireCapability(req, 'TRADE_MANUALLY');
    } catch (authErr: unknown) {
      const msg = authErr instanceof Error ? authErr.message : String(authErr);
      const isForbidden = msg.includes('AUTH_ACCOUNT_') || msg.includes('RBAC_FORBIDDEN');
      return NextResponse.json(
        {
          success: false,
          error: isForbidden ? `FORBIDDEN: ${msg}` : `UNAUTHORIZED: ${msg}`,
          timestamp: new Date().toISOString(),
        },
        { status: isForbidden ? 403 : 401 }
      );
    }

    const activeKillSwitches = await defaultKillSwitchDbAdapter.getActiveKillSwitches().catch(() => []);
    const blockedSwitch = activeKillSwitches.find((ks) => {
      if (!ks.isActive) return false;
      const scope = String(ks.scope || '').toUpperCase();
      if (scope === 'GLOBAL' || scope === 'TRADING' || scope === 'AGENT') return true;
      if (
        scope === 'USER' &&
        ks.targetId &&
        (ks.targetId.toLowerCase() === session.user.userId.toLowerCase() ||
          ks.targetId.toLowerCase() === session.walletAddress.toLowerCase())
      ) {
        return true;
      }
      return false;
    });
    if (blockedSwitch) {
      return NextResponse.json(
        {
          success: false,
          error: `KILL_SWITCH_ACTIVE: Execution halted by ${blockedSwitch.scope} kill switch (${blockedSwitch.reason || 'admin halt'}).`,
          timestamp: new Date().toISOString(),
        },
        { status: 503 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const check = validateBankrAgentPromptInput(body?.prompt);
    if (!check.valid) {
      return NextResponse.json(
        {
          success: false,
          error: check.errorMessage || 'INVALID_PROMPT',
          timestamp: new Date().toISOString(),
        },
        { status: 400 }
      );
    }

    // 3-Zone Transfer Allowlist Guard (Phase EF/EG): block external/unregistered 0x transfers via AI Agent
    const ownedRecords = await listUserOwnedWallets(session.walletAddress).catch(() => []);
    const ownedAddresses = ownedRecords.length > 0 ? ownedRecords.map((w) => w.address) : [session.walletAddress];
    const transferGuard = validateOwnedWalletTransferPrompt(check.sanitizedPrompt, ownedAddresses);
    if (!transferGuard.allowed) {
      return NextResponse.json(
        {
          success: false,
          error: transferGuard.reason || 'TRANSFER_DESTINATION_NOT_WHITELISTED',
          code: transferGuard.code,
          timestamp: new Date().toISOString(),
        },
        { status: 403 }
      );
    }

    const providerKeyId = typeof body?.providerKeyId === 'string' ? body.providerKeyId.trim() : undefined;
    let apiKeyOverride: string | undefined;
    if (providerKeyId && providerKeyId !== 'PLATFORM_DEFAULT') {
      try {
        apiKeyOverride = await resolveUserBankrApiKey(session.walletAddress, providerKeyId);
      } catch (err: unknown) {
        return NextResponse.json(
          {
            success: false,
            error: err instanceof Error ? err.message : 'BYOK_BANKR_KEY_ERROR',
            timestamp: new Date().toISOString(),
          },
          { status: 400 }
        );
      }
      if (!apiKeyOverride) {
        return NextResponse.json(
          {
            success: false,
            error: 'BYOK_KEY_NOT_FOUND: Selected Bankr API key was not found in your vault.',
            timestamp: new Date().toISOString(),
          },
          { status: 404 }
        );
      }
    } else {
      // Prevent FREE accounts from draining the shared platform BANKR_API_KEY
      const userPlan = await defaultBillingDbAdapter.getUserPlan(session.walletAddress).catch(() => 'FREE' as const);
      if (userPlan === 'FREE') {
        return NextResponse.json(
          {
            success: false,
            error: 'BYOK_OR_UPGRADE_REQUIRED: Select your own BYOK Bankr Vault key or upgrade to CREATOR/TRADER/AGENT to use the shared Bankr rail.',
            timestamp: new Date().toISOString(),
          },
          { status: 403 }
        );
      }
    }

    const result = await submitBankrAgentPrompt({
      prompt: check.sanitizedPrompt,
      apiKeyOverride,
    });

    if (result.jobId) {
      await recordBankrJobOwner(result.jobId, session.walletAddress);
    }

    const ok = result.status === 'pending' || result.status === 'completed';
    return NextResponse.json(
      {
        success: ok,
        data: result,
        error: ok ? undefined : result.message,
        timestamp: new Date().toISOString(),
      },
      { status: ok ? 202 : result.status === 'unknown' ? 504 : 422 }
    );
  } catch (err: any) {
    return NextResponse.json(
      {
        success: false,
        error: err?.message || 'BANKR_AGENT_PROMPT_ERROR',
        timestamp: new Date().toISOString(),
      },
      { status: 500 }
    );
  }
}

export async function GET(req: NextRequest) {
  try {
    const ip = req.headers.get('x-forwarded-for') || '127.0.0.1';
    const rl = await rateLimiter.checkRateLimit(`ratelimit:bankr:job:${ip}`, 30, 60);
    if (!rl.allowed) {
      return NextResponse.json(
        { success: false, error: 'TOO_MANY_REQUESTS: Bankr job polling rate limit exceeded', timestamp: new Date().toISOString() },
        { status: 429 }
      );
    }

    let session;
    try {
      session = await requireCapability(req, 'TRADE_MANUALLY');
    } catch (authErr: unknown) {
      const msg = authErr instanceof Error ? authErr.message : String(authErr);
      const isForbidden = msg.includes('AUTH_ACCOUNT_') || msg.includes('RBAC_FORBIDDEN');
      return NextResponse.json(
        {
          success: false,
          error: isForbidden ? `FORBIDDEN: ${msg}` : `UNAUTHORIZED: ${msg}`,
          timestamp: new Date().toISOString(),
        },
        { status: isForbidden ? 403 : 401 }
      );
    }

    const jobId = (req.nextUrl.searchParams.get('jobId') || '').trim();
    const providerKeyId = (req.nextUrl.searchParams.get('providerKeyId') || '').trim() || undefined;
    if (!jobId) {
      return NextResponse.json(
        { success: false, error: 'MISSING_JOB_ID: jobId query param is required', timestamp: new Date().toISOString() },
        { status: 400 }
      );
    }

    // Anti-IDOR: Verify the authenticated wallet owns the jobId (or uses their own BYOK key)
    let apiKeyOverride: string | undefined;
    if (providerKeyId && providerKeyId !== 'PLATFORM_DEFAULT') {
      apiKeyOverride = await resolveUserBankrApiKey(session.walletAddress, providerKeyId).catch(() => undefined);
      if (!apiKeyOverride) {
        return NextResponse.json(
          { success: false, error: 'BYOK_KEY_NOT_FOUND: Selected Bankr key is not owned by your wallet.', timestamp: new Date().toISOString() },
          { status: 404 }
        );
      }
    } else {
      const isOwner = await verifyBankrJobOwner(jobId, session.walletAddress);
      if (!isOwner) {
        return NextResponse.json(
          { success: false, error: 'FORBIDDEN_JOB_ACCESS: You can only poll Bankr jobs created by your own wallet.', timestamp: new Date().toISOString() },
          { status: 403 }
        );
      }
    }

    const result = await getBankrAgentJobStatus({ jobId, apiKeyOverride });
    const ok = result.status === 'pending' || result.status === 'completed';
    return NextResponse.json(
      {
        success: ok,
        data: result,
        error: ok ? undefined : result.message,
        timestamp: new Date().toISOString(),
      },
      { status: ok ? 200 : result.status === 'unknown' ? 504 : 422, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err: any) {
    return NextResponse.json(
      {
        success: false,
        error: err?.message || 'BANKR_AGENT_JOB_STATUS_ERROR',
        timestamp: new Date().toISOString(),
      },
      { status: 500 }
    );
  }
}
