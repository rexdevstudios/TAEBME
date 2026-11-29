// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title MockAerodromeFactory
 * @notice Testnet-only mock for Aerodrome Classic Pool Factory on Base Sepolia (84532).
 * Strictly for Base Sepolia testnet testing.
 * NEVER USE ON MAINNET (8453).
 */
contract MockAerodromeFactory {
    address public router;
    mapping(bytes32 => address) public pools;

    event PoolCreated(address indexed tokenA, address indexed tokenB, bool stable, address pool);
    event RouterBound(address indexed router);

    /**
     * @notice Bind the authorized MockRouter. Can only be set once.
     */
    function setRouter(address _router) external {
        require(router == address(0), "ROUTER_ALREADY_BOUND");
        require(_router != address(0), "INVALID_ROUTER");
        router = _router;
        emit RouterBound(_router);
    }

    function getPoolKey(address tokenA, address tokenB, bool stable) public pure returns (bytes32) {
        require(tokenA != address(0) && tokenB != address(0), "INVALID_TOKEN_ADDRESS");
        require(tokenA != tokenB, "IDENTICAL_ADDRESSES");
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        return keccak256(abi.encodePacked(token0, token1, stable));
    }

    function getPool(address tokenA, address tokenB, bool stable) external view returns (address) {
        if (tokenA == address(0) || tokenB == address(0) || tokenA == tokenB) {
            return address(0);
        }
        return pools[getPoolKey(tokenA, tokenB, stable)];
    }

    /**
     * @notice Register a newly created pool. Restricted to authorized router once bound.
     */
    function setPool(address tokenA, address tokenB, bool stable, address pool) external {
        require(router == address(0) || msg.sender == router, "UNAUTHORIZED_POOL_REGISTRATION");
        require(pool != address(0), "INVALID_POOL_ADDRESS");
        bytes32 key = getPoolKey(tokenA, tokenB, stable);
        require(pools[key] == address(0), "POOL_ALREADY_REGISTERED");
        pools[key] = pool;
        emit PoolCreated(tokenA, tokenB, stable, pool);
    }
}
