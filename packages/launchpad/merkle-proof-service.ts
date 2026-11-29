/**
 * packages/launchpad/merkle-proof-service.ts
 *
 * B3.2 — MerkleProofService
 * B3.2.2 — Critical Claim-Path Root Verification Closure
 * B3.2.3 — Fail-Closed Provider & Snapshot Identity Hardening
 *
 * Thin wrapper around BountyMerkleSnapshotService.getActiveClaimProof().
 * Provides a clean interface for fetching pre-computed Merkle proofs from the
 * currently PUBLISHED active snapshot in PostgreSQL.
 *
 * B3.2.3 hardening (supercedes B3.2.2):
 *
 *   1. MANDATORY verification: provider is REQUIRED for all claimable proofs.
 *      A missing provider is itself a fail-closed error (PROVIDER_REQUIRED).
 *      Tests inject explicit mock providers via dependency injection.
 *
 *   2. Single snapshot resolution: the snapshot record is loaded ONCE at the
 *      start of getClaimProof() via getActivePublishedSnapshot / getSnapshot.
 *      All subsequent operations (proof lookup, on-chain verification) operate
 *      on the SAME in-memory record.  No second independent DB round-trip that
 *      could resolve a different (superseded) snapshot between steps.
 *
 *   3. Proof-snapshot identity check: after getActiveClaimProof() returns, the
 *      proof's merkleRoot is compared against the snapshot record loaded in step 2.
 *      A mismatch (snapshot superseded between lookup and proof) is a hard error.
 *
 *   4. verifyOnChainMerkleRootConsistency() is called with the snapshot ID from
 *      step 2 — the same ID used for the proof lookup — eliminating the race.
 *
 *   5. Provider construction failure (empty string URL, RPC error) must surface
 *      as PROVIDER_REQUIRED, not silently downgrade to unverified mode.
 *
 * Control-plane compliance (System Rule 1):
 * - This service is stateless and purely database-read (plus mandatory view call).
 * - No key signing, broadcasting, or long-running work occurs here.
 */

import { ethers } from 'ethers';
import {
  BountyMerkleSnapshotService,
  BountyMerkleSnapshotRecord,
  GetActiveClaimProofParams,
  SnapshotProofResult,
} from './bounty-merkle-snapshot-service';

// ============================================================================
// TYPES
// ============================================================================

/**
 * Minimal provider interface required for on-chain root verification.
 * Matches the parameter type of BountyMerkleSnapshotService.verifyOnChainMerkleRootConsistency().
 * The concrete provider MUST come from a trusted, server-side RPC source.
 * See B3.1.4.3 / AGENTS.md Non-Custodial Guarantee.
 */
export interface OnChainVerificationProvider {
  call(tx: { to: string; data: string }): Promise<string>;
  getNetwork(): Promise<{ chainId: bigint }>;
}

/**
 * Full claim proof record returned to callers (e.g. the GET /claim route).
 * Extends SnapshotProofResult with API-layer fields.
 */
export interface MerkleProofRecord {
  /** UUID of the PUBLISHED bounty_merkle_snapshots row */
  snapshotId: string;
  /** ERC-20 token contract address (checksummed) */
  tokenAddress: string;
  /** Recipient wallet address (checksummed) */
  walletAddress: string;
  /** uint256 string — token amount in raw wei units */
  tokenAmount: string;
  /** Network identifier (e.g. 'base-mainnet', 'base-sepolia') */
  chain: string;
  /** 32-byte hex Merkle root matching on-chain state */
  merkleRoot: string;
  /** Array of 32-byte hex sibling hashes for OZ MerkleProof.verify */
  merkleProof: string[];
  /** Leaf position (0-indexed) in the sorted leaf array */
  leafIndex: number;
  /** keccak256(abi.encodePacked(walletAddress, tokenAmount)) */
  leafHash: string;
  /** true when the wallet appears in the PUBLISHED snapshot */
  isEligible: boolean;
  /**
   * true when the snapshot status is PUBLISHED and the proof is usable on-chain.
   * false when no PUBLISHED snapshot exists or wallet is not in snapshot.
   */
  canClaimOnChain: boolean;
  /** true when the backing snapshot has status = 'PUBLISHED' */
  isSnapshotPublished: boolean;
  /** tx hash of the setBountyMerkleRoot call (if available) */
  publishedTxHash?: string;
  /** ISO-8601 timestamp of on-chain publication (if available) */
  publishedAt?: string;
}

