// ============================================================================
// TRUST & GROWTH DOMAIN TYPES — Phase 1
// Evidence-based trust system. Evidence ledger is source of truth.
// Profile is materialized derived state.
// ============================================================================

// ----------------------------------------------------------------------------
// Enumerations
// ----------------------------------------------------------------------------

export type TrustTier = 'NEW' | 'VERIFIED' | 'ESTABLISHED' | 'TRUSTED' | 'REVIEW';

export type EvidenceDirection = 'POSITIVE' | 'NEGATIVE';

export type EvidenceStatus = 'ACTIVE' | 'INVALIDATED';

/**
 * Catalog of all evidence types that can be recorded.
 * Each type maps to a known source and direction.
 */
export type EvidenceType =
  | 'WORLD_ID_VERIFIED'     // ZK proof of unique humanity via World ID orb or phone
  | 'BOUNTY_COMPLETED'      // KOL verified and completed a bounty campaign
  | 'GITCOIN_PASSPORT'      // Gitcoin Passport stamp cluster verified
  | 'PLATFORM_ACTION';      // Reserved for future platform actions (e.g. referral activation)

export type EvidenceSourceType =
  | 'WORLD_ID'   // Source: World ID ZK-SNARK verification
  | 'BOUNTY'     // Source: BountyEscrowService.submitAndVerifyClaim()
  | 'GITCOIN'    // Source: Gitcoin Passport API
  | 'PLATFORM'   // Source: platform-side event (e.g. referral qualifying activity)
  | 'MANUAL';    // Source: admin/risk manual decision (requires createAuditLog)

/**
 * Campaign type discriminator for bounty_campaigns table.
 * NOT to be confused with claim behavior types (HOLD/STAKE/SOCIAL).
 * Claim behavior is determined by the claim submission payload.
 */
export type CampaignType = 'BOUNTY' | 'REFERRAL' | 'SOCIAL_TASK' | 'REWARD' | 'AIRDROP';

// ----------------------------------------------------------------------------
// Core domain interfaces
// ----------------------------------------------------------------------------

/**
 * A single piece of evidence recorded in the trust evidence ledger.
 * Once created, the record is immutable (only status can change to INVALIDATED).
 * Idempotency is enforced by UNIQUE(evidence_type, source_id) in DB.
 */
export interface TrustEvidence {
  id: string;
  subjectUserId: string;
  evidenceType: EvidenceType;
  sourceType: EvidenceSourceType;
  /** Idempotency anchor: claim_id | nullifier_hash | tx_hash — unique per evidence_type */
  sourceId: string;
  direction: EvidenceDirection;
  status: EvidenceStatus;
  /** Null for global evidence; set for campaign-specific evidence */
  campaignId?: string | null;
  metadata: Record<string, unknown>;
  createdAt: Date;
  invalidatedAt?: Date | null;
  invalidatedReason?: string | null;
}

/**
 * Materialized derived state from trust_evidence ledger.
 * Re-evaluated after each evidence event.
 * Should NOT be used as sole source of truth — always re-derive from evidence if needed.
 */
