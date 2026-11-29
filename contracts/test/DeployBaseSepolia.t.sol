// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./FoundryBase.sol";
import "../script/DeployBaseSepolia.s.sol";

contract DeployBaseSepoliaTest is FoundryBase {
    DeployBaseSepolia internal deployer;

    address internal constant VALID_TESTNET_TREASURY = address(0x0c9f4A82b5ae258e8E65Ca40aC4F1abC455C34B6);
    address internal constant ADMIN_SIGNER = address(0xa11ce00000000000000000000000000000000001);

    function setUp() public {
        deployer = new DeployBaseSepolia();
    }

    function test_AtomicSepoliaDeploySucceeds() public {
        vm.chainId(84532);

        DeployBaseSepolia.SepoliaDeploymentArtifacts memory out = deployer.deployAtomic(
            VALID_TESTNET_TREASURY,
            ADMIN_SIGNER,
            "POOLNET Sepolia",
            "PNETS"
        );

        assertTrue(out.policyHook != address(0), "policyHook deployed");
        assertTrue(out.mockFactory != address(0), "mockFactory deployed");
        assertTrue(out.mockRouter != address(0), "mockRouter deployed");
        assertTrue(out.launchpadCore != address(0), "launchpadCore deployed");
        assertTrue(out.launchpadToken != address(0), "launchpadToken deployed");
        assertTrue(out.traderPass != address(0), "traderPass deployed");

        BondingCurveLaunchpadCore core = BondingCurveLaunchpadCore(payable(out.launchpadCore));
        assertEq(address(core.token()), out.launchpadToken, "Core bound to token");
        assertEq(core.treasury(), VALID_TESTNET_TREASURY, "Core treasury matches testnet treasury");
    }

    function test_RevertIfNotBaseSepolia() public {
        vm.chainId(8453);
        vm.expectRevert(bytes("BASE_SEPOLIA_ONLY"));
        deployer.deployAtomic(VALID_TESTNET_TREASURY, ADMIN_SIGNER, "POOLNET Sepolia", "PNETS");
    }

    function test_RevertIfTreasuryIsProhibited() public {
        vm.chainId(84532);
        address prohibited = deployer.PROHIBITED_TREASURY();
        vm.expectRevert(bytes("PROHIBITED_TREASURY_ADDRESS"));
        deployer.deployAtomic(prohibited, ADMIN_SIGNER, "POOLNET Sepolia", "PNETS");
    }
}
