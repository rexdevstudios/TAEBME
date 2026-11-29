// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./LaunchpadStorage.sol";
import "./BondingCurveMath.sol";
import "./BondingCurveToken.sol";
import "./PolicyHook.sol";

/**
 * @dev Contract module that helps prevent reentrant calls to a function.
 */
abstract contract ReentrancyGuard {
    uint256 private constant _NOT_ENTERED = 1;
    uint256 private constant _ENTERED = 2;
    uint256 private _status;

    constructor() {
        _status = _NOT_ENTERED;
    }

    modifier nonReentrant() {
        require(_status != _ENTERED, "REENTRANCY_GUARD_TRIGGERED");
        _status = _ENTERED;
        _;
        _status = _NOT_ENTERED;
    }
}

/**
 * @notice Minimal interface for Aerodrome Classic Router on Base
 */
interface IAerodromeRouter {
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
    );
}

/**
 * @notice Minimal interface for Aerodrome Pool Factory on Base
 */
interface IAerodromePoolFactory {
    function getPool(address tokenA, address tokenB, bool stable) external view returns (address);
}

/**
 * @notice Minimal interface for Aerodrome Classic Pool on Base
 */
interface IAerodromePool {
    function getReserves() external view returns (uint256 reserve0, uint256 reserve1, uint256 blockTimestampLast);
    function token0() external view returns (address);
    function token1() external view returns (address);
    function stable() external view returns (bool);
    function totalSupply() external view returns (uint256);
    function balanceOf(address account) external view returns (uint256);
}

/**
 * @notice Minimal interface for ERC20 balance queries
 */
interface IERC20Balance {
    function balanceOf(address account) external view returns (uint256);
}

/**
 * @title BondingCurveLaunchpadCore
 * @notice Core Launchpad contract foundation for RTrader SocialFi Platform.
 * Enforces Gate 1, Gate 2, discrete Path 3 math, ratified PolicyHook (DEC-05, DEC-06),
 * Model B Dynamic Clamping, and non-custodial pull refunds.
 * 
 * Invariants:
 * - P0 = 0
 * - G = 24 ETH
 * - T = 1B tokens (10^27 base units)
 * - S_grad = 668,896,321,070,234,113,712,374,581 base units
 * - S_pool = 331,103,678,929,765,886,287,625,419 base units
 * - MIN_BUY = 0.001 ETH
 * - Fee = 100 BPS (0.24 ETH fee, 23.76 ETH to pool)
 * - Gate 1: finalCost = G - raisedAmountWei
 * - Gate 2: currentSupply + effectiveBuy <= S_grad
 * - Refund: 30d inactivity / 90d max lifetime pull model
 */
