// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title MockAerodromePool
 * @notice Testnet-only mock for Aerodrome Classic Pool on Base Sepolia (84532).
 * STRICTLY FOR TESTNET / DETERMINISTIC EVM TESTING ONLY.
 * NEVER USE ON MAINNET (8453).
 */
contract MockAerodromePool {
    uint256 public reserve0;
    uint256 public reserve1;

    function getReserves() external view returns (uint256, uint256, uint256) {
        return (reserve0, reserve1, block.timestamp);
    }

    function setReserves(uint256 _r0, uint256 _r1) external {
        reserve0 = _r0;
        reserve1 = _r1;
    }
}
