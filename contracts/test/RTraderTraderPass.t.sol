// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./FoundryBase.sol";
import "../gamefi/RTraderTraderPass.sol";

contract RTraderTraderPassTest is FoundryBase {
    uint256 internal constant SIGNER_PK = 0xA11CE;
    address internal adminSigner;
    address internal safeMultisig = address(0x5aFe000000000000000000000000000000000203);
    RTraderTraderPass internal pass;

    function setUp() public {
        vm.chainId(8453);
        vm.warp(1_700_000_000);
        adminSigner = vm.addr(SIGNER_PK);
        pass = new RTraderTraderPass(adminSigner);
    }

    function _signVoucher(
        address recipient,
        string memory tier,
        string memory uri,
        uint256 nonce,
        uint256 deadline
    ) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(
            abi.encode(
                pass.MINT_VOUCHER_TYPEHASH(),
                recipient,
                keccak256(bytes(tier)),
                keccak256(bytes(uri)),
                nonce,
                deadline
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", pass.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_PK, digest);
        return abi.encodePacked(r, s, v);
    }

    function test_MultisigOwnershipTransferAndOnlyOwnerGate() public {
        pass.transferOwnership(safeMultisig);
        assertEq(pass.owner(), safeMultisig, "Owner should transfer cleanly to Safe 2-of-3 multisig");

        // Old deployer can no longer rotate adminSigner
        vm.expectRevert();
        pass.setAdminSigner(address(0x9999));

        // Safe multisig can rotate adminSigner
        vm.prank(safeMultisig);
        pass.setAdminSigner(address(0x7777));
        assertEq(pass.adminSigner(), address(0x7777), "Safe multisig should rotate adminSigner");
    }

    function test_Eip712VoucherMintAndAntiReplayAndExpiry() public {
        address user = address(0xBEEF);
        uint256 deadline = block.timestamp + 3600;
        bytes memory sig = _signVoucher(user, "GENESIS", "ipfs://genesis-meta", 1, deadline);

        vm.prank(user);
        uint256 tokenId = pass.mintWithVoucher("GENESIS", "ipfs://genesis-meta", 1, deadline, sig);
        assertEq(tokenId, 1, "First minted pass should have tokenId 1");
        assertEq(pass.ownerOf(1), user, "User should own minted pass");

        // Replay must revert
        vm.prank(user);
        vm.expectRevert(bytes("NONCE_ALREADY_USED"));
        pass.mintWithVoucher("GENESIS", "ipfs://genesis-meta", 1, deadline, sig);

        // Expired voucher must revert
        bytes memory expiredSig = _signVoucher(user, "GENESIS", "ipfs://genesis-meta", 2, block.timestamp - 1);
        vm.prank(user);
        vm.expectRevert(bytes("VOUCHER_EXPIRED"));
        pass.mintWithVoucher("GENESIS", "ipfs://genesis-meta", 2, block.timestamp - 1, expiredSig);
    }
}
