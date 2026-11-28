// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./FoundryBase.sol";
import "../launchpad/BondingCurveLaunchpadCore.sol";
import "../launchpad/BondingCurveToken.sol";
import "../launchpad/PolicyHook.sol";

/**
 * @notice Minimal WETH9 mock etched at Base canonical WETH address during migration tests.
 */
contract MockBaseWETH {
    mapping(address => uint256) public balanceOf;

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "WETH_INSUFFICIENT");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/**
 * @notice Full Aerodrome pool mock satisfying all inspectPool() & migrate() postconditions.
 */
contract FullMockAerodromePool {
    address public token0;
    address public token1;
    bool public stable;
    uint256 public reserve0;
    uint256 public reserve1;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;

    constructor(address _t0, address _t1, bool _stable) {
        token0 = _t0;
        token1 = _t1;
        stable = _stable;
    }

    function getReserves() external view returns (uint256, uint256, uint256) {
        return (reserve0, reserve1, block.timestamp);
    }

    function seedLiquidity(uint256 r0, uint256 r1, address lpRecipient, uint256 lpAmount) external {
        reserve0 += r0;
        reserve1 += r1;
        totalSupply += lpAmount;
        balanceOf[lpRecipient] += lpAmount;
    }
}

contract FullMockAerodromeFactory {
    mapping(bytes32 => address) public pools;

    function _key(address a, address b, bool stable) internal pure returns (bytes32) {
        (address t0, address t1) = a < b ? (a, b) : (b, a);
        return keccak256(abi.encodePacked(t0, t1, stable));
    }

    function getPool(address a, address b, bool stable) external view returns (address) {
        return pools[_key(a, b, stable)];
    }

    function setPool(address a, address b, bool stable, address pool) external {
        pools[_key(a, b, stable)] = pool;
    }
}

contract FullMockAerodromeRouter {
    FullMockAerodromeFactory public immutable factory;
    address public immutable weth;

    constructor(address _factory, address _weth) {
        factory = FullMockAerodromeFactory(_factory);
        weth = _weth;
    }

    function addLiquidityETH(
        address token,
        bool stable,
        uint256 amountTokenDesired,
        uint256 amountTokenMin,
        uint256 amountETHMin,
        address to,
        uint256 deadline
    ) external payable returns (uint256 amountToken, uint256 amountETH, uint256 liquidity) {
        require(block.timestamp <= deadline, "EXPIRED");
        require(msg.value >= amountETHMin && amountTokenDesired >= amountTokenMin, "SLIPPAGE");

        address poolAddr = factory.getPool(token, weth, stable);
        if (poolAddr == address(0)) {
            (address t0, address t1) = token < weth ? (token, weth) : (weth, token);
            FullMockAerodromePool created = new FullMockAerodromePool(t0, t1, stable);
            poolAddr = address(created);
            factory.setPool(token, weth, stable, poolAddr);
        }

        require(BondingCurveToken(token).transferFrom(msg.sender, poolAddr, amountTokenDesired), "TOKEN_PULL_FAIL");
        MockBaseWETH(weth).deposit{value: msg.value}();
        require(MockBaseWETH(weth).transfer(poolAddr, msg.value), "WETH_PUSH_FAIL");

        FullMockAerodromePool p = FullMockAerodromePool(poolAddr);
        uint256 r0 = p.token0() == token ? amountTokenDesired : msg.value;
        uint256 r1 = p.token0() == token ? msg.value : amountTokenDesired;
        liquidity = 1000 ether;
        p.seedLiquidity(r0, r1, to, liquidity);

        return (amountTokenDesired, msg.value, liquidity);
    }
}

/**
 * @notice Simulates a Gnosis Safe 2-of-3 Multisig treasury contract that consumes >2300 gas in receive().
 */
contract SafeMultisigTreasuryMock {
    uint256 public receivedCount;
    uint256 public totalReceivedWei;
    event SafeReceived(address indexed sender, uint256 value);

    receive() external payable {
        // SSTORE + event emission exceeds 2300 gas stipend (would fail under .transfer(), succeeds under .call)
        receivedCount += 1;
        totalReceivedWei += msg.value;
        emit SafeReceived(msg.sender, msg.value);
    }
}

