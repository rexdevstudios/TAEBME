import { NextRequest, NextResponse } from 'next/server';
import { AgentProposalEngine } from '@packages/agent/proposal-engine';
import { FeatureEngine } from '@packages/intelligence/feature-engine';
import { intelligenceCache } from '@packages/intelligence/market-data-cache';
import { fetchDefiLlamaMacroSignal } from '@packages/intelligence/defillama-client';
import { generateMarketAdvisoryNote } from '@packages/intelligence/llm-advisory-client';
import { ApiResponse } from '@packages/shared/contracts/api-contracts';
import { requireCapability } from '@packages/auth/session';
import { rateLimiter } from '@packages/auth/rate-limiter';
import { defaultProposalDbAdapter, defaultBillingDbAdapter, getDbPool } from '@packages/shared/db-pool';
import { SubscriptionsEngine } from '@packages/billing/subscriptions-engine';
import {
  computeAntiManipulationKolConsensus,
  loadVerifiedKolSignalsForSymbol,
} from '@packages/intelligence/kol-chart-overlay';

export async function POST(req: NextRequest) {
  try {
    // 1. Authoritative Cryptographic Session & RBAC Enforcement (Fail-Closed)
    const auth = await requireCapability(req, 'TRADE_MANUALLY');

    const rl = await rateLimiter.checkRateLimit(
      `agent:proposals:${auth.walletAddress.toLowerCase()}`,
      20,
      60
    );
    if (!rl.allowed) {
      return NextResponse.json(
        { success: false, error: { code: 'RATE_LIMITED', message: 'Too many intelligence proposal requests. Please retry shortly.' }, timestamp: new Date().toISOString() },
        { status: 429 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const symbol = body.targetSymbol || 'DEGEN/USDT';
    const action = body.action === 'SELL' ? 'SELL' : 'BUY';
    const suggestedQty = Number(body.suggestedQty) > 0 ? Number(body.suggestedQty) : 100;
    const userId = auth.user.userId;
    const agentId = body.agentId && typeof body.agentId === 'string' ? body.agentId : 'agent-alpha';
    const locale = body.locale === 'id' ? 'id' : 'en';
    const thinkingMode = body.thinkingMode === 'deep' ? 'deep' : 'fast';

    // 2. Fetch DefiLlama macro signal, SSOT platform config & Verified KOL signals in parallel (non-blocking)
    const [macroResult, platformCfgResult, kolSignalsResult] = await Promise.allSettled([
      fetchDefiLlamaMacroSignal(),
      defaultBillingDbAdapter.getPlatformFeeAndRiskConfig(),
      loadVerifiedKolSignalsForSymbol(getDbPool(), symbol),
    ]);
    const macroSignal = macroResult.status === 'fulfilled' ? macroResult.value : null;
    const platformCfg = platformCfgResult.status === 'fulfilled' ? platformCfgResult.value : null;
    const kolSignals = kolSignalsResult.status === 'fulfilled' ? kolSignalsResult.value : [];
    const kolConsensus = computeAntiManipulationKolConsensus({
      tokenSymbol: symbol,
      signals: kolSignals,
    });
    const proposalCostCr = platformCfg?.studioCostCr ?? 1;

    // Pre-execution credit balance gate before invoking paid LLM providers
    if (getDbPool() && auth.walletAddress && proposalCostCr > 0) {
      const currentBalance = await defaultBillingDbAdapter.getUserCreditBalance(auth.walletAddress).catch(() => 0);
      if (currentBalance < proposalCostCr) {
        return NextResponse.json(
          {
            success: false,
            error: {
              code: 'INSUFFICIENT_CREDITS',
              message: `AI Proposal requires ${proposalCostCr} cr (available ${currentBalance} cr).`,
            },
            timestamp: new Date().toISOString(),
          },
          { status: 402 }
        );
      }
    }

    // 3. Compute Intelligence Signal (with macro enrichment & SSOT feature weights)
    const signal = FeatureEngine.computeSignal(
      symbol,
      intelligenceCache,
      null,
      null,
      macroSignal,
      platformCfg?.aiFeatureWeights
    );

    // 4. Generate proposal with PostgreSQL SSOT persistence
    const proposal = await AgentProposalEngine.generateProposalWithIntelligence(
      {
        agentId,
        userId,
        targetSymbol: symbol,
        action,
        suggestedQty,
        intelligenceSignal: signal,
      },
      defaultProposalDbAdapter
    );

    // 5. Non-blocking LLM Advisory enrichment (BytePlus ModelArk / Gemini / deterministic fallback)
    const llmAdvisory = await generateMarketAdvisoryNote(signal, {
      symbol,
      action,
      suggestedQty,
      locale,
      thinkingMode,
      kolConsensus,
    }).catch(() => null);

    let remainingCredits: number | undefined;
    try {
      if (getDbPool() && auth.walletAddress && proposalCostCr > 0) {
        await SubscriptionsEngine.deductMeteredCredits(
          auth.walletAddress,
          proposalCostCr,
          'AI_PROPOSAL_SIGNAL',
          proposal.id || `prop-${Date.now()}`,
          defaultBillingDbAdapter
        );
        remainingCredits = await defaultBillingDbAdapter.getUserCreditBalance(auth.walletAddress);
      }
    } catch {
      // Non-blocking fallback
    }

    const enrichedProposal = { ...proposal, llmAdvisory, kolConsensus, creditsBurned: proposalCostCr, remainingCredits };

    const response: ApiResponse<typeof enrichedProposal> = {
      success: true,
      data: enrichedProposal,
      timestamp: new Date().toISOString(),
    };

    return NextResponse.json(response, { status: 200 });
  } catch (err: any) {
    const message = err?.message || 'Unknown error';

    if (message.startsWith('UNAUTHORIZED')) {
      return NextResponse.json(
        { success: false, error: { code: 'UNAUTHORIZED', message }, timestamp: new Date().toISOString() },
        { status: 401 }
      );
    }
    if (message.startsWith('RBAC_FORBIDDEN') || message.startsWith('AUTH_ACCOUNT_')) {
      return NextResponse.json(
        { success: false, error: { code: 'FORBIDDEN', message }, timestamp: new Date().toISOString() },
        { status: 403 }
      );
    }
    if (message.startsWith('DATABASE_UNAVAILABLE')) {
      return NextResponse.json(
        { success: false, error: { code: 'SERVICE_UNAVAILABLE', message }, timestamp: new Date().toISOString() },
        { status: 503 }
      );
    }

    const response: ApiResponse<null> = {
      success: false,
      error: { code: 'PROPOSAL_GENERATION_FAILED', message },
      timestamp: new Date().toISOString(),
    };
    return NextResponse.json(response, { status: 400 });
  }
}


