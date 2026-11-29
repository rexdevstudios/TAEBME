// ============================================================================
// WORLD ID CRYPTOGRAPHIC VERIFIER — Phase 3B (B-05)
// Real Developer API v2 Client for World ID ZK-SNARK Verification
// ============================================================================

import { WorldIdProofPayload } from '../shared/types/domain';

export interface WorldIdVerificationResponse {
  success: boolean;
  code?: string;
  detail?: string;
  attribute?: string | null;
  action?: string;
  nullifierHash?: string;
}

export interface WorldIdVerifier {
  verifyProof(payload: WorldIdProofPayload, campaignId: string): Promise<WorldIdVerificationResponse>;
}

export class RealWorldIdVerifier implements WorldIdVerifier {
  private static readonly BASE_URL = 'https://developer.worldcoin.org/api/v2/verify';

  private appId: string;

  constructor(appId?: string) {
    this.appId = appId || process.env.WORLDCOIN_APP_ID || '';
  }

  isConfigured(): boolean {
    return Boolean(this.appId);
  }

  async verifyProof(payload: WorldIdProofPayload, campaignId: string): Promise<WorldIdVerificationResponse> {
    if (!this.isConfigured()) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('WORLD_ID_UNCONFIGURED: Missing WORLDCOIN_APP_ID in production environment');
      }
      throw new Error('WORLD_ID_UNCONFIGURED: Worldcoin App ID is not configured');
    }

    const endpoint = `${RealWorldIdVerifier.BASE_URL}/${this.appId}`;
    const action = payload.action || process.env.WORLDCOIN_ACTION || campaignId;
    const signal = payload.signal || '';

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000); // 10s fail-closed timeout

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'RTrader-SocialFi/1.0',
        },
        body: JSON.stringify({
          nullifier_hash: payload.nullifierHash,
          merkle_root: payload.merkleRoot,
          proof: payload.proof,
          credential_type: payload.credentialType || 'orb',
          action,
          signal,
        }),
        signal: controller.signal,
      });

      const data = (await res.json().catch(() => ({}))) as any;

      if (!res.ok) {
        return {
          success: false,
          code: data.code || `HTTP_${res.status}`,
          detail: data.detail || 'World ID verification rejected by Worldcoin API',
          attribute: data.attribute,
        };
      }

      return {
        success: data.success === true,
        action: data.action,
        nullifierHash: data.nullifier_hash,
      };
    } catch (err: any) {
      if (err.name === 'AbortError') {
        throw new Error('WORLD_ID_TIMEOUT: World ID verification request timed out');
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }
}

/**
 * Mock World ID Verifier for unit tests and local deterministic development.
 */
export class MockWorldIdVerifier implements WorldIdVerifier {
  constructor(
    private shouldPass: boolean = true,
    private errorCode: string = 'invalid_proof',
    private shouldThrow: boolean = false,
    private errorMessage: string = 'World ID service unreachable'
  ) {}

  async verifyProof(payload: WorldIdProofPayload, _campaignId: string): Promise<WorldIdVerificationResponse> {
    if (this.shouldThrow) {
      throw new Error(this.errorMessage);
    }

    if (!this.shouldPass) {
      return {
        success: false,
        code: this.errorCode,
        detail: 'Mock ZK-SNARK verification rejection',
      };
    }

    return {
      success: true,
      action: payload.action,
      nullifierHash: payload.nullifierHash,
    };
  }
}
