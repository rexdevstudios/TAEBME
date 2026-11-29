// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title LaunchpadStorage
 * @notice Authoritative storage layout and immutable constants for RTrader SocialFi Launchpad.
 * Contains all ratified economic parameters, lifecycle states, and accounting ledgers.
 */
abstract contract LaunchpadStorage {
    enum LaunchState {
        ACTIVE,
        GRADUATED,
        REFUND_ACTIVE,
        MIGRATED,
        EMERGENCY_REFUND
    }

    // Authoritative Immutable Constants
    uint256 public constant TOTAL_SUPPLY = 1_000_000_000 * 10**18; // 10^27 base units
    uint256 public constant S_GRAD = 668896321070234113712374581; // Bonding curve supply
    uint256 public constant S_POOL = 331103678929765886287625419; // DEX pool supply
    uint256 public constant G_THRESHOLD = 24 ether; // 24 ETH target funding
    uint256 public constant POOL_ETH = 23.76 ether; // 23.76 ETH to Aerodrome liquidity
    uint256 public constant FEE_ETH = 0.24 ether; // 0.24 ETH protocol fee to Treasury
    uint256 public constant MIN_BUY_WEI = 0.001 ether; // 10^15 Wei
    uint256 public constant PROTOCOL_FEE_BPS = 100; // 1.0%
    uint256 public constant INACTIVITY_TIMEOUT = 30 days; // 2,592,000 seconds
    uint256 public constant MAX_LIFETIME = 90 days; // 7,776,000 seconds
    address public constant DEAD_ADDRESS = address(0x000000000000000000000000000000000000dEaD);

    // Canonical Ratified Protocol Constants (Canonical WETH9 & Prohibited Compromised Key)
    address public constant BASE_WETH = address(0x4200000000000000000000000000000000000006);
    address public constant PROHIBITED_TREASURY = address(0x408Fca5F7ABf0A1C014Bf12095FbD3c0e4131621);

    // Deployment-Configured Immutable Infrastructure & Economic Addresses (D-01 Option A)
    address public immutable dexRouter;
    address public immutable dexFactory;
    address public immutable treasury;
    address public immutable deployer;

    // Operational Lifecycle State
    LaunchState public state;
    uint256 public raisedAmountWei;
    uint256 public currentSupply;
    uint256 public launchTimestamp;
    uint256 public lastActivityTimestamp;

    // Gate 1 Accounting & Graduation State
    uint256 public outstandingRefundLiabilityWei;
    uint256 public graduationTimestamp;
    bool public isMigrating;
    bool public treasuryFeeClaimable;

    // DEC-02 Contribution & Token Claim Accounting Ledgers
    mapping(address => uint256) public userContributionsWei;
    mapping(address => uint256) public userTokenClaims;

    // Authoritative View Functions
    function grossRaisedWei() external view returns (uint256) {
        return raisedAmountWei;
    }

    // Events
    event TokensPurchased(
        address indexed buyer,
        uint256 tokensBought,
        uint256 costWei,
        uint256 totalRaisedWei,
        uint256 newSupply
    );

    event Gate1Clamped(
        uint256 rawCostWei,
        uint256 clampedCostWei,
        uint256 refundExcessWei
    );

    event GraduationTriggered(
        uint256 totalRaisedWei,
        uint256 tokensSold,
        uint256 poolTokens,
        uint256 poolEth,
        uint256 feeEth
    );

    event LiquidityMigrated(
        address indexed pool,
        uint256 poolTokens,
        uint256 poolEth,
        uint256 feeEth,
        address indexed treasury,
        address indexed lpRecipient
    );

    event TreasuryFeeClaimed(
        address indexed treasury,
        uint256 feeWei
    );

    event RefundStateActivated(
        uint256 timestamp,
        string reason
    );

    event RefundClaimed(
        address indexed user,
        address indexed recipient,
        uint256 amountWei,
        uint256 tokensBurned
    );
}
