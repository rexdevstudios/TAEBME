// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./MockAerodromeFactory.sol";
import "./MockAerodromePool.sol";

interface IERC20Minimal {
    function transferFrom(address sender, address recipient, uint256 amount) external returns (bool);
    function transfer(address recipient, uint256 amount) external returns (bool);
}

/**
 * @title MockAerodromeRouter
 * @notice Testnet-only mock for Aerodrome Classic Router on Base Sepolia (84532).
 * Compatible with BondingCurveLaunchpadCore.migrate().
 * STRICTLY FOR TESTNET / DETERMINISTIC EVM TESTING ONLY.
 * NEVER USE ON MAINNET (8453).
 */
contract MockAerodromeRouter {
    address public immutable factory;
    address public immutable weth;

    event LiquidityAdded(
        address indexed token,
        bool stable,
        uint256 amountToken,
        uint256 amountETH,
        address indexed to
    );

    constructor(address _factory, address _weth) {
        require(_factory != address(0), "INVALID_FACTORY");
        require(_weth != address(0), "INVALID_WETH");
        factory = _factory;
        weth = _weth;

        // Automatically bind this router to MockFactory if not already bound
        try MockAerodromeFactory(_factory).setRouter(address(this)) {} catch {}
    }

    function addLiquidityETH(
        address token,
        bool stable,
        uint256 amountTokenDesired,
        uint256 amountTokenMin,
        uint256 amountETHMin,
        address to,
        uint256 deadline
    ) external payable returns (
        uint256 amountToken,
        uint256 amountETH,
        uint256 liquidity
    ) {
        require(token != address(0), "INVALID_TOKEN_ADDRESS");
        require(to != address(0), "INVALID_RECIPIENT_ADDRESS");
        require(!stable, "ONLY_VOLATILE_POOLS_SUPPORTED");
        require(msg.value > 0, "ZERO_ETH_SENT");
        require(amountTokenDesired > 0, "ZERO_TOKEN_SENT");
        require(msg.value >= amountETHMin, "INSUFFICIENT_ETH_AMOUNT");
        require(amountTokenDesired >= amountTokenMin, "INSUFFICIENT_TOKEN_AMOUNT");
        require(block.timestamp <= deadline, "EXPIRED_DEADLINE");

        // Pull tokens from Core launchpad
        bool success = IERC20Minimal(token).transferFrom(msg.sender, address(this), amountTokenDesired);
        require(success, "TOKEN_TRANSFER_FAILED");

        // Ensure pool exists in MockFactory
        address pool = MockAerodromeFactory(factory).getPool(token, weth, stable);
        if (pool == address(0)) {
            MockAerodromePool newPool = new MockAerodromePool();
            pool = address(newPool);
            MockAerodromeFactory(factory).setPool(token, weth, stable, pool);
        }

        amountToken = amountTokenDesired;
        amountETH = msg.value;
        liquidity = 1000 ether; // Non-zero LP tokens minted

        emit LiquidityAdded(token, stable, amountToken, amountETH, to);
    }
}
