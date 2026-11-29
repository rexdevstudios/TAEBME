// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./LaunchpadStorage.sol";

/**
 * @title IPolicyHook
 * @notice Formal interface for policy validation hooks in RTrader SocialFi Launchpad.
 */
interface IPolicyHook {
    function validatePurchase(
        address buyer,
        uint256 tokenAmount,
        uint256 currentSupply,
        uint256 launchTimestamp,
        uint256 userPriorTokens
    ) external view;

    function cooldownDuration() external pure returns (uint256);
    function maxTokensPerTx() external pure returns (uint256);
    function maxTokensPerWallet() external pure returns (uint256);
    function sGrad() external pure returns (uint256);
}

/**
 * @title PolicyHook
 * @notice Ratified policy validation hook for RTrader SocialFi Launchpad.
 * Implements ratified governance decisions DEC-05 and DEC-06:
 * 
 * 1. DEC-05 Genesis Cooldown:
 *    - Strict 60-second restriction from authoritative launchTimestamp.
 *    - Reject all purchases during first 60 seconds (block.timestamp < launchTimestamp + 60).
 *    - Restriction expires at exactly launchTimestamp + 60.
 * 
 * 2. DEC-06 Dual Purchase Cap:
 *    - maxTokensPerTx = 100 BPS of S_grad = 6,688,963 tokens (6,688,963,210,702,341,137,123,745 base units).
 *    - maxTokensPerWallet = 500 BPS of S_grad = 33,444,816 tokens (33,444,816,053,511,705,685,618,729 base units).
 *    - Evaluated in exact base units without floating point or rounding drift.
 * 
 * 3. Terminal Transaction Exceptions:
 *    - A transaction is terminal if currentSupply + tokenAmount == S_GRAD.
 *    - MAX_PER_TX exemption: ALLOWED only for terminal transaction to guarantee curve completion.
 *    - Per-wallet cap: STRICTLY ENFORCED across all transactions without exemption.
 *    - Gate 2 (currentSupply + tokenAmount <= S_GRAD) is strictly enforced.
 */
contract PolicyHook is IPolicyHook {
    // Ratified Authoritative Policy Constants
    uint256 public constant COOLDOWN_DURATION = 60; // 60 seconds (DEC-05)
    uint256 public constant MAX_TOKENS_PER_TX = 6688963210702341137123745; // 100 BPS of S_GRAD (DEC-06)
    uint256 public constant MAX_TOKENS_PER_WALLET = 33444816053511705685618729; // 500 BPS of S_GRAD (DEC-06)
    uint256 public constant S_GRAD = 668896321070234113712374581; // Authoritative bonding curve supply

    /**
     * @notice Validates a proposed token purchase against ratified governance policies.
     * Reverts if any policy invariant is violated.
     * @param buyer Address of the token purchaser
     * @param tokenAmount Base units of tokens to purchase
     * @param currentSupply Current cumulative token supply sold
     * @param launchTimestamp Authoritative launch timestamp of the launchpad
     * @param userPriorTokens Cumulative token base units previously acquired by buyer
     */
    function validatePurchase(
        address buyer,
        uint256 tokenAmount,
        uint256 currentSupply,
        uint256 launchTimestamp,
        uint256 userPriorTokens
    ) external view override {
        require(buyer != address(0), "INVALID_BUYER");
        require(tokenAmount > 0, "ZERO_BUY_AMOUNT");

        // A. DEC-05 Genesis Cooldown: reject purchases during the first 60 seconds
        require(block.timestamp >= launchTimestamp + COOLDOWN_DURATION, "GENESIS_COOLDOWN_ACTIVE");

        // Gate 2: Supply upper bound invariant enforcement
        require(currentSupply + tokenAmount <= S_GRAD, "EXCEEDS_GRADUATION_SUPPLY");

        bool isTerminal = (currentSupply + tokenAmount == S_GRAD);

        // B. DEC-06 Per-Transaction Cap: enforced for all normal buys, bypassed ONLY for terminal buy
        if (!isTerminal) {
            require(tokenAmount <= MAX_TOKENS_PER_TX, "EXCEEDS_MAX_TOKENS_PER_TX");
        }

        // C. DEC-06 Per-Wallet Cap: strictly enforced on ALL transactions (including terminal buy)
        require(userPriorTokens + tokenAmount <= MAX_TOKENS_PER_WALLET, "EXCEEDS_MAX_TOKENS_PER_WALLET");
    }

    // Getters satisfying IPolicyHook
    function cooldownDuration() external pure override returns (uint256) {
        return COOLDOWN_DURATION;
    }

    function maxTokensPerTx() external pure override returns (uint256) {
        return MAX_TOKENS_PER_TX;
    }

    function maxTokensPerWallet() external pure override returns (uint256) {
        return MAX_TOKENS_PER_WALLET;
    }

    function sGrad() external pure override returns (uint256) {
        return S_GRAD;
    }

    // Informational off-chain query helpers
    function isCooldownActive(uint256 launchTimestamp) public view returns (bool) {
        return block.timestamp < launchTimestamp + COOLDOWN_DURATION;
    }

    function getRemainingCooldown(uint256 launchTimestamp) external view returns (uint256) {
        if (block.timestamp >= launchTimestamp + COOLDOWN_DURATION) {
            return 0;
        }
        return (launchTimestamp + COOLDOWN_DURATION) - block.timestamp;
    }

    function isTerminalBuy(uint256 currentSupply, uint256 tokenAmount) external pure returns (bool) {
        return (currentSupply + tokenAmount == S_GRAD);
    }
}
