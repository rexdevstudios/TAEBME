// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./FoundryBase.sol";
import "../launchpad/BondingCurveMath.sol";

contract BondingCurveMathHarness {
    function calculatePurchaseCost(uint256 currentSupply, uint256 tokensToBuy) external pure returns (uint256) {
        return BondingCurveMath.calculatePurchaseCost(currentSupply, tokensToBuy);
    }

    function calculateTokensOut(uint256 currentSupply, uint256 ethAvailable) external pure returns (uint256, uint256) {
        return BondingCurveMath.calculateTokensOut(currentSupply, ethAvailable);
    }

    function sqrt(uint256 y) external pure returns (uint256) {
        return BondingCurveMath.sqrt(y);
    }
}

contract BondingCurveMathTest is FoundryBase {
    BondingCurveMathHarness internal math;

    function setUp() public {
        math = new BondingCurveMathHarness();
    }

    function test_ExactConstantConservation() public pure {
        assertEq(
            BondingCurveMath.S_GRAD + BondingCurveMath.S_POOL,
            BondingCurveMath.TOTAL_SUPPLY,
            "S_GRAD + S_POOL must equal TOTAL_SUPPLY"
        );
        assertEq(
            BondingCurveMath.POOL_ETH + BondingCurveMath.FEE_ETH,
            BondingCurveMath.G_THRESHOLD,
            "POOL_ETH + FEE_ETH must equal G_THRESHOLD"
        );
        assertEq(
            BondingCurveMath.S_GRAD * BondingCurveMath.S_GRAD,
            BondingCurveMath.S_GRAD_SQUARED,
            "S_GRAD_SQUARED must be exact"
        );
    }

    function test_FullCurvePurchaseEqualsExactlyGThreshold() public view {
        uint256 fullCost = math.calculatePurchaseCost(0, BondingCurveMath.S_GRAD);
        assertEq(fullCost, BondingCurveMath.G_THRESHOLD, "Full curve cost must equal 24 ETH");
    }

    function test_RevertOnZeroBuyOrExceedsSGrad() public {
        vm.expectRevert(bytes("ZERO_BUY_AMOUNT"));
        math.calculatePurchaseCost(0, 0);

        vm.expectRevert(bytes("EXCEEDS_GRADUATION_SUPPLY"));
        math.calculatePurchaseCost(BondingCurveMath.S_GRAD, 1);
    }

    function testFuzz_CalculatePurchaseCost_AntiDustDrainAndSolvency(uint256 s0Raw, uint256 deltaRaw) public view {
        uint256 s0 = bound(s0Raw, 0, BondingCurveMath.S_GRAD - 1);
        uint256 maxDelta = BondingCurveMath.S_GRAD - s0;
        uint256 delta = bound(deltaRaw, 1, maxDelta);

        uint256 cost = math.calculatePurchaseCost(s0, delta);

        // Ceiling division guarantees every positive token purchase costs >= 1 Wei (no 0-wei dust drain)
        assertGe(cost, 1, "Positive token buy must never cost 0 wei");

        // Solvency: split purchase cost(s0, d1) + cost(s0 + d1, d2) >= cost(s0, d1 + d2)
        if (delta >= 2) {
            uint256 d1 = delta / 2;
            uint256 d2 = delta - d1;
            uint256 c1 = math.calculatePurchaseCost(s0, d1);
            uint256 c2 = math.calculatePurchaseCost(s0 + d1, d2);
            assertGe(c1 + c2, cost, "Split buys must never undercut single buy (solvency invariant)");
        }
    }

    function testFuzz_CalculateTokensOut_NeverExceedsEthAvailable(uint256 s0Raw, uint256 ethRaw) public view {
        uint256 s0 = bound(s0Raw, 0, BondingCurveMath.S_GRAD - 1);
        uint256 ethAvailable = bound(ethRaw, 0, 30 ether);

        (uint256 tokensOut, uint256 exactCostWei) = math.calculateTokensOut(s0, ethAvailable);

        assertLe(s0 + tokensOut, BondingCurveMath.S_GRAD, "tokensOut must never exceed S_GRAD");
        if (ethAvailable < BondingCurveMath.G_THRESHOLD) {
            assertLe(exactCostWei, ethAvailable, "exactCostWei must never exceed ethAvailable");
        } else {
            assertLe(exactCostWei, BondingCurveMath.G_THRESHOLD, "exactCostWei must not exceed G_THRESHOLD");
        }
        if (tokensOut > 0) {
            assertEq(
                exactCostWei,
                math.calculatePurchaseCost(s0, tokensOut),
                "exactCostWei must match calculatePurchaseCost"
            );
        }
    }

    function testFuzz_Sqrt_FloorInvariant(uint256 yRaw) public view {
        uint256 y = bound(yRaw, 0, type(uint128).max);
        uint256 r = math.sqrt(y);
        assertLe(r * r, y, "sqrt(y)^2 must be <= y");
        assertTrue((r + 1) * (r + 1) > y, "(sqrt(y)+1)^2 must be > y");
    }
}
