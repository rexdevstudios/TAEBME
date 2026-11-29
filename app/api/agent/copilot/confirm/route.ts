/**
 * app/api/agent/copilot/confirm/route.ts
 *
 * Multi-Account Human-in-the-Loop Execution Confirmation Endpoint (Phase ED).
 * - Strictly requires SIWE session + TRADE_MANUALLY RBAC + Kill-Switch + Risk Gate exposure check.
 * - Anti-IDOR: Verifies ownership of every selectedAccountId against session.walletAddress / userId.
 * - Executes CEX LIMIT/MARKET intents per selected Binance/Bybit account (saved to trade_intents SSOT)
 *   or dispatches Bankr Agent API prompts per selected Bankr vault key.
 * - Records immutable audit_logs entry (`COPILOT_MULTI_ACCOUNT_CONFIRMED`).
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@packages/auth/session';
import { rateLimiter } from '@packages/auth/rate-limiter';
import {
  defaultBillingDbAdapter,
  defaultKillSwitchDbAdapter,
  defaultKolDbAdapter,
  defaultProviderKeyVaultAdapter,
  getDbPool,
  getUser24hOwnedTransferUsd,
  listUserOwnedWallets,
  saveTradeIntent,
} from '@packages/shared/db-pool';
import {
  annotateKeysWithQuotaStatus,
  computeEffectiveUserRiskLimits,
  computeEffectiveVaultCapacity,
} from '@packages/billing/subscriptions-engine';
import { TradingRiskGate, resolveRiskGateSpotPriceUsd } from '@packages/trading/risk-gate';
import {
  submitBankrAgentPrompt,
  validateBankrAgentPromptInput,
} from '@packages/launchpad/bankr-client';
import {
  computeDailyTransferCapCheck,
  computeMultiAccountExposureCheck,
  validateOwnedWalletTransferPrompt,
  type CopilotAccountRail,
  type CopilotActionDraft,
} from '@packages/agent/copilot-engine';
import { notifyUserWebhookBestEffort } from '@packages/notifications/webhook-dispatcher';

export const dynamic = 'force-dynamic';

interface SelectedAccountInput {
  id: string;
  rail: CopilotAccountRail;
}

export async function POST(req: NextRequest) {
  try {
    const ip = req.headers.get('x-forwarded-for') || '127.0.0.1';
    const rateCheck = await rateLimiter.checkRateLimit(`ratelimit:agent:copilot:confirm:${ip}`, 10, 60);
    if (!rateCheck.allowed) {
      return NextResponse.json(
        { success: false, error: 'TOO_MANY_REQUESTS: Copilot confirm rate limit exceeded', timestamp: new Date().toISOString() },
        { status: 429 }
      );
    }

    let auth;
    try {
      auth = await requireCapability(req, 'TRADE_MANUALLY');
    } catch (authErr: unknown) {
      const msg = authErr instanceof Error ? authErr.message : String(authErr);
      const isForbidden = msg.includes('RBAC_FORBIDDEN') || msg.includes('AUTH_ACCOUNT_');
      return NextResponse.json(
        { success: false, error: isForbidden ? `FORBIDDEN: ${msg}` : `UNAUTHORIZED: ${msg}`, timestamp: new Date().toISOString() },
        { status: isForbidden ? 403 : 401 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const draft = body?.actionDraft as CopilotActionDraft | undefined;
    const rawSelected = Array.isArray(body?.selectedAccounts) ? (body.selectedAccounts as SelectedAccountInput[]) : [];

    if (!draft || !draft.kind || !draft.symbol) {
      return NextResponse.json(
        { success: false, error: 'INVALID_DRAFT: actionDraft is required.', timestamp: new Date().toISOString() },
        { status: 400 }
      );
    }

    const activeKillSwitches = await defaultKillSwitchDbAdapter.getActiveKillSwitches().catch(() => []);
    const blockedSwitch = activeKillSwitches.find((ks) => {
      if (!ks.isActive) return false;
      const scope = String(ks.scope || '').toUpperCase();
      if (scope === 'GLOBAL' || scope === 'TRADING' || scope === 'AGENT') return true;
      if (scope === 'USER' && ks.targetId && (ks.targetId.toLowerCase() === auth.user.userId.toLowerCase() || ks.targetId.toLowerCase() === auth.walletAddress.toLowerCase())) {
        return true;
      }
      if (scope === 'TOKEN' && ks.targetId && draft.symbol.toUpperCase().includes(ks.targetId.toUpperCase())) {
        return true;
      }
      return false;
    });
    if (blockedSwitch) {
      return NextResponse.json(
        {
          success: false,
          error: `KILL_SWITCH_ACTIVE: Halted by ${blockedSwitch.scope} kill switch (${blockedSwitch.reason || 'admin halt'}).`,
          timestamp: new Date().toISOString(),
        },
        { status: 503 }
      );
    }

    // Defense-in-depth 3-Zone Transfer Allowlist Guard (Phase EF/EG/FY)
    let isEffectiveTransfer = draft.kind === 'TRANSFER_OWNED';
    if (draft.kind === 'TRANSFER_OWNED' || draft.kind === 'BANKR_PROMPT') {
      const ownedRecords = await listUserOwnedWallets(auth.walletAddress).catch(() => []);
      const ownedAddresses =
        ownedRecords.length > 0 ? ownedRecords.map((w) => w.address) : [auth.walletAddress.toLowerCase()];
      const transferGuard = validateOwnedWalletTransferPrompt(String(draft.bankrPrompt || ''), ownedAddresses);
      if (transferGuard.isTransferCommand) {
        isEffectiveTransfer = true;
      }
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
    }

    // Re-parse USD amounts inside bankrPrompt server-side so tampered client `amountUsd: 1` cannot bypass caps
    let authoritativeAmountUsd = Number(draft.amountUsd || 0);
    if (typeof draft.bankrPrompt === 'string' && draft.bankrPrompt.trim()) {
      const promptUsdMatches = Array.from(draft.bankrPrompt.matchAll(/\$\s*([0-9][0-9,]*(?:\.[0-9]+)?)|([0-9][0-9,]*(?:\.[0-9]+)?)\s*(?:usdc|usdt|usd|dai)\b/gi));
      for (const m of promptUsdMatches) {
        const rawNum = (m[1] || m[2] || '').replace(/,/g, '');
        const parsed = Number(rawNum);
        if (Number.isFinite(parsed) && parsed > authoritativeAmountUsd) {
          authoritativeAmountUsd = parsed;
        }
      }
    }

    const selected = rawSelected
      .filter(
        (a) =>
          a &&
          typeof a.id === 'string' &&
          a.id.trim().length > 0 &&
          ['BINANCE', 'BYBIT', 'BANKR', 'PAPER_SIM'].includes(String(a.rail))
      )
      .slice(0, 15);

    const [platformCfg, entitlement, userPlanId, userPolicy, riskExposure24h, userAddons, used24hTransferUsd] =
      await Promise.all([
        defaultBillingDbAdapter.getPlatformFeeAndRiskConfig().catch(() => null),
        defaultBillingDbAdapter.getUserEntitlement(auth.user.userId).catch(() => ({ planId: 'FREE', hasLiveTrading: false })),
        defaultBillingDbAdapter.getUserPlan(auth.walletAddress).catch(() => 'FREE' as const),
        defaultBillingDbAdapter.getUserRiskPolicy(auth.walletAddress).catch(() => null),
        defaultBillingDbAdapter.getUser24hRiskExposure(auth.user.userId).catch(() => ({
          currentDailyLossUsd: 0,
          currentOpenPositions: 0,
        })),
        defaultBillingDbAdapter.getUserAddonSlots(auth.walletAddress).catch(() => ({
          bankrExtraSlots: 0,
          binanceExtraSlots: 0,
        })),
        isEffectiveTransfer
          ? getUser24hOwnedTransferUsd(auth.walletAddress).catch(() => 0)
          : Promise.resolve(0),
      ]);

    const effectiveLimits = computeEffectiveUserRiskLimits({
      planId: userPlanId,
      userPolicy,
      platformGlobalCap: platformCfg,
    });

    if (effectiveLimits.allowedSymbols.length > 0 && draft.kind !== 'TRANSFER_OWNED') {
      const normalizedTarget = draft.symbol.replace('/', '').toUpperCase();
      const matched = effectiveLimits.allowedSymbols.some(
        (allowed) => allowed.replace('/', '').toUpperCase() === normalizedTarget
      );
      if (!matched) {
        return NextResponse.json(
          {
            success: false,
            error: `SYMBOL_NOT_WHITELISTED: Symbol "${draft.symbol}" is outside your allowedSymbols policy.`,
            timestamp: new Date().toISOString(),
          },
          { status: 400 }
        );
      }
    }

    const exposure = computeMultiAccountExposureCheck({
      amountUsdPerAccount: authoritativeAmountUsd,
      selectedCount: selected.length,
      maxOrderValueUsd: effectiveLimits.maxOrderValueUsd,
      maxDailyLossUsd: effectiveLimits.maxDailyLossUsd,
    });

    if (!exposure.ok) {
      return NextResponse.json(
        { success: false, error: `RISK_REJECTED: ${exposure.reason}`, data: { exposure }, timestamp: new Date().toISOString() },
        { status: 400 }
      );
    }

    if (isEffectiveTransfer) {
      const dailyCapUsd = Math.max(
        effectiveLimits.maxDailyLossUsd,
        Math.round(effectiveLimits.maxOrderValueUsd * 2 * 100) / 100
      );
      const capCheck = computeDailyTransferCapCheck({
        requestedUsd: exposure.totalExposureUsd,
        used24hUsd: used24hTransferUsd,
        dailyCapUsd,
      });
      if (!capCheck.ok) {
        return NextResponse.json(
          {
            success: false,
            error: capCheck.reason || 'TRANSFER_DAILY_CAP_EXCEEDED',
            data: { exposure, transferCap: capCheck },
            timestamp: new Date().toISOString(),
          },
          { status: 400 }
        );
      }
    }

    const pool = getDbPool();
    const results: Array<{
      accountId: string;
      rail: string;
      status: 'QUEUED' | 'DISPATCHED' | 'REJECTED';
      referenceId?: string;
      detail: string;
    }> = [];

    const stage: 'PAPER' | 'TESTNET' | 'LIVE' = entitlement.hasLiveTrading ? 'TESTNET' : 'PAPER';
    const tsBucket = Math.floor(Date.now() / 1000);
    const effectiveVaultCap = computeEffectiveVaultCapacity(userPlanId, userAddons);

    // Pre-fetch Bybit & Binance vault metadata once (eliminates N+1 inside loop & enables soft-freeze checks)
    const [bybitKeysRaw, binanceRowsRaw, resolvedSpotPrice] = await Promise.all([
      selected.some((s) => s.rail === 'BYBIT')
        ? defaultProviderKeyVaultAdapter.listKeys(auth.walletAddress, 'BYBIT').catch(() => [])
        : Promise.resolve([]),
      selected.some((s) => s.rail === 'BINANCE') && pool
        ? pool
            .query(
              'SELECT id, environment, key_permissions, is_default, created_at FROM binance_credentials WHERE user_id = $1 AND is_active = true ORDER BY is_default DESC, created_at ASC',
              [auth.user.userId]
            )
            .then((r) => r.rows)
            .catch(() => [])
        : Promise.resolve([]),
      draft.kind !== 'BANKR_PROMPT' && draft.kind !== 'TRANSFER_OWNED'
        ? resolveRiskGateSpotPriceUsd({
            symbol: draft.symbol,
            providedPrice: draft.orderType === 'LIMIT' ? draft.limitPrice : undefined,
          })
        : Promise.resolve(1.0),
    ]);

    const annotatedBinance = annotateKeysWithQuotaStatus(
      binanceRowsRaw.map((r: any) => ({
        id: String(r.id),
        environment: (String(r.environment || 'TESTNET').toUpperCase() === 'MAINNET' ? 'MAINNET' : 'TESTNET') as 'TESTNET' | 'MAINNET',
        isDefault: Boolean(r.is_default),
        createdAt: String(r.created_at || new Date().toISOString()),
        keyPermissions: r.key_permissions,
      })),
      {
        maxActive: effectiveVaultCap.maxBinanceAccounts,
        allowMainnet: effectiveVaultCap.allowMainnetBinance,
      }
    );

    for (const acct of selected) {
      if (draft.kind === 'BANKR_PROMPT' || draft.kind === 'TRANSFER_OWNED') {
        if (acct.rail !== 'BANKR') {
          results.push({ accountId: acct.id, rail: acct.rail, status: 'REJECTED', detail: 'Non-Bankr account skipped for Bankr prompt.' });
          continue;
        }
        const promptCheck = validateBankrAgentPromptInput(draft.bankrPrompt);
        if (!promptCheck.valid) {
          results.push({ accountId: acct.id, rail: acct.rail, status: 'REJECTED', detail: promptCheck.errorMessage || 'Invalid Bankr prompt' });
          continue;
        }
        const resolved = await defaultProviderKeyVaultAdapter
          .resolveDecryptedKeyForDeploy({
            userIdentifier: auth.walletAddress,
            targetChain: 'base',
            keyId: acct.id,
            provider: 'BANKR',
          })
          .catch(() => null);
        if (!resolved?.apiKey) {
          results.push({ accountId: acct.id, rail: acct.rail, status: 'REJECTED', detail: 'Account not found or not owned by wallet.' });
          continue;
        }
        const bankrRes = await submitBankrAgentPrompt({
          prompt: promptCheck.sanitizedPrompt,
          apiKeyOverride: resolved.apiKey,
        });
        const ok = bankrRes.status === 'pending' || bankrRes.status === 'completed';
        results.push({
          accountId: acct.id,
          rail: 'BANKR',
          status: ok ? 'DISPATCHED' : 'REJECTED',
          referenceId: bankrRes.jobId,
          detail: bankrRes.message || bankrRes.status,
        });
      } else {
        // CEX_LIMIT_ORDER or CEX_MARKET_ORDER (BINANCE, BYBIT, or built-in PAPER_SIM)
        if (acct.rail !== 'BINANCE' && acct.rail !== 'BYBIT' && acct.rail !== 'PAPER_SIM') {
          results.push({ accountId: acct.id, rail: acct.rail, status: 'REJECTED', detail: 'Non-CEX account skipped for CEX order.' });
          continue;
        }

        // Strict Anti-IDOR + Soft-Freeze + Withdrawal-Disabled check per account
        let owned = acct.rail === 'PAPER_SIM' && acct.id === 'paper-sim-default';
        let frozenReason: string | null = null;
        if (acct.rail === 'BINANCE') {
          const matched = annotatedBinance.find((k) => k.id === acct.id);
          owned = Boolean(matched);
          if (matched && matched.quotaStatus !== 'ACTIVE') {
            frozenReason = `Account frozen (${matched.quotaStatus}).`;
          } else if (matched && (matched as any).keyPermissions?.withdraw === true) {
            frozenReason = 'WITHDRAWAL_ENABLED_ON_EXCHANGE: Disable withdrawals on Binance key first.';
          }
        } else if (acct.rail === 'BYBIT') {
          owned = bybitKeysRaw.some((k) => k.id === acct.id);
        }

        if (!owned) {
          results.push({ accountId: acct.id, rail: acct.rail, status: 'REJECTED', detail: 'Account not found or not owned by wallet.' });
          continue;
        }
        if (frozenReason) {
          results.push({ accountId: acct.id, rail: acct.rail, status: 'REJECTED', detail: frozenReason });
          continue;
        }

        const effectiveStage: 'PAPER' | 'TESTNET' | 'LIVE' = acct.rail === 'PAPER_SIM' ? 'PAPER' : stage;
        const unitPriceUsd = resolvedSpotPrice > 0 ? resolvedSpotPrice : 1.0;
        const assetQuantity = Number((authoritativeAmountUsd / unitPriceUsd).toFixed(8));
        const idempotencyKey = `copilot:${acct.rail.toLowerCase()}:${acct.id.slice(0, 8)}:${draft.symbol}:${draft.side}:${tsBucket}`;

        // Enforce deterministic TradingRiskGate per account intent (AGENTS.md Rule 5)
        const { decision: riskDecision } = TradingRiskGate.evaluateIntent(
          {
            userId: auth.user.userId,
            stage: effectiveStage,
            symbol: draft.symbol,
            side: draft.side,
            type: draft.orderType === 'LIMIT' ? 'LIMIT' : 'MARKET',
            quantity: assetQuantity,
            price: unitPriceUsd,
            maxSlippagePct: effectiveLimits.maxSlippagePct,
            idempotencyKey,
          },
          {
            maxOrderValueUsd: effectiveLimits.maxOrderValueUsd,
            maxDailyLossUsd: effectiveLimits.maxDailyLossUsd,
            currentDailyLossUsd: riskExposure24h.currentDailyLossUsd,
            maxOpenPositions: 5,
            currentOpenPositions: riskExposure24h.currentOpenPositions,
          },
          entitlement,
          activeKillSwitches
        );

        if (!riskDecision.isApproved) {
          results.push({
            accountId: acct.id,
            rail: acct.rail,
            status: 'REJECTED',
            detail: `RISK_REJECTED: ${riskDecision.reason || 'Blocked by Risk Gate'}`,
          });
          continue;
        }

        const intentId = await saveTradeIntent({
          userId: auth.user.userId,
          stage: effectiveStage,
          symbol: draft.symbol,
          side: draft.side,
          type: draft.orderType === 'LIMIT' ? 'LIMIT' : 'MARKET',
          quantity: assetQuantity,
          price: unitPriceUsd,
          idempotencyKey,
          status: 'APPROVED',
          riskDecisionReason: `COPILOT_CONFIRMED:${acct.rail}:${acct.id.slice(0, 8)}`,
        });

        results.push({
          accountId: acct.id,
          rail: acct.rail,
          status: 'QUEUED',
          referenceId: intentId,
          detail: `${draft.orderType} ${draft.side} ${assetQuantity} ${draft.symbol} (~$${authoritativeAmountUsd}${draft.limitPrice ? ` @ $${draft.limitPrice}` : ''}) queued [${effectiveStage}]`,
        });
      }
    }

    const queuedOrDispatchedCount = results.filter((r) => r.status !== 'REJECTED').length;

    await defaultKolDbAdapter.createAuditLog(
      auth.user.userId,
      'COPILOT_MULTI_ACCOUNT_CONFIRMED',
      undefined,
      `kind=${draft.kind} symbol=${draft.symbol} accounts=${selected.length} totalUsd=${exposure.totalExposureUsd}`
    );

    if (queuedOrDispatchedCount > 0) {
      await notifyUserWebhookBestEffort({
        resolveWebhookUrl: async () => {
          const resolved = await defaultProviderKeyVaultAdapter
            .resolveDecryptedKeyForDeploy({
              userIdentifier: auth.walletAddress,
              targetChain: 'all',
              provider: 'WEBHOOK',
            })
            .catch(() => null);
          return resolved?.apiKey || null;
        },
        payload: {
          event: 'ORDER_APPROVED',
          title: `Copilot ${draft.orderType} ${draft.side} ${draft.symbol}`,
          message: `Confirmed across ${queuedOrDispatchedCount} account(s) · Total $${exposure.totalExposureUsd}${draft.limitPrice ? ` @ $${draft.limitPrice}` : ''}`,
          metadata: {
            kind: draft.kind,
            symbol: draft.symbol,
            accounts: queuedOrDispatchedCount,
            totalExposureUsd: exposure.totalExposureUsd,
          },
        },
      }).catch(() => {});
    }

    return NextResponse.json(
      {
        success: true,
        data: {
          exposure,
          results,
          queuedOrDispatchedCount,
        },
        timestamp: new Date().toISOString(),
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || 'COPILOT_CONFIRM_FAILED', timestamp: new Date().toISOString() },
      { status: 500 }
    );
  }
}
