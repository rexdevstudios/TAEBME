// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./FoundryBase.sol";
import "../script/DeployBaseMainnet.s.sol";

contract Safe2of3Mock {
    receive() external payable {}
}

contract DeployBaseMainnetTest is FoundryBase {
    DeployBaseMainnet internal deployer;
    Safe2of3Mock internal safeMock;
    address internal constant ADMIN_SIGNER = address(0x1111111111111111111111111111111111111111);

    function setUp() public {
        deployer = new DeployBaseMainnet();
        safeMock = new Safe2of3Mock();
    }

    function test_RevertIfNotBaseMainnet() public {
        vm.chainId(84532); // Base Sepolia
        address safeAddr = address(safeMock);
        vm.expectRevert(bytes("BASE_MAINNET_ONLY"));
        deployer.deployAtomic(safeAddr, safeAddr, ADMIN_SIGNER, "POOLNET Genesis", "PNET");
    }

    function test_RevertIfTreasuryIsEoa() public {
        vm.chainId(8453);
        address eoa = address(0xBEEf000000000000000000000000000000000001);
        vm.expectRevert(bytes("EOA_TREASURY_REJECTED"));
        deployer.deployAtomic(eoa, eoa, ADMIN_SIGNER, "POOLNET Genesis", "PNET");
    }

    function test_RevertIfTreasuryIsProhibited() public {
        vm.chainId(8453);
        address prohibited = deployer.PROHIBITED_TREASURY();
        vm.expectRevert(bytes("PROHIBITED_TREASURY_ADDRESS"));
        deployer.deployAtomic(prohibited, address(safeMock), ADMIN_SIGNER, "POOLNET Genesis", "PNET");
    }

    function test_AtomicDeployWithSafeMultisigSucceeds() public {
        vm.chainId(8453);
        address safeAddr = address(safeMock);

        DeployBaseMainnet.DeploymentArtifacts memory deployed = deployer.deployAtomic(
            safeAddr,
            safeAddr,
            ADMIN_SIGNER,
            "POOLNET Genesis",
            "PNET"
        );

        assertTrue(deployed.policyHook != address(0), "PolicyHook deployed");
        assertTrue(deployed.launchpadCore != address(0), "LaunchpadCore deployed");
        assertTrue(deployed.launchpadToken != address(0), "LaunchpadToken deployed");
        assertTrue(deployed.traderPass != address(0), "TraderPass deployed");

        BondingCurveLaunchpadCore core = BondingCurveLaunchpadCore(deployed.launchpadCore);
        BondingCurveToken token = BondingCurveToken(deployed.launchpadToken);
        RTraderTraderPass pass = RTraderTraderPass(deployed.traderPass);

        assertEq(core.token(), deployed.launchpadToken, "Core must point to deployed token");
        assertEq(token.launchpad(), deployed.launchpadCore, "Token must point to deployed core");
        assertEq(core.treasury(), safeAddr, "Core treasury must be Safe multisig");
        assertEq(core.dexRouter(), deployer.AERODROME_ROUTER(), "Core router must be canonical Base Aerodrome");
        assertEq(pass.owner(), safeAddr, "TraderPass owner must be atomically transferred to Safe multisig");
        assertEq(pass.adminSigner(), ADMIN_SIGNER, "TraderPass adminSigner must match");
    }
}