contract BondingCurveLaunchpadCore is LaunchpadStorage, ReentrancyGuard {
    enum PoolStatus {
        CLEAN,
        DIRTY,
        MALFORMED_OR_UNRESPONSIVE
    }

    IPolicyHook public immutable policyHook;
    address public token;

    constructor(
        address _policyHook,
        address _treasury,
        address _dexRouter,
        address _dexFactory
    ) {
        require(
            block.chainid == 8453 || block.chainid == 84532 || block.chainid == 31337,
            "UNSUPPORTED_CHAIN_ID"
        );
        require(_policyHook != address(0), "INVALID_POLICY_HOOK");
        require(_treasury != address(0), "INVALID_TREASURY");
        require(_treasury != PROHIBITED_TREASURY, "PROHIBITED_TREASURY_ADDRESS");
        require(_dexRouter != address(0), "INVALID_DEX_ROUTER");
        require(_dexFactory != address(0), "INVALID_DEX_FACTORY");

        if (block.chainid == 8453) {
            require(_dexRouter == 0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43, "INVALID_MAINNET_ROUTER");
            require(_dexFactory == 0x420DD381b31aEf6683db6B902084cB0FFECe40Da, "INVALID_MAINNET_FACTORY");
        }

        policyHook = IPolicyHook(_policyHook);
        treasury = _treasury;
        dexRouter = _dexRouter;
        dexFactory = _dexFactory;
        deployer = msg.sender;

        state = LaunchState.ACTIVE;
        launchTimestamp = block.timestamp;
        lastActivityTimestamp = block.timestamp;
    }

    /**
     * @notice Link the deployed BondingCurveToken to the launchpad.
     * Restricted to deployer and can only be called once.
     * Validates bidirectional binding to this launchpad instance.
     * @param _token Address of the BondingCurveToken contract
     */
    function setToken(address _token) external {
        require(msg.sender == deployer, "ONLY_DEPLOYER");
        require(token == address(0), "TOKEN_ALREADY_SET");
        require(_token != address(0), "INVALID_TOKEN");
        require(_token.code.length > 0, "TOKEN_NOT_CONTRACT");
        (bool ok, bytes memory data) = _token.staticcall(
            abi.encodeWithSignature("launchpad()")
        );
        require(ok && data.length == 32, "INVALID_TOKEN_INTERFACE");
        address lp = abi.decode(data, (address));
        require(lp == address(this), "TOKEN_LAUNCHPAD_MISMATCH");
        token = _token;
    }

    /**
     * @notice Execute a token purchase along the bonding curve.
     * Enforces explicit 10-step ordering:
     * 1. validate launch state;
     * 2. calculate effective purchase;
     * 3. determine whether transaction is terminal;
     * 4. apply PolicyHook;
     * 5. enforce Gate 2;
     * 6. calculate exact terminal cost;
     * 7. update accounting;
     * 8. mint;
     * 9. refund excess ETH;
     * 10. transition to GRADUATED if S == S_GRAD.
     * @param tokenAmount Base units of tokens to purchase
     */
    function buyTokens(uint256 tokenAmount) external payable nonReentrant {
        // Step 1: Validate launch state
        require(state == LaunchState.ACTIVE, "LAUNCH_NOT_ACTIVE");
        require(token != address(0), "TOKEN_NOT_CONFIGURED");
        require(block.timestamp < launchTimestamp + MAX_LIFETIME, "MAX_LIFETIME_EXCEEDED");
        require(block.timestamp < lastActivityTimestamp + INACTIVITY_TIMEOUT, "INACTIVITY_TIMEOUT_EXCEEDED");
        require(tokenAmount > 0, "ZERO_BUY_AMOUNT");

        // Step 2: Calculate effective purchase
        uint256 effectiveBuy = tokenAmount;

        // Step 3: Determine whether transaction is terminal
        bool isTerminal = (currentSupply + effectiveBuy == S_GRAD);

        // Step 4: Apply PolicyHook (DEC-05 cooldown, DEC-06 caps, terminal exceptions)
        policyHook.validatePurchase(
            msg.sender,
            effectiveBuy,
            currentSupply,
            launchTimestamp,
            userTokenClaims[msg.sender]
        );

        // Step 5: Enforce Gate 2 (Supply upper bound enforcement)
        require(currentSupply + effectiveBuy <= S_GRAD, "EXCEEDS_GRADUATION_SUPPLY");

        // Step 6: Calculate exact terminal cost (Model B Dynamic Clamp & Gate 1)
        uint256 rawCostWei = BondingCurveMath.calculatePurchaseCost(currentSupply, effectiveBuy);
        uint256 costWei;

        if (isTerminal) {
            // Model B Dynamic Clamp: terminal purchase costs exactly G - raisedAmountWei
            costWei = G_THRESHOLD - raisedAmountWei;
            emit Gate1Clamped(rawCostWei, costWei, msg.value > costWei ? msg.value - costWei : 0);
        } else {
            costWei = rawCostWei;
            // MIN_BUY floor enforced strictly for all non-terminal transactions
            require(costWei >= MIN_BUY_WEI, "BELOW_MIN_BUY");
        }

        require(msg.value >= costWei, "INSUFFICIENT_ETH_SENT");

        // Step 7: Update accounting
        raisedAmountWei += costWei;
        outstandingRefundLiabilityWei += costWei;
        currentSupply += effectiveBuy;
        userContributionsWei[msg.sender] += costWei;
        userTokenClaims[msg.sender] += effectiveBuy;
        lastActivityTimestamp = block.timestamp;

        emit TokensPurchased(msg.sender, effectiveBuy, costWei, raisedAmountWei, currentSupply);

        // Step 8: Mint (unconditionally enforced; token is guaranteed configured by Step 1)
        BondingCurveToken(token).mint(msg.sender, effectiveBuy);

        // Step 9: Refund excess ETH (Model B guarantee: never retain excess ETH)
        if (msg.value > costWei) {
            uint256 excess = msg.value - costWei;
            (bool success, ) = payable(msg.sender).call{value: excess}("");
            require(success, "REFUND_EXCESS_FAILED");
        }

        // Step 10: Transition to GRADUATED if S == S_GRAD
        if (currentSupply == S_GRAD) {
            state = LaunchState.GRADUATED;
            graduationTimestamp = block.timestamp;
            emit GraduationTriggered(raisedAmountWei, currentSupply, S_POOL, POOL_ETH, FEE_ETH);
        }
    }

    /**
     * @notice Check whether campaign has met timeout conditions for refund.
     * @return eligible True if inactivity timeout (30d) or max lifetime (90d) expired
     */
    function isRefundEligible() public view returns (bool) {
        if (state == LaunchState.REFUND_ACTIVE || state == LaunchState.EMERGENCY_REFUND) {
            return true;
        }
        if (state != LaunchState.ACTIVE) {
            return false;
        }
        return (block.timestamp >= lastActivityTimestamp + INACTIVITY_TIMEOUT ||
                block.timestamp >= launchTimestamp + MAX_LIFETIME);
    }

    /**
     * @notice Trigger activation of refund state if timeout conditions are met.
     */
    function triggerRefundState() public {
        require(state == LaunchState.ACTIVE, "NOT_ACTIVE");
        require(
            block.timestamp >= lastActivityTimestamp + INACTIVITY_TIMEOUT ||
            block.timestamp >= launchTimestamp + MAX_LIFETIME,
            "TIMEOUT_NOT_REACHED"
        );

        state = LaunchState.REFUND_ACTIVE;
        emit RefundStateActivated(
            block.timestamp,
            block.timestamp >= launchTimestamp + MAX_LIFETIME ? "MAX_LIFETIME_EXCEEDED" : "INACTIVITY_TIMEOUT_EXCEEDED"
        );
    }

    /**
     * @notice Inspect the liquidity pool status on Aerodrome Factory.
     * @return status CLEAN if pool does not exist or reserves, token balances, and LP supply are zero;
     *                DIRTY if reserves > 0, token balances > 0, or LP supply > 0;
     *                MALFORMED_OR_UNRESPONSIVE on error, invalid pair, stable configuration, or empty bytecode.
     * @return pool Resolved pool address (or address(0) if not deployed)
     */
    function inspectPool() public view returns (PoolStatus status, address pool) {
        try IAerodromePoolFactory(dexFactory).getPool(token, BASE_WETH, false) returns (address p) {
            pool = p;
            if (pool == address(0)) {
                return (PoolStatus.CLEAN, address(0));
            }
            if (pool.code.length == 0) {
                return (PoolStatus.MALFORMED_OR_UNRESPONSIVE, pool);
            }
            try IAerodromePool(pool).token0() returns (address t0) {
                try IAerodromePool(pool).token1() returns (address t1) {
                    try IAerodromePool(pool).stable() returns (bool isStable) {
                        bool validPair = (t0 == token && t1 == BASE_WETH) || (t0 == BASE_WETH && t1 == token);
                        if (!validPair || isStable) {
                            return (PoolStatus.MALFORMED_OR_UNRESPONSIVE, pool);
                        }
                        try IAerodromePool(pool).getReserves() returns (uint256 r0, uint256 r1, uint256) {
                            try IAerodromePool(pool).totalSupply() returns (uint256 lpSupply) {
                                try IERC20Balance(token).balanceOf(pool) returns (uint256 bToken) {
                                    try IERC20Balance(BASE_WETH).balanceOf(pool) returns (uint256 bWeth) {
                                        if (r0 == 0 && r1 == 0 && lpSupply == 0 && bToken == 0 && bWeth == 0) {
                                            return (PoolStatus.CLEAN, pool);
                                        } else {
                                            return (PoolStatus.DIRTY, pool);
                                        }
                                    } catch {
                                        return (PoolStatus.MALFORMED_OR_UNRESPONSIVE, pool);
                                    }
                                } catch {
                                    return (PoolStatus.MALFORMED_OR_UNRESPONSIVE, pool);
                                }
                            } catch {
                                return (PoolStatus.MALFORMED_OR_UNRESPONSIVE, pool);
                            }
                        } catch {
                            return (PoolStatus.MALFORMED_OR_UNRESPONSIVE, pool);
                        }
                    } catch {
                        return (PoolStatus.MALFORMED_OR_UNRESPONSIVE, pool);
                    }
                } catch {
                    return (PoolStatus.MALFORMED_OR_UNRESPONSIVE, pool);
                }
            } catch {
                return (PoolStatus.MALFORMED_OR_UNRESPONSIVE, pool);
            }
        } catch {
            return (PoolStatus.MALFORMED_OR_UNRESPONSIVE, address(0));
        }
    }

    /**
     * @notice Abort launch if a pre-existing dirty or malformed pool is detected for this token pair.
     * Transition T-09: can be called when ACTIVE or GRADUATED.
     */
    function abortDirtyPoolLaunch() external nonReentrant {
        require(
            state == LaunchState.ACTIVE || state == LaunchState.GRADUATED,
            "INVALID_STATE_FOR_DIRTY_ABORT"
        );
        require(token != address(0), "TOKEN_NOT_CONFIGURED");
        (PoolStatus status, ) = inspectPool();
        require(
            status == PoolStatus.DIRTY || status == PoolStatus.MALFORMED_OR_UNRESPONSIVE,
            "POOL_NOT_DIRTY"
        );

        state = LaunchState.EMERGENCY_REFUND;
        emit RefundStateActivated(
            block.timestamp,
            status == PoolStatus.DIRTY ? "DIRTY_POOL_DETECTED" : "MALFORMED_POOL_DETECTED"
        );
    }

    /**
     * @notice Abort stalled graduation if migration has not occurred within 7 days.
     * Callable by anyone if state is GRADUATED and 7 days have elapsed since graduation.
     */
    function abortStalledGraduation() external nonReentrant {
        require(state == LaunchState.GRADUATED, "NOT_GRADUATED");
        require(block.timestamp >= graduationTimestamp + 7 days, "TIMEOUT_NOT_REACHED");

        state = LaunchState.EMERGENCY_REFUND;
        emit RefundStateActivated(block.timestamp, "STALLED_GRADUATION_TIMEOUT");
    }

    /**
     * @notice Claim non-custodial 100% ETH refund to msg.sender if campaign did not reach graduation within timeout.
     */
    function claimRefund() external nonReentrant {
        _executeRefund(payable(msg.sender));
    }

    /**
     * @notice Claim non-custodial 100% ETH refund to a designated recipient address.
     * Rejects recipient == address(this) to prevent self-escrow locking.
     * @param recipient Target address to receive the ETH refund
     */
    function claimRefundTo(address payable recipient) external nonReentrant {
        _executeRefund(recipient);
    }

    /**
     * @dev Internal refund execution enforcing exact entitlement burn and CEI.
     */
    function _executeRefund(address payable recipient) internal {
        require(recipient != address(0), "INVALID_RECIPIENT_ZERO");
        require(recipient != address(this), "INVALID_RECIPIENT_SELF_ESCROW");

        if (state == LaunchState.ACTIVE && isRefundEligible()) {
            triggerRefundState();
        }

        require(
            state == LaunchState.REFUND_ACTIVE || state == LaunchState.EMERGENCY_REFUND,
            "REFUND_NOT_ACTIVE"
        );

        uint256 refundAmount = userContributionsWei[msg.sender];
        require(refundAmount > 0, "NO_CONTRIBUTION");

        uint256 tokenEntitlement = userTokenClaims[msg.sender];
        require(token != address(0), "TOKEN_NOT_CONFIGURED");
        require(
            BondingCurveToken(token).balanceOf(msg.sender) >= tokenEntitlement,
            "INSUFFICIENT_TOKEN_BALANCE_FOR_REFUND"
        );

        // Checks-Effects: zero out contribution/claim ledgers and reduce aggregate liability
        userContributionsWei[msg.sender] = 0;
        userTokenClaims[msg.sender] = 0;
        outstandingRefundLiabilityWei -= refundAmount;

        // Burn exact token entitlement (atomic; reverts whole tx on failure)
        if (tokenEntitlement > 0) {
            bool burnSuccess = BondingCurveToken(token).burn(msg.sender, tokenEntitlement);
            require(burnSuccess, "TOKEN_BURN_FAILED");
        }

        // External interaction: transfer ETH to recipient
        (bool success, ) = recipient.call{value: refundAmount}("");
        require(success, "REFUND_TRANSFER_FAILED");

        emit RefundClaimed(msg.sender, recipient, refundAmount, tokenEntitlement);
    }

    /**
     * @notice Claim the 0.24 ETH protocol fee post-migration.
     * Implements pull-payment pattern: callable by anyone, but ETH is transferred strictly to immutable treasury.
     */
    function claimTreasuryFee() external nonReentrant {
        require(state == LaunchState.MIGRATED, "NOT_MIGRATED");
        require(treasuryFeeClaimable, "TREASURY_FEE_NOT_CLAIMABLE");

        treasuryFeeClaimable = false;

        (bool success, ) = payable(treasury).call{value: FEE_ETH}("");
        require(success, "TREASURY_TRANSFER_FAILED");

        emit TreasuryFeeClaimed(treasury, FEE_ETH);
    }

    /**
     * @notice Execute post-graduation liquidity migration to Aerodrome Classic and enable protocol fee pull-claim.
     * Callable by any public caller once curve is fully GRADUATED.
     * Enforces atomic execution, strict CEI, zero caller redirection, and permanent LP dead-burn.
     * @return pool Address of the created/verified Aerodrome Classic Volatile pool
     * @return liquidity Amount of LP tokens minted directly to DEAD_ADDRESS
     */
    function migrate() external nonReentrant returns (address pool, uint256 liquidity) {
        // Step 1: Preconditions & Pre-migration Capture
        require(state == LaunchState.GRADUATED, state == LaunchState.MIGRATED ? "ALREADY_MIGRATED" : "NOT_GRADUATED");
        require(!isMigrating, "MIGRATION_IN_PROGRESS");
        require(token != address(0), "TOKEN_NOT_CONFIGURED");
        require(address(this).balance >= G_THRESHOLD, "INSUFFICIENT_ETH_BALANCE");

        uint256 preEth = address(this).balance;
        uint256 preDeadLp;
        {
            (PoolStatus status, address prePool) = inspectPool();
            require(status == PoolStatus.CLEAN, "POOL_ALREADY_INITIALIZED");
            if (prePool != address(0)) {
                preDeadLp = IAerodromePool(prePool).balanceOf(DEAD_ADDRESS);
            }
        }

        // Step 2: Set Transient Migration Flag
        isMigrating = true;

        // Step 3: Mint Pool Allocation & Approve Router
        BondingCurveToken(token).mint(address(this), S_POOL);
        BondingCurveToken(token).approve(dexRouter, S_POOL);

        // Step 4: External Liquidity Provision via Aerodrome Router
        (uint256 amountToken, uint256 amountETH, uint256 lpLiquidity) = IAerodromeRouter(dexRouter).addLiquidityETH{value: POOL_ETH}(
            token,
            false,
            S_POOL,
            S_POOL,
            POOL_ETH,
            DEAD_ADDRESS,
            block.timestamp
        );

        // Step 5: Post-Interaction Invariant Verification
        BondingCurveToken(token).approve(dexRouter, 0);
        require(amountToken == S_POOL, "TOKEN_SLIPPAGE_ERROR");
        require(amountETH == POOL_ETH, "ETH_SLIPPAGE_ERROR");
        require(lpLiquidity > 0, "ZERO_LIQUIDITY_MINTED");
        require(preEth >= POOL_ETH && address(this).balance >= preEth - POOL_ETH, "UNEXPECTED_ETH_OUTFLOW");
        require(BondingCurveToken(token).balanceOf(address(this)) == 0, "RESIDUAL_TOKENS_HELD");

        // Step 6: Post-Pool Authentication & Postcondition Verification
        address resolvedPool;
        {
            (PoolStatus postStatus, address rp) = inspectPool();
            require(postStatus == PoolStatus.DIRTY, "POST_POOL_NOT_INITIALIZED");
            require(rp != address(0), "POOL_RESOLUTION_FAILED");
            resolvedPool = rp;

            // Direct Pool Reserve Verification (Token & WETH Order Independence)
            (uint256 r0, uint256 r1, ) = IAerodromePool(rp).getReserves();
            address t0 = IAerodromePool(rp).token0();
            require((t0 == token ? r0 : r1) >= S_POOL, "INSUFFICIENT_POOL_TOKEN_RESERVE");
            require((t0 == token ? r1 : r0) >= POOL_ETH, "INSUFFICIENT_POOL_WETH_RESERVE");

            // Direct Raw Token and WETH Balance Checks
            require(IERC20Balance(token).balanceOf(rp) >= S_POOL, "INSUFFICIENT_POOL_RAW_TOKEN");
            require(IERC20Balance(BASE_WETH).balanceOf(rp) >= POOL_ETH, "INSUFFICIENT_POOL_RAW_WETH");
        }

        // LP Dead-Burn Verification (provisional pending Gate 2 live fork evidence)
        uint256 postDeadLp = IAerodromePool(resolvedPool).balanceOf(DEAD_ADDRESS);
        require(postDeadLp >= preDeadLp && postDeadLp - preDeadLp >= lpLiquidity, "LP_DEAD_BURN_VERIFICATION_FAILED");

        pool = resolvedPool;
        liquidity = lpLiquidity;

        // Step 7: Migration Finality & State Commit
        state = LaunchState.MIGRATED;
        outstandingRefundLiabilityWei = 0;
        treasuryFeeClaimable = true;
        isMigrating = false;

        emit LiquidityMigrated(
            pool,
            amountToken,
            amountETH,
            FEE_ETH,
            treasury,
            DEAD_ADDRESS
        );
    }
}
