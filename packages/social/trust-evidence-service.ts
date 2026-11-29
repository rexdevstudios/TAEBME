// ============================================================================
// TRUST EVIDENCE SERVICE — Phase 1
// Manages evidence ledger, trust profile materialization, and World ID
// persistent nullifier registration.
//
// ARCHITECTURE:
//   - trust_evidence table is the SOURCE OF TRUTH
//   - user_trust_profiles is MATERIALIZED DERIVED STATE (re-evaluated on change)
//   - verified_nullifiers persists anti-replay across process/server restarts
//
// CANONICAL CONSTRAINT:
//   - This is the ONLY place trust evidence is recorded.
//   - Do NOT write directly to trust_evidence table in other services.
//   - Do NOT create a second trust recording path.
// ============================================================================

import { Pool } from 'pg';
import {
  TrustEvidence,
  UserTrustProfile,
  VerifiedNullifier,
  RecordEvidenceParams,
  RegisterNullifierParams,
  TrustTier,
  EvidenceType,
  evaluateTrustTier,
} from '../shared/types/trust';

export class TrustEvidenceService {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  // --------------------------------------------------------------------------
  // A. TRUST EVIDENCE LEDGER
  // --------------------------------------------------------------------------

  /**
   * Records a trust evidence entry.
   * Idempotent: if evidence with same (evidence_type, source_id) already exists,
   * returns the existing record without error or duplication.
   *
   * @param params - Evidence parameters including subject, type, source, direction
   * @returns The created or existing TrustEvidence record
   */
  async recordEvidence(params: RecordEvidenceParams): Promise<TrustEvidence> {
    const {
      subjectUserId,
      evidenceType,
      sourceType,
      sourceId,
      direction,
      campaignId = null,
      metadata = {},
    } = params;

    // INSERT ON CONFLICT DO NOTHING — idempotent via UNIQUE(evidence_type, source_id)
    const res = await this.pool.query<{
      id: string;
      subject_user_id: string;
      evidence_type: string;
      source_type: string;
      source_id: string;
      direction: string;
      status: string;
      campaign_id: string | null;
      metadata: Record<string, unknown>;
      created_at: Date;
      invalidated_at: Date | null;
      invalidated_reason: string | null;
    }>(
      `INSERT INTO trust_evidence
         (subject_user_id, evidence_type, source_type, source_id,
          direction, status, campaign_id, metadata, created_at)
       VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6, $7::jsonb, NOW())
       ON CONFLICT (evidence_type, source_id)
       DO NOTHING
       RETURNING *`,
      [
        subjectUserId,
        evidenceType,
        sourceType,
        sourceId,
        direction,
        campaignId,
        JSON.stringify(metadata),
      ]
    );

    // If ON CONFLICT triggered (row already existed), fetch existing record
    if (res.rows.length === 0) {
      const existingRes = await this.pool.query<{
        id: string;
        subject_user_id: string;
        evidence_type: string;
        source_type: string;
        source_id: string;
        direction: string;
        status: string;
        campaign_id: string | null;
        metadata: Record<string, unknown>;
        created_at: Date;
        invalidated_at: Date | null;
        invalidated_reason: string | null;
      }>(
        `SELECT * FROM trust_evidence
         WHERE evidence_type = $1 AND source_id = $2`,
        [evidenceType, sourceId]
      );
      const r = existingRes.rows[0];
      return this._mapEvidence(r);
    }

    const evidence = this._mapEvidence(res.rows[0]);

    // Materialize trust profile after new evidence recorded
    await this.materializeProfile(subjectUserId);

    return evidence;
  }

  /**
   * Invalidates an existing trust evidence entry.
   * Does NOT delete — preserves audit trail.
   * Should be used when evidence is found to be fraudulent or reversed.
   *
   * @param evidenceId - UUID of the trust_evidence row
   * @param reason - Human-readable reason for invalidation
   */
  async invalidateEvidence(evidenceId: string, reason: string): Promise<void> {
    const res = await this.pool.query(
      `UPDATE trust_evidence
       SET status = 'INVALIDATED',
           invalidated_at = NOW(),
           invalidated_reason = $2
       WHERE id = $1 AND status = 'ACTIVE'
       RETURNING subject_user_id`,
      [evidenceId, reason]
    );

    // Re-materialize profile for affected user
    if (res.rows.length > 0) {
      await this.materializeProfile(res.rows[0].subject_user_id);
    }
  }

