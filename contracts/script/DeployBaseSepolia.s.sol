// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "../launchpad/PolicyHook.sol";
import "../launchpad/BondingCurveLaunchpadCore.sol";
import "../launchpad/BondingCurveToken.sol";
import "../gamefi/RTraderTraderPass.sol";
import "../testnet/MockAerodromeFactory.sol";
import "../testnet/MockAerodromeRouter.sol";

interface VmSepoliaScript {
    function startBroadcast() external;
    function stopBroadcast() external;
    function envAddress(string calldata name) external view returns (address);
    function envOr(string calldata name, string calldata defaultValue) external view returns (string memory);
    function envOr(string calldata name, address defaultValue) external view returns (address);
}

/**
 * @title DeployBaseSepolia
 * @notice Zero-submodule atomic Foundry deployment script for Base Sepolia Testnet (Chain ID 84532).
 * - Strictly locked to Base Sepolia (84532); reverts on Base Mainnet (8453) or any other chain.
 * - Uses MockAerodromeFactory + MockAerodromeRouter bound to canonical Base WETH9.
 * - Compatible with --account <keystore> / --ledger (zero raw private keys in repo).
 */
contract DeployBaseSepolia {
    VmSepoliaScript internal constant vm =
        VmSepoliaScript(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 public constant BASE_SEPOLIA_CHAIN_ID = 84532;
    address public constant CANONICAL_BASE_WETH = 0x4200000000000000000000000000000000000006;
    address public constant PROHIBITED_TREASURY = 0x408Fca5F7ABf0A1C014Bf12095FbD3c0e4131621;

    struct SepoliaDeploymentArtifacts {
        address policyHook;
        address mockFactory;
        address mockRouter;
        address launchpadCore;
        address launchpadToken;
        address traderPass;
    }

    event BaseSepoliaDeployed(
        address indexed policyHook,
        address indexed launchpadCore,
        address indexed launchpadToken,
        address mockFactory,
        address mockRouter,
        address traderPass,
        address testnetTreasury
    );

    function deployAtomic(
        address testnetTreasury,
        address adminSigner,
        string memory tokenName,
        string memory tokenSymbol
    ) public returns (SepoliaDeploymentArtifacts memory out) {
        require(block.chainid == BASE_SEPOLIA_CHAIN_ID, "BASE_SEPOLIA_ONLY");
        require(testnetTreasury != address(0), "INVALID_TREASURY");
        require(testnetTreasury != PROHIBITED_TREASURY, "PROHIBITED_TREASURY_ADDRESS");
        require(adminSigner != address(0), "INVALID_ADMIN_SIGNER");
        require(bytes(tokenName).length > 0 && bytes(tokenSymbol).length > 0, "INVALID_TOKEN_METADATA");

        PolicyHook policyHook = new PolicyHook();
        MockAerodromeFactory mockFactory = new MockAerodromeFactory();
        MockAerodromeRouter mockRouter = new MockAerodromeRouter(address(mockFactory), CANONICAL_BASE_WETH);

        BondingCurveLaunchpadCore core = new BondingCurveLaunchpadCore(
            address(policyHook),
            testnetTreasury,
            address(mockRouter),
            address(mockFactory)
        );

        BondingCurveToken token = new BondingCurveToken(tokenName, tokenSymbol, address(core));
        core.setToken(address(token));

        RTraderTraderPass pass = new RTraderTraderPass(adminSigner);

        out = SepoliaDeploymentArtifacts({
            policyHook: address(policyHook),
            mockFactory: address(mockFactory),
            mockRouter: address(mockRouter),
            launchpadCore: address(core),
            launchpadToken: address(token),
            traderPass: address(pass)
        });

        emit BaseSepoliaDeployed(
            out.policyHook,
            out.launchpadCore,
            out.launchpadToken,
            out.mockFactory,
            out.mockRouter,
            out.traderPass,
            testnetTreasury
        );
    }

    function run() external returns (SepoliaDeploymentArtifacts memory out) {
        address testnetTreasury = vm.envOr(
            "TESTNET_TREASURY_ADDRESS",
            address(0x0c9f4A82b5ae258e8E65Ca40aC4F1abC455C34B6)
        );
        address adminSigner = vm.envOr("ADMIN_WALLET_PUBLIC_ADDRESS", testnetTreasury);
        string memory tokenName = vm.envOr("TESTNET_TOKEN_NAME", "POOLNET Sepolia");
        string memory tokenSymbol = vm.envOr("TESTNET_TOKEN_SYMBOL", "PNETS");

        vm.startBroadcast();
        out = deployAtomic(testnetTreasury, adminSigner, tokenName, tokenSymbol);
        vm.stopBroadcast();
    }
}
