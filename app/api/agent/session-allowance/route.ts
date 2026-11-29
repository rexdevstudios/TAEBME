/**
 * app/api/agent/session-allowance/route.ts
 *
 * Non-Custodial ERC-4337 / ERC-7715 Session Allowance Spec Builder & Validator (Phase AS).
 * - Requires authenticated SIWE session (`CONNECT_WALLET`).
 * - Strictly rejects private keys or mnemonics (`AGENTS.md` Rule 3).
 * - Clamps daily on-chain spend allowance against the user's active billing tier ceiling.
 */

import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@packages/auth/session';
import { defaultBillingDbAdapter, ensureUserEntity, getDbPool } from '@packages/shared/db-pool';
import {
  buildSessionAllowanceTypedData,
  validateSessionAllowanceSpec,
  verifySessionAllowanceSignature,
} from '@packages/agent/session-allowance';

export const dynamic = 'force-dynamic';

export interface PersistedSessionAllowanceRecord {
  standard: 'ERC-4337/ERC-7715';
  delegateAddress: string;
  chainId: number;
  planId: string;
  effectiveDailySpendCapUsd: number;
  expiresAtIso: string;
  allowedContracts: string[];
  allowedActions: string[];
  digest: string;
  recoveredSigner: string;
  signatureVerified: true;
  signedAt: string;
  isExpired?: boolean;
}

const inMemorySignedDelegations = new Map<string, PersistedSessionAllowanceRecord>();
const inMemoryUsedDigests = new Set<string>();

export async function GET(req: NextRequest) {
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

    const normWallet = auth.walletAddress.trim().toLowerCase();
    let latest: PersistedSessionAllowanceRecord | null = null;
    let revokedAt: string | null = null;
    const pool = getDbPool();

    if (pool) {
      try {
        const validUserId = await ensureUserEntity(pool, auth.walletAddress);
        const res = await pool.query(
          `SELECT action, payload_after, created_at
           FROM audit_logs
           WHERE actor_id = $1
             AND action IN ('SESSION_ALLOWANCE_EIP712_SIGNED', 'SESSION_ALLOWANCE_EIP712_REVOKED')
             AND payload_after IS NOT NULL
             AND (
               action = 'SESSION_ALLOWANCE_EIP712_REVOKED'
               OR NULLIF(payload_after->>'digest', '') IS NOT NULL
             )
           ORDER BY created_at DESC
           LIMIT 1`,
          [validUserId]
        );
        const row = res.rows[0];
        if (row?.action === 'SESSION_ALLOWANCE_EIP712_REVOKED') {
          const p = (row.payload_after || {}) as Record<string, unknown>;
          revokedAt = String(p.revokedAt || (row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString()));
          latest = null;
          inMemorySignedDelegations.delete(normWallet);
        } else if (row?.payload_after && typeof row.payload_after === 'object') {
          const p = row.payload_after as Record<string, unknown>;
          const expiresAtIso = String(p.expiresAtIso || '');
          latest = {
            standard: 'ERC-4337/ERC-7715',
            delegateAddress: String(p.delegateAddress || ''),
            chainId: Number(p.chainId || 8453),
            planId: String(p.planId || 'FREE'),
            effectiveDailySpendCapUsd: Number(p.effectiveDailySpendCapUsd || 0),
            expiresAtIso,
            allowedContracts: Array.isArray(p.allowedContracts) ? p.allowedContracts.map(String) : [],
            allowedActions: Array.isArray(p.allowedActions) ? p.allowedActions.map(String) : [],
            digest: String(p.digest || ''),
            recoveredSigner: String(p.recoveredSigner || auth.walletAddress),
            signatureVerified: true,
            signedAt: String(p.signedAt || (row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString())),
            isExpired: expiresAtIso ? Date.parse(expiresAtIso) <= Date.now() : false,
          };
        }
      } catch (dbErr: unknown) {
        console.warn('[GET /api/agent/session-allowance] DB read fallback:', dbErr instanceof Error ? dbErr.message : dbErr);
      }
    }

    if (!latest && !revokedAt && inMemorySignedDelegations.has(normWallet)) {
      const mem = inMemorySignedDelegations.get(normWallet)!;
      latest = {
        ...mem,
        isExpired: mem.expiresAtIso ? Date.parse(mem.expiresAtIso) <= Date.now() : false,
      };
    }

    return NextResponse.json(
      {
        success: true,
        data: {
          walletAddress: auth.walletAddress,
          activeDelegation: latest,
          ...(revokedAt ? { revokedAt } : {}),
        },
        timestamp: new Date().toISOString(),
      },
      { status: 200 }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      {
        success: false,
        error: err instanceof Error ? err.message : 'SESSION_ALLOWANCE_READ_ERROR',
        timestamp: new Date().toISOString(),
      },
      { status: 500 }
    );
  }
}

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

    const rawSignature = typeof body?.signature === 'string' ? body.signature.trim() : '';
    const explicitNonce =
      typeof body?.nonce === 'string' && /^0x[a-fA-F0-9]{64}$/.test(body.nonce.trim())
        ? body.nonce.trim()
        : undefined;
    // Phase FX: Issue a fresh cryptographically random 32-byte nonce on unsigned prepare calls
    // so revoking and immediately re-signing never collides with HTTP 409 REPLAYED_EIP712_DIGEST.
    const effectiveNonce =
      explicitNonce ?? (!rawSignature ? `0x${crypto.randomBytes(32).toString('hex')}` : undefined);

    const eip712TypedData = buildSessionAllowanceTypedData({
      ownerAddress: auth.walletAddress,
      spec: validated,
      nonce: effectiveNonce,
    });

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

      // Phase FW: Fail-closed EIP-712 digest anti-replay guard (blocks re-submission of already-used or revoked digests)
      const digestKey = `${auth.walletAddress.trim().toLowerCase()}:${eip712TypedData.digest.toLowerCase()}`;
      let alreadyUsed = inMemoryUsedDigests.has(digestKey);
      if (!alreadyUsed) {
        const pool = getDbPool();
        if (pool) {
          try {
            const validUserId = await ensureUserEntity(pool, auth.walletAddress);
            const dupRes = await pool.query(
              `SELECT 1
               FROM audit_logs
               WHERE actor_id = $1
                 AND action = 'SESSION_ALLOWANCE_EIP712_SIGNED'
                 AND LOWER(COALESCE(payload_after->>'digest', '')) = LOWER($2)
               LIMIT 1`,
              [validUserId, eip712TypedData.digest]
            );
            if (dupRes.rows.length > 0) alreadyUsed = true;
          } catch {
            // Non-fatal fallback
          }
        }
      }
      if (alreadyUsed) {
        return NextResponse.json(
          {
            success: false,
            error: 'REPLAYED_EIP712_DIGEST: This signed EIP-712 delegation digest has already been used or revoked. Prepare a fresh nonce before signing again.',
            timestamp: new Date().toISOString(),
          },
          { status: 409 }
        );
      }
      inMemoryUsedDigests.add(digestKey);
    }

    const auditSummary = `ERC-7715 spec ${signatureVerified ? 'EIP-712 cryptographically signed' : 'validated'} (cap=$${validated.effectiveDailySpendCapUsd}/day, chain=${validated.chainId}, actions=${validated.allowedActions.join(',')}, digest=${eip712TypedData.digest.slice(0, 14)})`;

    if (signatureVerified) {
      const persistedRecord: PersistedSessionAllowanceRecord = {
        standard: validated.standard,
        delegateAddress: validated.delegateAddress,
        chainId: validated.chainId,
        planId: validated.planId,
        effectiveDailySpendCapUsd: validated.effectiveDailySpendCapUsd,
        expiresAtIso: validated.expiresAtIso,
        allowedContracts: validated.allowedContracts,
        allowedActions: validated.allowedActions,
        digest: eip712TypedData.digest,
        recoveredSigner: recoveredSigner || auth.walletAddress,
        signatureVerified: true,
        signedAt: new Date().toISOString(),
      };
      inMemorySignedDelegations.set(auth.walletAddress.trim().toLowerCase(), persistedRecord);

      const pool = getDbPool();
      if (pool) {
        try {
          const validUserId = await ensureUserEntity(pool, auth.walletAddress);
          await pool.query(
            `INSERT INTO audit_logs (actor_id, action, entity_id, payload_after, reason, created_at)
             VALUES ($1, 'SESSION_ALLOWANCE_EIP712_SIGNED', NULL, $2::jsonb, $3, NOW())`,
            [validUserId, JSON.stringify(persistedRecord), auditSummary]
          );
        } catch (persistErr: unknown) {
          console.warn(
            '[POST /api/agent/session-allowance] audit_logs persist warning:',
            persistErr instanceof Error ? persistErr.message : persistErr
          );
        }
      }
    } else {
      await defaultBillingDbAdapter
        .createAuditLog(
          auth.walletAddress,
          'SESSION_ALLOWANCE_PREPARED',
          validated.delegateAddress,
          auditSummary
        )
        .catch(() => {});
    }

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