/**
 * @notice Malicious buyer attempting reentrancy on excess ETH refund or claimRefund().
 */
contract ReentrancyAttacker {
    BondingCurveLaunchpadCore public immutable lp;
    bool public tryReenterBuy;
    bool public tryReenterRefund;
    bool public reentrancyBlocked;

    constructor(BondingCurveLaunchpadCore _lp) {
        lp = _lp;
    }

    function attackBuy(uint256 tokenAmount) external payable {
        tryReenterBuy = true;
        lp.buyTokens{value: msg.value}(tokenAmount);
        tryReenterBuy = false;
    }

    function attackRefund() external {
        tryReenterRefund = true;
        lp.claimRefund();
        tryReenterRefund = false;
    }

    receive() external payable {
        if (tryReenterBuy) {
            try lp.buyTokens{value: 0.01 ether}(1_000_000 * 1e18) {
                reentrancyBlocked = false;
            } catch {
                reentrancyBlocked = true;
            }
        } else if (tryReenterRefund) {
            try lp.claimRefund() {
                reentrancyBlocked = false;
            } catch {
                reentrancyBlocked = true;
            }
        }
    }
}

contract BondingCurveLaunchpadCoreTest is FoundryBase {
    PolicyHook internal policyHook;
    SafeMultisigTreasuryMock internal safeTreasury;
    FullMockAerodromeFactory internal factory;
    FullMockAerodromeRouter internal router;
    BondingCurveLaunchpadCore internal lp;
    BondingCurveToken internal token;

    address internal constant BASE_WETH = 0x4200000000000000000000000000000000000006;

    function setUp() public {
        vm.chainId(84532); // Base Sepolia
        vm.warp(1_700_000_000);

        MockBaseWETH wethImpl = new MockBaseWETH();
        vm.etch(BASE_WETH, address(wethImpl).code);

        policyHook = new PolicyHook();
        safeTreasury = new SafeMultisigTreasuryMock();
        factory = new FullMockAerodromeFactory();
        router = new FullMockAerodromeRouter(address(factory), BASE_WETH);

        lp = new BondingCurveLaunchpadCore(
            address(policyHook),
            address(safeTreasury),
            address(router),
            address(factory)
        );
        token = new BondingCurveToken("RTrader Test", "RTEST", address(lp));
        lp.setToken(address(token));
    }

    function test_Dec05_GenesisCooldownEnforcedAndExpires() public {
        address buyer = address(0xB0B);
        vm.deal(buyer, 5 ether);

        uint256 buyAmt = policyHook.MAX_TOKENS_PER_TX();
        uint256 cost = BondingCurveMath.calculatePurchaseCost(0, buyAmt);

        // During first 60s -> revert
        vm.prank(buyer);
        vm.expectRevert(bytes("GENESIS_COOLDOWN_ACTIVE"));
        lp.buyTokens{value: cost + 0.01 ether}(buyAmt);

        // At exact launchTimestamp + 60 -> succeeds
        vm.warp(lp.launchTimestamp() + 60);
        vm.prank(buyer);
        lp.buyTokens{value: cost + 0.01 ether}(buyAmt);

        assertEq(lp.currentSupply(), buyAmt, "Supply should reflect first buy");
        assertEq(token.balanceOf(buyer), buyAmt, "Buyer should receive minted tokens");
        assertEq(lp.raisedAmountWei(), cost, "Raised amount should match exact cost");
        assertEq(address(lp).balance, cost, "Excess ETH must be refunded immediately");
    }

    function test_Dec06_DualCapsAndAdv01TransferLock() public {
        vm.warp(lp.launchTimestamp() + 60);
        address buyer = address(0xCAFE);
        vm.deal(buyer, 10 ether);

        // Exceeds MAX_TOKENS_PER_TX
        uint256 maxPerTx = policyHook.MAX_TOKENS_PER_TX();
        vm.prank(buyer);
        vm.expectRevert(bytes("EXCEEDS_MAX_TOKENS_PER_TX"));
        lp.buyTokens{value: 1 ether}(maxPerTx + 1);

        // Buy up to MAX_TOKENS_PER_WALLET (5 x 100 BPS = 500 BPS)
        for (uint256 i = 0; i < 5; i++) {
            uint256 cost = BondingCurveMath.calculatePurchaseCost(lp.currentSupply(), maxPerTx);
            vm.prank(buyer);
            lp.buyTokens{value: cost + 0.005 ether}(maxPerTx);
        }

        // Next buy by same wallet must revert with EXCEEDS_MAX_TOKENS_PER_WALLET
        uint256 nextCost = BondingCurveMath.calculatePurchaseCost(lp.currentSupply(), 100_000 * 1e18);
        vm.prank(buyer);
        vm.expectRevert(bytes("EXCEEDS_MAX_TOKENS_PER_WALLET"));
        lp.buyTokens{value: nextCost + 0.01 ether}(100_000 * 1e18);

        // ADV-01: Holder transfer must revert before MIGRATED
        vm.prank(buyer);
        vm.expectRevert(bytes("TRANSFERS_LOCKED_UNTIL_MIGRATED"));
        token.transfer(address(0xDEAD1), 1 ether);
    }

    function test_ReentrancyAttackBlockedOnBuyAndRefund() public {
        vm.warp(lp.launchTimestamp() + 60);
        ReentrancyAttacker attacker = new ReentrancyAttacker(lp);
        vm.deal(address(attacker), 5 ether);

        uint256 buyAmt = policyHook.MAX_TOKENS_PER_TX();
        uint256 cost = BondingCurveMath.calculatePurchaseCost(0, buyAmt);

        // Send excess ETH so receive() triggers during buyTokens()
        attacker.attackBuy{value: cost + 0.2 ether}(buyAmt);
        assertTrue(attacker.reentrancyBlocked(), "Reentrancy on buyTokens must be blocked");

        // Warp past 30d inactivity timeout and attempt reentrancy on claimRefund()
        vm.warp(block.timestamp + 30 days + 1);
        attacker.attackRefund();
        assertTrue(attacker.reentrancyBlocked(), "Reentrancy on claimRefund must be blocked");
        assertEq(lp.userContributionsWei(address(attacker)), 0, "Contribution zeroed");
        assertEq(token.balanceOf(address(attacker)), 0, "Attacker tokens burned atomically");
        assertEq(lp.outstandingRefundLiabilityWei(), 0, "Liability zeroed");
    }

    function test_SelfEscrowRefundRejected() public {
        vm.warp(lp.launchTimestamp() + 60);
        address buyer = address(0x1234);
        vm.deal(buyer, 2 ether);

        uint256 buyAmt = policyHook.MAX_TOKENS_PER_TX();
        uint256 cost = BondingCurveMath.calculatePurchaseCost(0, buyAmt);
        vm.prank(buyer);
        lp.buyTokens{value: cost}(buyAmt);

        vm.warp(block.timestamp + 30 days + 1);
        vm.prank(buyer);
        vm.expectRevert(bytes("INVALID_RECIPIENT_SELF_ESCROW"));
        lp.claimRefundTo(payable(address(lp)));
    }

    function test_FullGraduationMigrationAndSafeMultisigTreasuryClaim() public {
        vm.warp(lp.launchTimestamp() + 60);

        uint256 maxPerTx = policyHook.MAX_TOKENS_PER_TX();
        uint256 sGrad = lp.S_GRAD();

        // 21 distinct wallets buy up to 5% each (floor rounding of 5% * 20 leaves 1 base unit for wallet 21)
        for (uint256 w = 1; w <= 21; w++) {
            address buyer = address(uint160(0x10000 + w));
            vm.deal(buyer, 5 ether);

            for (uint256 step = 0; step < 5; step++) {
                uint256 remaining = sGrad - lp.currentSupply();
                if (remaining == 0) break;
                uint256 buyAmt = remaining <= maxPerTx ? remaining : maxPerTx;
                uint256 cost = (lp.currentSupply() + buyAmt == sGrad)
                    ? (lp.G_THRESHOLD() - lp.raisedAmountWei())
                    : BondingCurveMath.calculatePurchaseCost(lp.currentSupply(), buyAmt);

                vm.prank(buyer);
                lp.buyTokens{value: cost + 0.01 ether}(buyAmt);
            }
        }

        // Verify exact Gate 1 & Gate 2 graduation invariants
        assertEq(lp.currentSupply(), sGrad, "Current supply must equal S_GRAD");
        assertEq(lp.raisedAmountWei(), lp.G_THRESHOLD(), "Raised ETH must equal exact 24 ETH");
        assertEq(address(lp).balance, lp.G_THRESHOLD(), "Contract ETH balance must equal exact 24 ETH");
        assertTrue(lp.state() == LaunchpadStorage.LaunchState.GRADUATED, "State must be GRADUATED");

        // Execute permissionless migrate()
        (address pool, uint256 liquidity) = lp.migrate();
        assertTrue(pool != address(0), "Pool must be created");
        assertGe(liquidity, 1, "LP tokens must be minted to DEAD_ADDRESS");
        assertTrue(lp.state() == LaunchpadStorage.LaunchState.MIGRATED, "State must be MIGRATED");
        assertEq(token.totalSupply(), lp.TOTAL_SUPPLY(), "Total supply post-migration must equal 1B");
        assertEq(address(lp).balance, lp.FEE_ETH(), "Remaining ETH must be exact 0.24 ETH fee");

        // Verify ADV-01 transfer lock is now UNLOCKED post-migration
        address firstBuyer = address(uint160(0x10001));
        vm.prank(firstBuyer);
        assertTrue(token.transfer(address(0x9999), 1 ether), "Transfers must unlock after MIGRATED");

        // Verify Safe 2-of-3 Multisig treasury (>2300 gas receive) receives exact 0.24 ETH via pull-payment
        lp.claimTreasuryFee();
        assertEq(safeTreasury.totalReceivedWei(), lp.FEE_ETH(), "Safe multisig must receive exact 0.24 ETH");
        assertEq(safeTreasury.receivedCount(), 1, "Safe multisig receive() hook must execute");
        assertEq(address(lp).balance, 0, "Launchpad ETH balance must be 0 after treasury claim");
    }

    function test_GovernanceGuards_ProhibitedTreasuryAndMainnetRouter() public {
        // Prohibited compromised treasury address must revert
        address prohibited = lp.PROHIBITED_TREASURY();
        vm.expectRevert(bytes("PROHIBITED_TREASURY_ADDRESS"));
        new BondingCurveLaunchpadCore(
            address(policyHook),
            prohibited,
            address(router),
            address(factory)
        );

        // Base Mainnet (8453) must reject non-canonical Aerodrome router
        vm.chainId(8453);
        vm.expectRevert(bytes("INVALID_MAINNET_ROUTER"));
        new BondingCurveLaunchpadCore(
            address(policyHook),
            address(safeTreasury),
            address(router),
            address(factory)
        );
    }
}