/**
 * Returned when no PUBLISHED snapshot exists for the given token / wallet.
 * Provides an ineligible but structurally consistent response so callers
 * do not need to handle `null` specially in most cases.
 */
export interface MerkleProofNotEligibleRecord {
  snapshotId: null;
  tokenAddress: string;
  walletAddress: string;
  tokenAmount: '0';
  chain: string;
  merkleRoot: string; // 0x000...0
  merkleProof: [];
  leafIndex: -1;
  leafHash: null;
  isEligible: false;
  canClaimOnChain: false;
  isSnapshotPublished: false;
  publishedTxHash: undefined;
  publishedAt: undefined;
}

export type MerkleProofResponse = MerkleProofRecord | MerkleProofNotEligibleRecord;

// ============================================================================
// SERVICE
// ============================================================================

export class MerkleProofService {
  constructor(private readonly snapshotService: BountyMerkleSnapshotService) {}

  /**
   * Retrieves the pre-computed Merkle proof for a wallet from the PUBLISHED snapshot.
   *
   * B3.2.3 — Fail-Closed Provider & Snapshot Identity Hardening:
   *
   *   • `provider` is REQUIRED for all claimable proof requests.
   *     Callers that cannot supply a trusted provider MUST NOT call this method
   *     for a claimable path.  Omitting `provider` throws PROVIDER_REQUIRED.
   *     (Exception: ineligible paths — no PUBLISHED snapshot — never call verification.)
   *
   *   • Snapshot is resolved ONCE and re-used for both proof lookup and verification.
   *     No second independent DB resolution that could observe a different snapshot.
   *
   *   • Proof-snapshot identity is validated: proof.merkleRoot must match the
   *     snapshot record loaded in step 1.  Any divergence is PROOF_SNAPSHOT_MISMATCH.
   *
   *   • verifyOnChainMerkleRootConsistency() is called with the snapshot ID from
   *     step 1, ensuring verification targets the exact snapshot the proof was built from.
   *
   * @param tokenAddress    - ERC-20 token address (any case; normalised internally)
   * @param walletAddress   - Recipient wallet address (any case; normalised internally)
   * @param chainId         - Optional chain filter (BigInt)
   * @param contractAddress - Optional launchpad contract address filter
   * @param snapshotId      - Optional explicit snapshot UUID (bypasses active-snapshot lookup)
   * @param provider        - REQUIRED trusted server-side provider for on-chain root verification.
   *                          MUST come from a trusted RPC source (see OnChainVerificationProvider).
   *                          Tests inject mock providers via dependency injection.
   *
   * @returns MerkleProofRecord when wallet is in PUBLISHED snapshot AND on-chain root matches.
   * @returns MerkleProofNotEligibleRecord when no snapshot / wallet not in snapshot.
   * @throws  PROVIDER_REQUIRED when provider is missing and a claimable snapshot exists.
   * @throws  PROOF_SNAPSHOT_MISMATCH when proof root diverges from loaded snapshot root.
   * @throws  ON_CHAIN_ROOT_MISMATCH | ON_CHAIN_CHAIN_MISMATCH | ON_CHAIN_VERIFY_FAIL on
   *          on-chain verification failures — all propagate, all fail-closed.
   */
  async getClaimProof(
    tokenAddress: string,
    walletAddress: string,
    chainId?: bigint,
    contractAddress?: string,
    snapshotId?: string,
    provider?: OnChainVerificationProvider
  ): Promise<MerkleProofResponse> {
    if (!ethers.isAddress(tokenAddress)) {
      throw new Error(`INVALID_TOKEN_ADDRESS: "${tokenAddress}" is not a valid Ethereum address`);
    }
    if (!ethers.isAddress(walletAddress)) {
      throw new Error(`INVALID_WALLET_ADDRESS: "${walletAddress}" is not a valid Ethereum address`);
    }

    const normalizedToken = ethers.getAddress(tokenAddress);
    const normalizedWallet = ethers.getAddress(walletAddress);
    const normalizedContract = contractAddress ? ethers.getAddress(contractAddress) : undefined;

    // ── Step 1: Resolve the snapshot record ONCE ──────────────────────────────
    // All subsequent steps (proof lookup + on-chain verification) operate on
    // exactly this record.  No second independent DB call that could resolve a
    // different snapshot due to concurrent supersession.
    let snapshotRecord: BountyMerkleSnapshotRecord | null = null;
    let resolvedSnapshotId: string;
    try {
      if (snapshotId) {
        snapshotRecord = await (this.snapshotService as any).db.getSnapshot(snapshotId);
        if (!snapshotRecord) {
          return this._buildNotEligible(normalizedToken, normalizedWallet);
        }
        resolvedSnapshotId = snapshotRecord.id;
      } else {
        snapshotRecord = await (this.snapshotService as any).db.getActivePublishedSnapshot?.(
          normalizedToken,
          chainId,
          normalizedContract
        ) ?? null;
        if (!snapshotRecord) {
          // No PUBLISHED snapshot — wallet is ineligible; skip verification
          return this._buildNotEligible(normalizedToken, normalizedWallet);
        }
        resolvedSnapshotId = snapshotRecord.id;
      }
    } catch (dbErr: unknown) {
      // DB errors on snapshot resolution propagate — fail-closed
      throw dbErr;
    }

    const resolvedNetworkId: string = snapshotRecord.network_id ?? '';

    // ── Step 2: Enforce provider is present before proof lookup ──────────────
    // B3.2.3: provider is MANDATORY for any claimable proof.  Fail-closed.
    // We check here — AFTER confirming a snapshot exists — so that ineligible
    // wallets (no snapshot) always get a cheap not-eligible response without
    // requiring a provider, preserving backward-compatible UI behavior for
    // wallets that have never participated.
    if (!provider) {
      throw new Error(
        `PROVIDER_REQUIRED: A trusted on-chain provider is mandatory for snapshot ${resolvedSnapshotId}. ` +
        `Omitting the provider bypasses on-chain Merkle root verification, which is not permitted ` +
        `for claimable proofs (B3.2.3). Tests must inject a mock provider via dependency injection.`
      );
    }

    // ── Step 3: Fetch the proof using the resolved snapshot ID ───────────────
    const params: GetActiveClaimProofParams = {
      tokenAddress: normalizedToken,
      walletAddress: normalizedWallet,
      chainId,
      contractAddress: normalizedContract,
      snapshotId: resolvedSnapshotId, // Always pass the resolved ID — no ambiguity
    };

    let proof: SnapshotProofResult;
    try {
      proof = await this.snapshotService.getActiveClaimProof(params);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      // Canonical not-eligible errors from proof lookup
      if (
        message.startsWith('NO_ACTIVE_PUBLISHED_SNAPSHOT') ||
        message.startsWith('PROOF_NOT_FOUND') ||
        message.startsWith('RECIPIENT_NOT_FOUND') ||
        message.startsWith('RECIPIENT_NOT_IN_SNAPSHOT') ||
        message.startsWith('SNAPSHOT_NOT_PUBLISHED') ||
        message.startsWith('SNAPSHOT_SUPERSEDED') ||
        message.startsWith('SNAPSHOT_NOT_FOUND')
      ) {
        return this._buildNotEligible(normalizedToken, normalizedWallet);
      }
      throw err;
    }

    // ── Step 4: Proof-snapshot identity check ────────────────────────────────
    // Guard against the case where the snapshot was superseded between step 1
    // (record load) and step 3 (proof fetch) resulting in a proof that belongs
    // to a different merkle root than the one we intend to verify on-chain.
    const snapshotRootNorm = (snapshotRecord.merkle_root ?? '').toLowerCase();
    const proofRootNorm = (proof.merkleRoot ?? '').toLowerCase();
    if (!snapshotRootNorm || !proofRootNorm || snapshotRootNorm !== proofRootNorm) {
      throw new Error(
        `PROOF_SNAPSHOT_MISMATCH: Proof merkleRoot ${proofRootNorm} does not match ` +
        `snapshot ${resolvedSnapshotId} root ${snapshotRootNorm}. ` +
        `The snapshot may have been superseded between proof lookup and verification. ` +
        `Refusing to return a proof whose root is inconsistent with the verified snapshot.`
      );
    }

    // ── Step 5: On-chain root consistency gate ────────────────────────────────
    // Calls verifyOnChainMerkleRootConsistency() with the SAME snapshot ID used
    // for proof lookup (step 3).  This guarantees the on-chain root compared is
    // exactly the root that produced the proof.
    // Any failure propagates — fail-closed.
    await this.snapshotService.verifyOnChainMerkleRootConsistency(resolvedSnapshotId, provider);

    // ── Step 6: Return proof enriched with snapshot metadata ─────────────────
    // All fields come from the already-loaded snapshot record (step 1).
    // No second DB call.
    return {
      snapshotId: resolvedSnapshotId,
      tokenAddress: proof.tokenAddress,
      walletAddress: proof.claimantWallet,
      tokenAmount: proof.tokenAmount.toString(),
      chain: resolvedNetworkId,
      merkleRoot: proof.merkleRoot,
      merkleProof: proof.merkleProof,
      leafIndex: proof.leafIndex,
      leafHash: proof.leafHash,
      isEligible: true,
      canClaimOnChain: proof.canClaimOnChain,
      isSnapshotPublished: proof.isSnapshotPublished,
      publishedTxHash: (snapshotRecord as any).publication_tx_hash ?? undefined,
      publishedAt: (snapshotRecord as any).published_at
        ? new Date((snapshotRecord as any).published_at).toISOString()
        : undefined,
    };
  }