  /**
   * Fetches all active evidence for a given user.
   */
  async getActiveEvidence(userId: string, campaignId?: string): Promise<TrustEvidence[]> {
    const params: unknown[] = [userId];
    let query = `
      SELECT * FROM trust_evidence
      WHERE subject_user_id = $1 AND status = 'ACTIVE'
    `;
    if (campaignId) {
      params.push(campaignId);
      query += ` AND campaign_id = $${params.length}`;
    }
    query += ` ORDER BY created_at DESC`;

    const res = await this.pool.query(query, params);
    return res.rows.map((r) => this._mapEvidence(r));
  }

  // --------------------------------------------------------------------------
  // B. USER TRUST PROFILE — MATERIALIZED STATE
  // --------------------------------------------------------------------------

  /**
   * Materializes (creates or updates) the user_trust_profiles row
   * by counting active evidence and evaluating tier deterministically.
   * Called automatically after recordEvidence() and invalidateEvidence().
   *
   * @param userId - UUID of the user
   * @returns The updated UserTrustProfile
   */
  async materializeProfile(userId: string): Promise<UserTrustProfile> {
    // Count active positive and negative evidence
    const countRes = await this.pool.query<{
      positive_count: string;
      negative_count: string;
      has_world_id: boolean;
      has_gitcoin: boolean;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE direction = 'POSITIVE') AS positive_count,
         COUNT(*) FILTER (WHERE direction = 'NEGATIVE') AS negative_count,
         BOOL_OR(evidence_type = 'WORLD_ID_VERIFIED') AS has_world_id,
         BOOL_OR(evidence_type = 'GITCOIN_PASSPORT') AS has_gitcoin
       FROM trust_evidence
       WHERE subject_user_id = $1 AND status = 'ACTIVE'`,
      [userId]
    );

    const counts = countRes.rows[0];
    const positiveCount = parseInt(counts?.positive_count ?? '0', 10);
    const negativeCount = parseInt(counts?.negative_count ?? '0', 10);
    const isWorldIdVerified = counts?.has_world_id ?? false;
    const isGitcoinVerified = counts?.has_gitcoin ?? false;

    const tier = evaluateTrustTier(positiveCount, negativeCount, isWorldIdVerified, isGitcoinVerified);

    // Upsert user_trust_profiles
    const upsertRes = await this.pool.query<{
      user_id: string;
      trust_tier: string;
      evaluation_version: number;
      positive_evidence_count: number;
      negative_evidence_count: number;
      is_world_id_verified: boolean;
      is_gitcoin_verified: boolean;
      last_evaluated_at: Date;
      created_at: Date;
      updated_at: Date;
    }>(
      `INSERT INTO user_trust_profiles
         (user_id, trust_tier, evaluation_version, positive_evidence_count,
          negative_evidence_count, is_world_id_verified, is_gitcoin_verified,
          last_evaluated_at, created_at, updated_at)
       VALUES ($1, $2, 1, $3, $4, $5, $6, NOW(), NOW(), NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         trust_tier = EXCLUDED.trust_tier,
         positive_evidence_count = EXCLUDED.positive_evidence_count,
         negative_evidence_count = EXCLUDED.negative_evidence_count,
         is_world_id_verified = EXCLUDED.is_world_id_verified,
         is_gitcoin_verified = EXCLUDED.is_gitcoin_verified,
         last_evaluated_at = NOW(),
         updated_at = NOW()
       RETURNING *`,
      [userId, tier, positiveCount, negativeCount, isWorldIdVerified, isGitcoinVerified]
    );

    return this._mapProfile(upsertRes.rows[0]);
  }

  /**
   * Gets the materialized trust profile for a user, or returns null if not yet created.
   */
  async getProfile(userId: string): Promise<UserTrustProfile | null> {
    if (
      typeof userId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId.trim())
    ) {
      return null;
    }
    const res = await this.pool.query(
      `SELECT * FROM user_trust_profiles WHERE user_id = $1`,
      [userId.trim()]
    );
    if (res.rows.length === 0) return null;
    return this._mapProfile(res.rows[0]);
  }

  // --------------------------------------------------------------------------
  // C. WORLD ID PERSISTENT NULLIFIER REGISTRY
  // --------------------------------------------------------------------------

  /**
   * Checks if a nullifier has already been used within the given scope.
   * Uses DB query — survives process restart.
   *
   * @param nullifierHash - The 32-byte hex nullifier hash
   * @param scopeType - 'CAMPAIGN' or 'GLOBAL'
   * @param scopeId - campaign UUID or 'global'
   * @returns true if nullifier already registered (replay attempt)
   */
  async isNullifierUsed(
    nullifierHash: string,
    scopeType: 'CAMPAIGN' | 'GLOBAL',
    scopeId: string
  ): Promise<boolean> {
    const res = await this.pool.query(
      `SELECT 1 FROM verified_nullifiers
       WHERE nullifier_hash = $1 AND scope_type = $2 AND scope_id = $3
       LIMIT 1`,
      [nullifierHash.toLowerCase(), scopeType, scopeId]
    );
    return res.rows.length > 0;
  }

  /**
   * Registers a nullifier in persistent storage.
   * Idempotent: if already registered, silently succeeds (ON CONFLICT DO NOTHING).
   * Returns true if newly registered, false if already existed (concurrent duplicate).
   *
   * @param params - Nullifier registration parameters
   * @returns true = newly registered, false = already existed
   */
  async registerNullifier(params: RegisterNullifierParams): Promise<boolean> {
    const {
      nullifierHash,
      scopeType,
      scopeId,
      credentialType = 'orb',
      action,
      signal,
    } = params;

    const res = await this.pool.query(
      `INSERT INTO verified_nullifiers
         (nullifier_hash, scope_type, scope_id, credential_type, action, signal, verified_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (nullifier_hash, scope_type, scope_id)
       DO NOTHING
       RETURNING id`,
      [nullifierHash.toLowerCase(), scopeType, scopeId, credentialType, action ?? null, signal ?? null]
    );

    return res.rows.length > 0; // true = inserted, false = conflict (already existed)
  }

  /**
   * Fetches a registered nullifier record (for debugging/audit).
   */
  async getNullifier(
    nullifierHash: string,
    scopeType: 'CAMPAIGN' | 'GLOBAL',
    scopeId: string
  ): Promise<VerifiedNullifier | null> {
    const res = await this.pool.query(
      `SELECT * FROM verified_nullifiers
       WHERE nullifier_hash = $1 AND scope_type = $2 AND scope_id = $3
       LIMIT 1`,
      [nullifierHash.toLowerCase(), scopeType, scopeId]
    );
    if (res.rows.length === 0) return null;
    return this._mapNullifier(res.rows[0]);
  }

  // --------------------------------------------------------------------------
  // D. PRIVATE MAPPERS
  // --------------------------------------------------------------------------

  private _mapEvidence(r: {
    id: string;
    subject_user_id: string;
    evidence_type: string;
    source_type: string;
    source_id: string;
    direction: string;
    status: string;
    campaign_id: string | null;
    metadata: Record<string, unknown>;
    created_at: Date;
    invalidated_at: Date | null;
    invalidated_reason: string | null;
  }): TrustEvidence {
    return {
      id: r.id,
      subjectUserId: r.subject_user_id,
      evidenceType: r.evidence_type as EvidenceType,
      sourceType: r.source_type as TrustEvidence['sourceType'],
      sourceId: r.source_id,
      direction: r.direction as TrustEvidence['direction'],
      status: r.status as TrustEvidence['status'],
      campaignId: r.campaign_id,
      metadata: r.metadata ?? {},
      createdAt: r.created_at,
      invalidatedAt: r.invalidated_at,
      invalidatedReason: r.invalidated_reason,
    };
  }

  private _mapProfile(r: {
    user_id: string;
    trust_tier: string;
    evaluation_version: number;
    positive_evidence_count: number;
    negative_evidence_count: number;
    is_world_id_verified: boolean;
    is_gitcoin_verified: boolean;
    last_evaluated_at: Date;
    created_at: Date;
    updated_at: Date;
  }): UserTrustProfile {
    return {
      userId: r.user_id,
      trustTier: r.trust_tier as TrustTier,
      evaluationVersion: r.evaluation_version,
      positiveEvidenceCount: r.positive_evidence_count,
      negativeEvidenceCount: r.negative_evidence_count,
      isWorldIdVerified: r.is_world_id_verified,
      isGitcoinVerified: r.is_gitcoin_verified,
      lastEvaluatedAt: r.last_evaluated_at,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  private _mapNullifier(r: {
    id: string;
    nullifier_hash: string;
    scope_type: string;
    scope_id: string;
    credential_type: string;
    action: string | null;
    signal: string | null;
    verified_at: Date;
  }): VerifiedNullifier {
    return {
      id: r.id,
      nullifierHash: r.nullifier_hash,
      scopeType: r.scope_type as 'CAMPAIGN' | 'GLOBAL',
      scopeId: r.scope_id,
      credentialType: r.credential_type as 'orb' | 'phone',
      action: r.action,
      signal: r.signal,
      verifiedAt: r.verified_at,
    };
  }
}
