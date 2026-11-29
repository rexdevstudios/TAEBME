// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title BondingCurveMath
 * @notice Pure mathematical library for RTrader Path 3 Dynamic Ratio Bonding Curve.
 * Implements discrete quadratic continuous integration with ceiling division cost accounting.
 * 
 * Invariants:
 * - P0 = 0 Wei
 * - G = 24 ETH
 * - T = 1,000,000,000 tokens (10^27 base units)
 * - S_grad = 668,896,321,070,234,113,712,374,581 base units
 * - S_pool = 331,103,678,929,765,886,287,625,419 base units
 * - S_grad + S_pool == T (Exact integer conservation)
 * - MIN_BUY = 0.001 ETH
 * - Fee = 100 BPS (1.0% = 0.24 ETH fee, 23.76 ETH to DEX pool)
 */
library BondingCurveMath {
    uint256 public constant TOTAL_SUPPLY = 1_000_000_000 * 10**18; // 10^27 base units
    uint256 public constant S_GRAD = 668896321070234113712374581;
    uint256 public constant S_POOL = 331103678929765886287625419;
    uint256 public constant G_THRESHOLD = 24 ether; // 24 * 10^18 Wei
    uint256 public constant MIN_BUY_WEI = 0.001 ether; // 10^15 Wei
    uint256 public constant PROTOCOL_FEE_BPS = 100; // 1.0%
    uint256 public constant POOL_ETH = 23.76 ether; // 23.76 * 10^18 Wei
    uint256 public constant FEE_ETH = 0.24 ether; // 0.24 * 10^18 Wei

    // Exact S_GRAD^2 = (668896321070234113712374581)^2
    uint256 public constant S_GRAD_SQUARED = 447422288341293721546738849538595765148040849654925561;

    /**
     * @notice Calculate purchase cost in Wei using Path 3 continuous integral with ceiling division.
     * Cost(S0 -> S0 + deltaS) = ceil( (G * deltaS * (2*S0 + deltaS)) / S_GRAD^2 )
     * @param currentSupply Cumulative token base units sold so far (S0 <= S_GRAD)
     * @param tokensToBuy Token base units to purchase (deltaS > 0)
     * @return costWei Exact Wei required for purchase
     */
    function calculatePurchaseCost(
        uint256 currentSupply,
        uint256 tokensToBuy
    ) internal pure returns (uint256 costWei) {
        require(tokensToBuy > 0, "ZERO_BUY_AMOUNT");
        require(currentSupply + tokensToBuy <= S_GRAD, "EXCEEDS_GRADUATION_SUPPLY");

        // supplyFactor = deltaS * (2*S0 + deltaS)
        // Max value: S_GRAD * (2*S_GRAD) = 2 * S_GRAD^2 ≈ 8.948e53 (180 bits, fits uint256)
        uint256 supplyFactor = tokensToBuy * (2 * currentSupply + tokensToBuy);

        // numerator = G_THRESHOLD * supplyFactor
        // Max value: 24e18 * 4.4742e53 ≈ 1.0738e73 (243 bits, fits uint256 with 13 bits headroom)
        uint256 numerator = G_THRESHOLD * supplyFactor;

        // Ceiling division preserves protocol solvency: ceil(numerator / S_GRAD_SQUARED)
        costWei = (numerator + (S_GRAD_SQUARED - 1)) / S_GRAD_SQUARED;
    }

    /**
     * @notice Calculate token amount obtained from available ETH (reverse solver).
     * Solves deltaS = sqrt(S0^2 + (ethAvailable * S_GRAD^2) / G) - S0
     * @param currentSupply Cumulative token base units sold so far (S0 < S_GRAD)
     * @param ethAvailable ETH available for purchase
     * @return tokensOut Token base units received
     * @return exactCostWei Exact cost in Wei for tokensOut (<= ethAvailable)
     */
    function calculateTokensOut(
        uint256 currentSupply,
        uint256 ethAvailable
    ) internal pure returns (uint256 tokensOut, uint256 exactCostWei) {
        if (ethAvailable == 0 || currentSupply >= S_GRAD) {
            return (0, 0);
        }

        uint256 remainingTokens = S_GRAD - currentSupply;

        // If ethAvailable >= G_THRESHOLD, cap to entire remaining curve
        if (ethAvailable >= G_THRESHOLD) {
            tokensOut = remainingTokens;
            exactCostWei = calculatePurchaseCost(currentSupply, tokensOut);
            return (tokensOut, exactCostWei);
        }

        // Intermediate: (ethAvailable * S_GRAD_SQUARED) / G_THRESHOLD
        // ethAvailable < 24e18, so ethAvailable * S_GRAD_SQUARED < 243 bits (safe from overflow)
        uint256 deltaSupplySquared = (ethAvailable * S_GRAD_SQUARED) / G_THRESHOLD;
        uint256 targetSupplySquared = (currentSupply * currentSupply) + deltaSupplySquared;
        uint256 targetSupply = sqrt(targetSupplySquared);

        if (targetSupply <= currentSupply) {
            return (0, 0);
        }

        tokensOut = targetSupply - currentSupply;
        if (tokensOut > remainingTokens) {
            tokensOut = remainingTokens;
        }

        exactCostWei = calculatePurchaseCost(currentSupply, tokensOut);

        // Floor correction: if ceiling rounding pushed cost 1 Wei above ethAvailable, decrement 1 token
        if (exactCostWei > ethAvailable && tokensOut > 0) {
            tokensOut -= 1;
            if (tokensOut > 0) {
                exactCostWei = calculatePurchaseCost(currentSupply, tokensOut);
            } else {
                exactCostWei = 0;
            }
        }
    }

    /**
     * @notice Standard Babylonian integer square root algorithm: floor(sqrt(y))
     * @param y Input integer
     * @return z Floor of square root
     */
    function sqrt(uint256 y) internal pure returns (uint256 z) {
        if (y > 3) {
            z = y;
            uint256 x = y / 2 + 1;
            while (x < z) {
                z = x;
                x = (y / x + x) / 2;
            }
        } else if (y != 0) {
            z = 1;
        }
    }
}