  /**
   * Convenience overload accepting GetActiveClaimProofParams directly.
   * Note: provider is intentionally NOT plumbed through this convenience method.
   * Callers that need on-chain verification (all production paths) must use
   * getClaimProof() directly with an explicit provider.
   */
  async getClaimProofByParams(params: GetActiveClaimProofParams): Promise<MerkleProofResponse> {
    // No provider — this overload may only be used for ineligibility checks
    // (e.g. pre-screening before constructing a provider).  Any claimable
    // snapshot will cause getClaimProof() to throw PROVIDER_REQUIRED,
    // which is correct behavior — the caller must supply a provider.
    return this.getClaimProof(
      params.tokenAddress,
      params.walletAddress,
      params.chainId,
      params.contractAddress,
      params.snapshotId
      // provider deliberately omitted
    );
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  private _buildNotEligible(tokenAddress: string, walletAddress: string): MerkleProofNotEligibleRecord {
    return {
      snapshotId: null,
      tokenAddress,
      walletAddress,
      tokenAmount: '0',
      chain: '',
      merkleRoot: '0x0000000000000000000000000000000000000000000000000000000000000000',
      merkleProof: [],
      leafIndex: -1,
      leafHash: null,
      isEligible: false,
      canClaimOnChain: false,
      isSnapshotPublished: false,
      publishedTxHash: undefined,
      publishedAt: undefined,
    };
  }
}