/**
 * @notice Stateful Foundry Invariant Fuzzing Handler for BondingCurveLaunchpadCore.
 */
contract LaunchpadInvariantHandler is FoundryBase {
    BondingCurveLaunchpadCore public immutable lp;
    PolicyHook public immutable policyHook;
    address[] public actors;

    constructor(BondingCurveLaunchpadCore _lp, PolicyHook _policyHook) {
        lp = _lp;
        policyHook = _policyHook;
        for (uint256 i = 1; i <= 25; i++) {
            address actor = address(uint160(0x50000 + i));
            actors.push(actor);
            vm.deal(actor, 50 ether);
        }
    }

    function buy(uint256 actorSeed, uint256 amountRaw) external {
        if (lp.state() != LaunchpadStorage.LaunchState.ACTIVE) return;
        address actor = actors[actorSeed % actors.length];

        uint256 remainingCurve = lp.S_GRAD() - lp.currentSupply();
        if (remainingCurve == 0) return;

        uint256 prior = lp.userTokenClaims(actor);
        uint256 maxWallet = policyHook.MAX_TOKENS_PER_WALLET();
        if (prior >= maxWallet) return;
        uint256 remainingWallet = maxWallet - prior;

        uint256 maxAllowed = policyHook.MAX_TOKENS_PER_TX();
        if (remainingWallet < maxAllowed) maxAllowed = remainingWallet;
        if (remainingCurve < maxAllowed) maxAllowed = remainingCurve;
        if (maxAllowed == 0) return;

        uint256 buyAmt = bound(amountRaw, 1, maxAllowed);
        bool isTerminal = (lp.currentSupply() + buyAmt == lp.S_GRAD());
        uint256 cost = isTerminal
            ? (lp.G_THRESHOLD() - lp.raisedAmountWei())
            : BondingCurveMath.calculatePurchaseCost(lp.currentSupply(), buyAmt);

        if (!isTerminal && cost < lp.MIN_BUY_WEI()) {
            return;
        }

        vm.prank(actor);
        lp.buyTokens{value: cost + 0.002 ether}(buyAmt);
    }

    function warpAndRefund(uint256 actorSeed) external {
        if (lp.state() == LaunchpadStorage.LaunchState.GRADUATED || lp.state() == LaunchpadStorage.LaunchState.MIGRATED) {
            return;
        }
        address actor = actors[actorSeed % actors.length];
        if (lp.userContributionsWei(actor) == 0) return;

        vm.warp(lp.lastActivityTimestamp() + lp.INACTIVITY_TIMEOUT() + 1);
        vm.prank(actor);
        lp.claimRefund();
    }
}

