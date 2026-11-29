/**
 * app/api/agent/desk/run/route.ts
 *
 * Vercel-Native 5-Agent Trading Desk Endpoint (Scanner -> Analyst -> Brain -> Risk -> Executor).
 * - Protected by Edge Middleware SIWE + RBAC TRADE_MANUALLY + rateLimiter.
 * - Zero private keys, zero DB schema mutations, zero cursor collisions.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@packages/auth/session';
import { rateLimiter } from '@packages/auth/rate-limiter';
import { runFiveAgentDeskCycle } from '@packages/agent/trading-desk-orchestrator';
import {
  defaultProposalDbAdapter,
  defaultDraftDbAdapter,
  defaultKillSwitchDbAdapter,
  defaultBillingDbAdapter,
  defaultCustomAgentAdapter,
  defaultProviderKeyVaultAdapter,
  saveTradeIntent,
  getDbPool,
} from '@packages/shared/db-pool';
import { SubscriptionsEngine } from '@packages/billing/subscriptions-engine';
import { buildAgentActionCards } from '@packages/agent/skill-registry';
import { notifyUserWebhookBestEffort } from '@packages/notifications/webhook-dispatcher';
import {
  generateMarketAdvisoryNote,
  type ByokLlmProvider,
} from '@packages/intelligence/llm-advisory-client';
import {
  computeAntiManipulationKolConsensus,
  loadVerifiedKolSignalsForSymbol,
} from '@packages/intelligence/kol-chart-overlay';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    const ip = req.headers.get('x-forwarded-for') || '127.0.0.1';
    const rateCheck = await rateLimiter.checkRateLimit(`ratelimit:agent:desk:${ip}`, 15, 60);
    if (!rateCheck.allowed) {
      return NextResponse.json(
        { success: false, error: 'TOO_MANY_REQUESTS: 5-Agent Desk rate limit exceeded', timestamp: new Date().toISOString() },
        { status: 429 }
      );
    }

    let auth;
    try {
      auth = await requireCapability(req, 'TRADE_MANUALLY');
    } catch (authErr: unknown) {
      const msg = authErr instanceof Error ? authErr.message : String(authErr);
      const isForbidden = msg.includes('RBAC_FORBIDDEN') || msg.includes('AUTH_ACCOUNT');
      return NextResponse.json(
        { success: false, error: isForbidden ? `FORBIDDEN: ${msg}` : `UNAUTHORIZED: ${msg}`, timestamp: new Date().toISOString() },
        { status: isForbidden ? 403 : 401 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const symbol = typeof body?.symbol === 'string' && body.symbol.trim() ? body.symbol.trim().toUpperCase() : 'BTCUSDT';
    const action = body?.action === 'SELL' ? 'SELL' : 'BUY';
    const quantity = Number(body?.quantity ?? 100);
    const maxSlippagePct = Number(body?.maxSlippagePct ?? 1.0);
    const mode = body?.mode === 'LIVE_ADVISORY' ? 'LIVE_ADVISORY' : 'PAPER';
    const locale = body?.locale === 'id' ? 'id' : 'en';
    const thinkingMode = body?.thinkingMode === 'deep' ? 'deep' : 'fast';
    const tokenAddress = typeof body?.tokenAddress === 'string' ? body.tokenAddress.trim() : undefined;
    const chainId = body?.chainId !== undefined ? Number(body.chainId) : undefined;
    const dexNetwork = typeof body?.dexNetwork === 'string' ? body.dexNetwork.trim().toLowerCase() : undefined;
    const allowedStrategies = new Set(['EARLY_SNIPER', 'MOMENTUM_BREAKOUT', 'DIP_ACCUMULATOR', 'CONSERVATIVE_DCA']);
    const agentId = typeof body?.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
    const customAgent = agentId
      ? await defaultCustomAgentAdapter.getUserAgentById(auth.walletAddress, agentId).catch(() => null)
      : null;

    const strategyProfile =
      typeof body?.strategyProfile === 'string' && allowedStrategies.has(body.strategyProfile.trim().toUpperCase())
        ? (body.strategyProfile.trim().toUpperCase() as 'EARLY_SNIPER' | 'MOMENTUM_BREAKOUT' | 'DIP_ACCUMULATOR' | 'CONSERVATIVE_DCA')
        : customAgent?.strategyProfile;

    if (!Number.isFinite(quantity) || quantity <= 0) {
      return NextResponse.json(
        { success: false, error: 'INVALID_INPUT: quantity must be a positive number', timestamp: new Date().toISOString() },
        { status: 400 }
      );
    }

    const [platformCfg, kolSignals] = await Promise.all([
      defaultBillingDbAdapter.getPlatformFeeAndRiskConfig().catch(() => null),
      loadVerifiedKolSignalsForSymbol(getDbPool(), symbol).catch(() => []),
    ]);
    const kolConsensus = computeAntiManipulationKolConsensus({
      tokenSymbol: symbol,
      signals: kolSignals,
    });
    const requestedLlm = typeof body?.llmProvider === 'string' ? body.llmProvider.trim().toUpperCase() : 'PLATFORM';
    const requestedLlmModel = typeof body?.llmModel === 'string' ? body.llmModel.trim() : undefined;
    let byokLlm: { provider: ByokLlmProvider; apiKey: string; model?: string } | undefined;
    if (requestedLlm === 'GEMINI' || requestedLlm === 'OPENAI' || requestedLlm === 'ANTHROPIC') {
      const userPlan = await defaultBillingDbAdapter.getUserPlan(auth.walletAddress).catch(() => 'FREE' as const);
      const planCap = SubscriptionsEngine.getPlanCapacities(userPlan);
      if (planCap.maxLlmKeys <= 0) {
        return NextResponse.json(
          {
            success: false,
            error:
              'PLAN_BYOK_LLM_REQUIRED: BYOK LLM execution is exclusive to Pro Terminal Trader (TRADER) and AI Autonomous Desk (AGENT) plans.',
            timestamp: new Date().toISOString(),
          },
          { status: 403 }
        );
      }
      const resolved = await defaultProviderKeyVaultAdapter
        .resolveDecryptedKeyForDeploy({
          userIdentifier: auth.walletAddress,
          targetChain: 'all',
          provider: requestedLlm,
        })
        .catch(() => null);
      if (resolved?.apiKey) {
        byokLlm = { provider: requestedLlm, apiKey: resolved.apiKey, model: requestedLlmModel };
      }
    }

    const baseDeskCost = platformCfg?.deskCostCr ?? 5;
    const precheckDeskCost = byokLlm ? Math.min(2, baseDeskCost) : baseDeskCost;
    if (getDbPool() && auth.walletAddress && precheckDeskCost > 0) {
      const currentBalance = await defaultBillingDbAdapter.getUserCreditBalance(auth.walletAddress).catch(() => 0);
      if (currentBalance < precheckDeskCost) {
        return NextResponse.json(
          {
            success: false,
            error: `INSUFFICIENT_CREDITS: 5-Agent Trading Desk requires ${precheckDeskCost} cr (available ${currentBalance} cr).`,
            timestamp: new Date().toISOString(),
          },
          { status: 402 }
        );
      }
    }

    const report = await runFiveAgentDeskCycle(
      {
        userId: auth.user.userId,
        symbol,
        action,
        quantity,
        maxSlippagePct,
        mode,
        tokenAddress,
        chainId,
        dexNetwork,
        strategyProfile,
        aiFeatureWeights: platformCfg?.aiFeatureWeights,
      },
      {
        proposalDb: defaultProposalDbAdapter,
        getActiveLaunchesCount: async () => (await defaultDraftDbAdapter.getActiveTokenLaunches().catch(() => [])).length,
        getActiveKillSwitches: () => defaultKillSwitchDbAdapter.getActiveKillSwitches(),
        getUserEntitlement: (uid) => defaultBillingDbAdapter.getUserEntitlement(uid),
        saveTradeIntent,
        generateAdvisory: (sig, ctx) =>
          generateMarketAdvisoryNote(sig, {
            ...ctx,
            customSystemPrompt: customAgent?.systemPrompt,
            locale,
            thinkingMode,
            kolConsensus,
            byokLlm,
          }),
      }
    );

    let remainingCredits: number | undefined;
    let deskCost = precheckDeskCost;
    try {
      if (getDbPool()) {
        await SubscriptionsEngine.deductMeteredCredits(
          auth.walletAddress,
          deskCost,
          'FIVE_AGENT_DESK_RUN',
          report.proposal?.id || `desk-${Date.now()}`,
          defaultBillingDbAdapter
        );
        remainingCredits = await defaultBillingDbAdapter.getUserCreditBalance(auth.walletAddress);
      }
    } catch {
      // Non-blocking in unit test environments without DB
    }

    if (report.tokenSecurity?.hardBlocked) {
      await notifyUserWebhookBestEffort({
        resolveWebhookUrl: async () => {
          const hook = await defaultProviderKeyVaultAdapter
            .resolveDecryptedKeyForDeploy({
              userIdentifier: auth.walletAddress,
              targetChain: 'all',
              provider: 'WEBHOOK',
            })
            .catch(() => null);
          return hook?.apiKey || null;
        },
        payload: {
          event: 'HONEYPOT_HARD_BLOCKED',
          title: `Honeypot / Insider Guard Blocked ${symbol}`,
          message: report.tokenSecurity.summary || 'Token diblokir otomatis oleh On-Chain Anti-Insider & Honeypot Guard.',
          metadata: {
            symbol,
            riskLevel: report.tokenSecurity.riskLevel,
            top10HolderPct: report.tokenSecurity.top10HolderPct,
            ...(tokenAddress ? { tokenAddress } : {}),
          },
        },
      });
    }

    const agentActionCards = buildAgentActionCards({
      skills: customAgent?.enabledSkills || ['SKILL_CEX_TRADE', 'SKILL_DEX_SWAP', 'SKILL_TOKEN_DEPLOY'],
      symbol: report.symbol || symbol,
      action,
      quantity,
      agentName: customAgent?.name,
    });

    return NextResponse.json({
      success: true,
      data: {
        ...report,
        activeAgent: customAgent
          ? {
              id: customAgent.id,
              name: customAgent.name,
              strategyProfile: customAgent.strategyProfile,
              riskToleranceLevel: customAgent.riskToleranceLevel,
              enabledSkills: customAgent.enabledSkills,
            }
          : null,
        agentActionCards,
        creditsBurned: deskCost,
        remainingCredits,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { success: false, error: msg || 'FIVE_AGENT_DESK_FAILED', timestamp: new Date().toISOString() },
      { status: msg.startsWith('DATABASE_UNAVAILABLE') ? 503 : 500 }
    );
  }
}
