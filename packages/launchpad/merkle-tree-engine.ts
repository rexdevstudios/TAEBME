// ============================================================================
// DETERMINISTIC MERKLE TREE ENGINE (SOLIDITY V1 COMPLIANT)
// ============================================================================
//
// Invariants & Standards:
// 1. Leaf Encoding: keccak256(abi.encodePacked(address, uint256))
//    Mathematically identical to BondingCurveLaunchpad.sol line 497:
//    bytes32 leaf = keccak256(abi.encodePacked(_msgSender(), tokenAmount));
// 2. Commutative Sibling Pairing: keccak256(abi.encodePacked(min(a, b), max(a, b)))
//    Guarantees proof verification succeeds with OpenZeppelin MerkleProof.verify.
// 3. Canonical Leaf Ordering: Leaves sorted lexicographically by hex string.
// 4. Odd Layer Promotion: Unpaired trailing node is promoted to next layer unchanged.
// 5. Zero Floating-Point: Token amounts strictly processed as bigint / uint256.
// 6. Equivalence: 100% equivalent to reference BountyEscrowService.generateBountyMerkleTree.
// ============================================================================

import { ethers } from 'ethers';

export interface BountyClaimItem {
  walletAddress: string;
  tokenAmount: bigint;
  claimId?: string;
  isClaimed?: boolean;
}

export interface MerkleTreeResult {
  root: string;
  depth: number;
  layers: string[][];
  leaves: string[];
  getProof: (walletAddress: string, tokenAmount: bigint) => string[];
}

export const EMPTY_MERKLE_ROOT = '0x0000000000000000000000000000000000000000000000000000000000000000';
export const UINT256_MAX = (1n << 256n) - 1n;

/**
 * Deterministic, locale-independent comparison for 32-byte hexadecimal strings.
 * Uses strict ASCII code-point ordering (strictly isomorphic to EVM uint256(a) < uint256(b)).
 */
export function compareHexBytes32(a: string, b: string): number {
  const normA = a.toLowerCase();
  const normB = b.toLowerCase();
  if (normA < normB) return -1;
  if (normA > normB) return 1;
  return 0;
}

export class MerkleTreeEngine {
  static compareHexBytes32 = compareHexBytes32;

  /**
   * Hashes a claim recipient leaf according to Solidity V1:
   * keccak256(abi.encodePacked(address, uint256))
   */
  static hashClaim(walletAddress: string, tokenAmount: bigint): string {
    if (!walletAddress || typeof walletAddress !== 'string') {
      throw new Error(`INVALID_WALLET_ADDRESS: ${walletAddress}`);
    }
    const cleanAddress = walletAddress.trim().startsWith('0X')
      ? '0x' + walletAddress.trim().slice(2)
      : walletAddress.trim();
    if (!ethers.isAddress(cleanAddress)) {
      throw new Error(`INVALID_WALLET_ADDRESS: ${walletAddress}`);
    }
    if (typeof tokenAmount !== 'bigint') {
      throw new Error(`INVALID_TOKEN_AMOUNT_TYPE: Token amount must be bigint, received ${typeof tokenAmount}`);
    }
    if (tokenAmount <= 0n) {
      throw new Error(`INVALID_TOKEN_AMOUNT: Token amount must be strictly greater than 0, received ${tokenAmount}`);
    }
    if (tokenAmount > UINT256_MAX) {
      throw new Error(`UINT256_OVERFLOW: Token amount exceeds uint256 maximum bound`);
    }

    const normalizedAddress = ethers.getAddress(cleanAddress);
    return ethers.solidityPackedKeccak256(
      ['address', 'uint256'],
      [normalizedAddress, tokenAmount]
    );
  }

  /**
   * Commutative parent node hash:
   * keccak256(abi.encodePacked(min(left, right), max(left, right)))
   */
  static computeParent(left: string, right: string): string {
    if (!left || !right) {
      throw new Error('INVALID_PAIR_NODES: Left and right nodes must be defined 32-byte hex strings');
    }
    const sorted = [left, right].sort(compareHexBytes32);
    return ethers.solidityPackedKeccak256(['bytes32', 'bytes32'], [sorted[0], sorted[1]]);
  }

  /**
   * Generates a deterministic Merkle tree identical to Solidity V1 and bounty-escrow.ts.
   */
  static generateTree(claims: BountyClaimItem[]): MerkleTreeResult {
    if (!claims || claims.length === 0) {
      return {
        root: EMPTY_MERKLE_ROOT,
        depth: 0,
        layers: [[]],
        leaves: [],
        getProof: () => [],
      };
    }

    // 1. Hash leaves and sort lexicographically (locale-independent)
    const leaves = claims.map((c) => this.hashClaim(c.walletAddress, c.tokenAmount));
    leaves.sort(compareHexBytes32);

    // 2. Build layers iteratively
    const layers: string[][] = [leaves];
    while (layers[layers.length - 1].length > 1) {
      const currentLayer = layers[layers.length - 1];
      const nextLayer: string[] = [];
      for (let i = 0; i < currentLayer.length; i += 2) {
        if (i + 1 < currentLayer.length) {
          nextLayer.push(this.computeParent(currentLayer[i], currentLayer[i + 1]));
        } else {
          // Unpaired odd node is promoted unchanged to next layer
          nextLayer.push(currentLayer[i]);
        }
      }
      layers.push(nextLayer);
    }

    const root = layers[layers.length - 1][0];
    const depth = layers.length - 1;

    // 3. Proof generator closure
    const getProof = (walletAddress: string, tokenAmount: bigint): string[] => {
      let leaf: string;
      try {
        leaf = this.hashClaim(walletAddress, tokenAmount);
      } catch {
        return [];
      }

      let index = layers[0].indexOf(leaf);
      if (index === -1) return [];

      const proof: string[] = [];
      for (let i = 0; i < layers.length - 1; i++) {
        const currentLayer = layers[i];
        const isRightNode = index % 2 === 1;
        const pairIndex = isRightNode ? index - 1 : index + 1;

        if (pairIndex < currentLayer.length) {
          proof.push(currentLayer[pairIndex]);
        }
        index = Math.floor(index / 2);
      }
      return proof;
    };

    return { root, depth, layers, leaves, getProof };
  }

  /**
   * Verifies a Merkle proof in-memory using commutative sibling hashing.
   * Exactly replicates OpenZeppelin MerkleProof.verify.
   */
  static verifyProof(root: string, leaf: string, proof: string[]): boolean {
    if (!root || !leaf || !proof || !Array.isArray(proof)) return false;
    if (root === EMPTY_MERKLE_ROOT) return false;

    let computedHash = leaf.toLowerCase();
    for (const sibling of proof) {
      if (!sibling || typeof sibling !== 'string') return false;
      computedHash = this.computeParent(computedHash, sibling.toLowerCase());
    }
    return computedHash.toLowerCase() === root.toLowerCase();
  }
}
