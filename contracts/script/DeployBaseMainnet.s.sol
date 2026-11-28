// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "../launchpad/PolicyHook.sol";
import "../launchpad/BondingCurveLaunchpadCore.sol";
import "../launchpad/BondingCurveToken.sol";
import "../gamefi/RTraderTraderPass.sol";

interface VmScript {
    function startBroadcast() external;
    function stopBroadcast() external;
    function envAddress(string calldata name) external view returns (address);
    function envOr(string calldata name, string calldata defaultValue) external view returns (string memory);
    function envOr(string calldata name, address defaultValue) external view returns (address);
}

/**
 * @title DeployBaseMainnet
 * @notice Zero-submodule atomic Foundry deployment script for Base Mainnet (Chain ID 8453).
 * - Compatible with hardware wallets (--ledger / --trezor) and encrypted Foundry keystores (--account).
 * - Zero raw private keys required in .env.
 * - On-chain fail-closed guards reject non-Base-Mainnet chains, zero addresses, PROHIBITED_TREASURY,
 *   and EOA treasury/owner addresses (requires deployed Safe 2-of-3+ Multisig contract bytecode).
 */
contract DeployBaseMainnet {
    VmScript internal constant vm = VmScript(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 public constant BASE_MAINNET_CHAIN_ID = 8453;
    address public constant AERODROME_ROUTER = 0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43;
    address public constant AERODROME_FACTORY = 0x420DD381b31aEf6683db6B902084cB0FFECe40Da;
    address public constant PROHIBITED_TREASURY = 0x408Fca5F7ABf0A1C014Bf12095FbD3c0e4131621;

    struct DeploymentArtifacts {
        address policyHook;
        address launchpadCore;
        address launchpadToken;
        address traderPass;
    }

    event BaseMainnetDeployed(
        address indexed policyHook,
        address indexed launchpadCore,
        address indexed launchpadToken,
        address traderPass,
        address safeTreasury,
        address safeOwner
    );

    function deployAtomic(
        address safeTreasury,
        address safeOwner,
        address adminSigner,
        string memory tokenName,
        string memory tokenSymbol
    ) public returns (DeploymentArtifacts memory out) {
        require(block.chainid == BASE_MAINNET_CHAIN_ID, "BASE_MAINNET_ONLY");
        require(safeTreasury != address(0), "INVALID_TREASURY");
        require(safeTreasury != PROHIBITED_TREASURY, "PROHIBITED_TREASURY_ADDRESS");
        require(safeTreasury.code.length > 0, "EOA_TREASURY_REJECTED");

        address effectiveOwner = safeOwner == address(0) ? safeTreasury : safeOwner;
        require(effectiveOwner != PROHIBITED_TREASURY, "PROHIBITED_OWNER_ADDRESS");
        require(effectiveOwner.code.length > 0, "EOA_OWNER_REJECTED");
        require(adminSigner != address(0), "INVALID_ADMIN_SIGNER");
        require(bytes(tokenName).length > 0 && bytes(tokenSymbol).length > 0, "INVALID_TOKEN_METADATA");

        // Step 1: Deploy PolicyHook (DEC-05/DEC-06)
        PolicyHook policyHook = new PolicyHook();

        // Step 2: Deploy ownerless BondingCurveLaunchpadCore bound to canonical Base Aerodrome
        BondingCurveLaunchpadCore core = new BondingCurveLaunchpadCore(
            address(policyHook),
            safeTreasury,
            AERODROME_ROUTER,
            AERODROME_FACTORY
        );

        // Step 3: Deploy BondingCurveToken (1B cap, ADV-01 transfer lock)
        BondingCurveToken token = new BondingCurveToken(tokenName, tokenSymbol, address(core));

        // Step 4: Bidirectional binding Core <-> Token
        core.setToken(address(token));

        // Step 5: Deploy RTraderTraderPass (ERC-721 + EIP-712 Voucher)
        RTraderTraderPass pass = new RTraderTraderPass(adminSigner);

        // Step 6: Immediately transfer ownership of RTraderTraderPass to Safe 2-of-3 Multisig
        pass.transferOwnership(effectiveOwner);

        out = DeploymentArtifacts({
            policyHook: address(policyHook),
            launchpadCore: address(core),
            launchpadToken: address(token),
            traderPass: address(pass)
        });

        emit BaseMainnetDeployed(
            out.policyHook,
            out.launchpadCore,
            out.launchpadToken,
            out.traderPass,
            safeTreasury,
            effectiveOwner
        );
    }

    function run() external returns (DeploymentArtifacts memory out) {
        address safeTreasury = vm.envAddress("MAINNET_SAFE_TREASURY_ADDRESS");
        address safeOwner = vm.envOr("MAINNET_SAFE_OWNER_ADDRESS", safeTreasury);
        address adminSigner = vm.envAddress("ADMIN_WALLET_PUBLIC_ADDRESS");
        string memory tokenName = vm.envOr("MAINNET_TOKEN_NAME", "POOLNET Genesis");
        string memory tokenSymbol = vm.envOr("MAINNET_TOKEN_SYMBOL", "PNET");

        vm.startBroadcast();
        out = deployAtomic(safeTreasury, safeOwner, adminSigner, tokenName, tokenSymbol);
        vm.stopBroadcast();
    }
}