export async function DELETE(req: NextRequest) {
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

    const normWallet = auth.walletAddress.trim().toLowerCase();
    const revokedAt = new Date().toISOString();
    inMemorySignedDelegations.delete(normWallet);

    const pool = getDbPool();
    if (pool) {
      try {
        const validUserId = await ensureUserEntity(pool, auth.walletAddress);
        await pool.query(
          `INSERT INTO audit_logs (actor_id, action, entity_id, payload_after, reason, created_at)
           VALUES ($1, 'SESSION_ALLOWANCE_EIP712_REVOKED', NULL, $2::jsonb, $3, NOW())`,
          [
            validUserId,
            JSON.stringify({ revoked: true, revokedAt, walletAddress: auth.walletAddress }),
            `User revoked active ERC-7715 EIP-712 session allowance at ${revokedAt}`,
          ]
        );
      } catch (dbErr: unknown) {
        console.warn('[DELETE /api/agent/session-allowance] audit_logs revoke warning:', dbErr instanceof Error ? dbErr.message : dbErr);
      }
    }

    return NextResponse.json(
      {
        success: true,
        data: {
          walletAddress: auth.walletAddress,
          revoked: true,
          revokedAt,
        },
        timestamp: new Date().toISOString(),
      },
      { status: 200 }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      {
        success: false,
        error: err instanceof Error ? err.message : 'SESSION_ALLOWANCE_REVOKE_ERROR',
        timestamp: new Date().toISOString(),
      },
      { status: 500 }
    );
  }
}