export interface UserTrustProfile {
  userId: string;
  trustTier: TrustTier;
  evaluationVersion: number;
  positiveEvidenceCount: number;
  negativeEvidenceCount: number;
  isWorldIdVerified: boolean;
  isGitcoinVerified: boolean;
  lastEvaluatedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Parameters for recording a new trust evidence entry.
 * `sourceId` must be unique within the given `evidenceType` for idempotency.
 */
export interface RecordEvidenceParams {
  subjectUserId: string;
  evidenceType: EvidenceType;
  sourceType: EvidenceSourceType;
  sourceId: string;
  direction: EvidenceDirection;
  campaignId?: string | null;
  metadata?: Record<string, unknown>;
}

/**
 * Persisted World ID nullifier record.
 * Anti-replay protection that survives process/server restart.
 * Uniqueness boundary: (nullifier_hash, scope_type, scope_id).
 */
export interface VerifiedNullifier {
  id: string;
  nullifierHash: string;
  scopeType: 'CAMPAIGN' | 'GLOBAL';
  scopeId: string;
  credentialType: 'orb' | 'phone';
  action?: string | null;
  signal?: string | null;
  verifiedAt: Date;
}

/**
 * Parameters for registering a new nullifier in persistent storage.
 */
export interface RegisterNullifierParams {
  nullifierHash: string;
  scopeType: 'CAMPAIGN' | 'GLOBAL';
  scopeId: string;
  credentialType?: 'orb' | 'phone';
  action?: string;
  signal?: string;
}

// ----------------------------------------------------------------------------
// Trust tier evaluation rules (deterministic, evaluation_version = 1)
// ----------------------------------------------------------------------------

/**
 * Deterministic trust tier evaluation based on evidence counts and verification status.
 * Evaluation version 1 rules:
 *
 * REVIEW:       Any negative evidence present (regardless of positive count)
 * TRUSTED:      ≥5 positive, 0 negative, is_world_id_verified = true
 * ESTABLISHED:  ≥3 positive, 0 negative
 * VERIFIED:     is_world_id_verified = true OR is_gitcoin_verified = true, 0 negative
 * NEW:          Everything else (0 positive evidence, no verifications)
 */
export function evaluateTrustTier(
  positiveCount: number,
  negativeCount: number,
  isWorldIdVerified: boolean,
  isGitcoinVerified: boolean
): TrustTier {
  // Risk signal always wins — do not conclude fraud, but flag for review
  if (negativeCount > 0) {
    return 'REVIEW';
  }

  if (positiveCount >= 5 && isWorldIdVerified) {
    return 'TRUSTED';
  }

  if (positiveCount >= 3) {
    return 'ESTABLISHED';
  }

  if (isWorldIdVerified || isGitcoinVerified) {
    return 'VERIFIED';
  }

  return 'NEW';
}

// ----------------------------------------------------------------------------
// Canonical Trust Tier Comparison & Campaign Policy Rules (Phase 2C)
// Hierarchy: NEW < VERIFIED < ESTABLISHED < TRUSTED
// REVIEW is an quarantined state — never qualifies for any campaign claim gate.
// ----------------------------------------------------------------------------

export const TRUST_TIER_RANK: Readonly<Record<'NEW' | 'VERIFIED' | 'ESTABLISHED' | 'TRUSTED', number>> = Object.freeze({
  NEW: 0,
  VERIFIED: 1,
  ESTABLISHED: 2,
  TRUSTED: 3,
});

export const VALID_CAMPAIGN_TRUST_TIERS = ['NEW', 'VERIFIED', 'ESTABLISHED', 'TRUSTED'] as const;
export type CampaignTrustTier = typeof VALID_CAMPAIGN_TRUST_TIERS[number];

/**
 * Validates whether a given string is a legitimate campaign-configurable trust tier.
 * Note: 'REVIEW' is strictly disallowed as a campaign requirement.
 */
export function isValidCampaignTrustTier(tier: unknown): tier is CampaignTrustTier {
  return typeof tier === 'string' && (VALID_CAMPAIGN_TRUST_TIERS as readonly string[]).includes(tier);
}

/**
 * Evaluates whether a candidate's trust tier satisfies the campaign's required trust tier.
 * Rules:
 * - Candidate in 'REVIEW' status always fails regardless of campaign requirement.
 * - Required tier 'REVIEW' is invalid and always fails closed.
 * - NEW < VERIFIED < ESTABLISHED < TRUSTED.
 * - A candidate tier meets or exceeds the requirement if candidateRank >= requiredRank.
 */
export function isTrustTierSufficient(candidateTier: TrustTier, requiredTier: TrustTier): boolean {
  if (candidateTier === 'REVIEW') {
    return false;
  }
  if (requiredTier === 'REVIEW') {
    return false;
  }
  const candidateRank = TRUST_TIER_RANK[candidateTier as keyof typeof TRUST_TIER_RANK];
  const requiredRank = TRUST_TIER_RANK[requiredTier as keyof typeof TRUST_TIER_RANK];
  if (candidateRank === undefined || requiredRank === undefined) {
    return false;
  }
  return candidateRank >= requiredRank;
}