contract BondingCurveLaunchpadInvariantTest is FoundryBase {
    PolicyHook internal policyHook;
    SafeMultisigTreasuryMock internal safeTreasury;
    FullMockAerodromeFactory internal factory;
    FullMockAerodromeRouter internal router;
    BondingCurveLaunchpadCore internal lp;
    BondingCurveToken internal token;
    LaunchpadInvariantHandler internal handler;

    function setUp() public {
        vm.chainId(84532);
        vm.warp(1_700_000_000);

        policyHook = new PolicyHook();
        safeTreasury = new SafeMultisigTreasuryMock();
        factory = new FullMockAerodromeFactory();
        router = new FullMockAerodromeRouter(address(factory), 0x4200000000000000000000000000000000000006);

        lp = new BondingCurveLaunchpadCore(
            address(policyHook),
            address(safeTreasury),
            address(router),
            address(factory)
        );
        token = new BondingCurveToken("Invariant Token", "INVT", address(lp));
        lp.setToken(address(token));

        vm.warp(lp.launchTimestamp() + 60);

        handler = new LaunchpadInvariantHandler(lp, policyHook);
        targetContract(address(handler));
    }

    function invariant_EthBalanceAlwaysCoversRefundLiability() public view {
        assertGe(
            address(lp).balance,
            lp.outstandingRefundLiabilityWei(),
            "INVARIANT_BROKEN: ETH balance < outstandingRefundLiabilityWei"
        );
    }

    function invariant_SupplyNeverExceedsSGrad() public view {
        assertLe(
            lp.currentSupply(),
            lp.S_GRAD(),
            "INVARIANT_BROKEN: currentSupply > S_GRAD"
        );
    }

    function invariant_RaisedNeverExceedsGThreshold() public view {
        assertLe(
            lp.raisedAmountWei(),
            lp.G_THRESHOLD(),
            "INVARIANT_BROKEN: raisedAmountWei > G_THRESHOLD"
        );
    }

    function invariant_TokenTotalSupplyNeverExceedsCurveSupplyPreMigration() public view {
        if (lp.state() != LaunchpadStorage.LaunchState.MIGRATED) {
            assertLe(
                token.totalSupply(),
                lp.currentSupply(),
                "INVARIANT_BROKEN: token.totalSupply() > curve currentSupply"
            );
        }
    }
}
