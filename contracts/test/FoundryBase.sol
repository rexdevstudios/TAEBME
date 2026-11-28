// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title Vm
 * @notice Minimal Foundry cheatcode interface (zero external submodule dependency).
 */
interface Vm {
    function warp(uint256 newTimestamp) external;
    function chainId(uint256 newChainId) external;
    function prank(address msgSender) external;
    function startPrank(address msgSender) external;
    function stopPrank() external;
    function deal(address account, uint256 newBalance) external;
    function expectRevert(bytes calldata revertData) external;
    function expectRevert() external;
    function sign(uint256 privateKey, bytes32 digest) external pure returns (uint8 v, bytes32 r, bytes32 s);
    function addr(uint256 privateKey) external pure returns (address keyAddr);
    function etch(address target, bytes calldata newRuntimeBytecode) external;
}

/**
 * @title FoundryBase
 * @notice Self-contained lightweight assertion & bound helpers for Foundry tests.
 */
abstract contract FoundryBase {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address[] private _targetContracts;

    function targetContract(address newTargetContract) internal {
        _targetContracts.push(newTargetContract);
    }

    function targetContracts() public view returns (address[] memory) {
        return _targetContracts;
    }

    function bound(uint256 x, uint256 min, uint256 max) internal pure returns (uint256) {
        require(min <= max, "BOUND_MIN_GT_MAX");
        if (min == max) return min;
        uint256 size = max - min + 1;
        return min + (x % size);
    }

    function assertTrue(bool condition, string memory err) internal pure {
        require(condition, err);
    }

    function assertFalse(bool condition, string memory err) internal pure {
        require(!condition, err);
    }

    function assertEq(uint256 a, uint256 b, string memory err) internal pure {
        require(a == b, err);
    }

    function assertEq(address a, address b, string memory err) internal pure {
        require(a == b, err);
    }

    function assertLe(uint256 a, uint256 b, string memory err) internal pure {
        require(a <= b, err);
    }

    function assertGe(uint256 a, uint256 b, string memory err) internal pure {
        require(a >= b, err);
    }
}
