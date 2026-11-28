/**
 * app/api/agent/session-allowance/route.ts
 *
 * Non-Custodial ERC-4337 / ERC-7715 Session Allowance Spec Builder & Validator (Phase AS).
 * - Requires authenticated SIWE session (`CONNECT_WALLET`).
 * - Strictly rejects private keys or mnemonics (`AGENTS.md` Rule 3).
 * - Clamps daily on-chain spend allowance against the user's active billing tier ceiling.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@packages/auth/session';
import { defaultBillingDbAdapter } from '@packages/shared/db-pool';
import {
  buildSessionAllowanceTypedData,
  validateSessionAllowanceSpec,
  verifySessionAllowanceSignature,
} from '@packages/agent/session-allowance';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    let auth;
    try {
      auth = await requireCapability(req, 'CONNECT_WALLET');
    } catch (authErr: unknown) {
      const msg = authErr instanceof Error ? authErr.message : String(authErr);
      const isForbidden = msg.includes('RBAC_FORBIDDEN') || msg.includes('AUTH_ACCOUNT');
      return NextResponse.json(
        {
          success: false,
          error: isForbidden ? `FORBIDDEN: ${msg}` : `UNAUTHORIZED: ${msg}`,
          timestamp: new Date().toISOString(),
        },
        { status: isForbidden ? 403 : 401 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const userPlan = await defaultBillingDbAdapter.getUserPlan(auth.walletAddress).catch(() => 'FREE' as const);

    let validated;
    try {
      validated = validateSessionAllowanceSpec(
        {
          delegateAddress: typeof body?.delegateAddress === 'string' ? body.delegateAddress : auth.walletAddress,
          chainId: Number(body?.chainId ?? 8453),
          dailySpendCapUsd: Number(body?.dailySpendCapUsd ?? 100),
          expiresAtIso:
            typeof body?.expiresAtIso === 'string'
              ? body.expiresAtIso
              : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
          allowedContracts: Array.isArray(body?.allowedContracts)
            ? body.allowedContracts
            : ['0x0000000000001fF3684f28c67538d4D072C22734'],
          allowedActions: Array.isArray(body?.allowedActions) ? body.allowedActions : ['SWAP_DEX'],
        },
        userPlan
      );
    } catch (valErr: unknown) {
      return NextResponse.json(
        {
          success: false,
          error: valErr instanceof Error ? valErr.message : 'INVALID_SESSION_ALLOWANCE_SPEC',
          timestamp: new Date().toISOString(),
        },
        { status: 400 }
      );
    }

    const eip712TypedData = buildSessionAllowanceTypedData({
      ownerAddress: auth.walletAddress,
      spec: validated,
      nonce: typeof body?.nonce === 'string' ? body.nonce : undefined,
    });

    const rawSignature = typeof body?.signature === 'string' ? body.signature.trim() : '';
    let signatureVerified = false;
    let recoveredSigner: string | undefined;

    if (rawSignature) {
      const sigCheck = verifySessionAllowanceSignature({
        ownerAddress: auth.walletAddress,
        typedData: eip712TypedData,
        signature: rawSignature,
      });
      if (!sigCheck.valid) {
        return NextResponse.json(
          {
            success: false,
            error: `INVALID_EIP712_SIGNATURE: ${sigCheck.reason || 'Signature verification failed'}`,
            timestamp: new Date().toISOString(),
          },
          { status: 401 }
        );
      }
      signatureVerified = true;
      recoveredSigner = sigCheck.recoveredAddress;
    }

    await defaultBillingDbAdapter
      .createAuditLog(
        auth.walletAddress,
        signatureVerified ? 'SESSION_ALLOWANCE_EIP712_SIGNED' : 'SESSION_ALLOWANCE_PREPARED',
        validated.delegateAddress,
        `ERC-7715 spec ${signatureVerified ? 'EIP-712 cryptographically signed' : 'validated'} (cap=$${validated.effectiveDailySpendCapUsd}/day, chain=${validated.chainId}, actions=${validated.allowedActions.join(',')}, digest=${eip712TypedData.digest.slice(0, 14)})`
      )
      .catch(() => {});

    return NextResponse.json(
      {
        success: true,
        data: {
          ...validated,
          eip712TypedData,
          signatureVerified,
          ...(recoveredSigner ? { recoveredSigner } : {}),
        },
        timestamp: new Date().toISOString(),
      },
      { status: 200 }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      {
        success: false,
        error: err instanceof Error ? err.message : 'SESSION_ALLOWANCE_ERROR',
        timestamp: new Date().toISOString(),
      },
      { status: 500 }
    );
  }
}
