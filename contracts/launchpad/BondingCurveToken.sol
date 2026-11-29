// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./LaunchpadStorage.sol";

interface ILaunchpadState {
    function state() external view returns (LaunchpadStorage.LaunchState);
    function isMigrating() external view returns (bool);
}

/**
 * @title BondingCurveToken
 * @notice Capped ERC-20 token for RTrader SocialFi Bonding Curve Launchpad.
 * Strict total supply cap: 1,000,000,000 tokens (10^27 base units).
 * Minting privilege is strictly restricted to the authorized Launchpad contract.
 * Implements ADV-01 transfer lock: transfers locked until Launchpad reaches MIGRATED.
 */
contract BondingCurveToken {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public constant MAX_TOTAL_SUPPLY = 1_000_000_000 * 10**18; // 10^27 base units

    uint256 public totalSupply;
    address public immutable launchpad;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    modifier onlyLaunchpad() {
        require(msg.sender == launchpad, "ONLY_LAUNCHPAD_CAN_MINT");
        _;
    }

    constructor(
        string memory _name,
        string memory _symbol,
        address _launchpad
    ) {
        require(_launchpad != address(0), "INVALID_LAUNCHPAD_ADDRESS");
        name = _name;
        symbol = _symbol;
        launchpad = _launchpad;
    }

    /**
     * @dev Hook enforcing ADV-01 transfer lock.
     * Minting (from == address(0)) is exempt.
     * Launchpad operations (from == launchpad) are permitted during migration (isMigrating == true)
     * or when launchpad state has reached MIGRATED.
     * Ordinary holder transfers are strictly locked until launchpad state reaches MIGRATED.
     */
    function _beforeTokenTransfer(address from, address /* to */, uint256 /* amount */) internal view {
        if (from == address(0)) {
            return;
        }
        ILaunchpadState lp = ILaunchpadState(launchpad);
        if (from == launchpad) {
            require(
                lp.isMigrating() || lp.state() == LaunchpadStorage.LaunchState.MIGRATED,
                "TRANSFERS_LOCKED_UNTIL_MIGRATED"
            );
        } else {
            require(
                ILaunchpadState(launchpad).state() == LaunchpadStorage.LaunchState.MIGRATED,
                "TRANSFERS_LOCKED_UNTIL_MIGRATED"
            );
        }
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(to != address(0), "TRANSFER_TO_ZERO_ADDRESS");
        _beforeTokenTransfer(msg.sender, to, amount);
        require(balanceOf[msg.sender] >= amount, "INSUFFICIENT_BALANCE");

        unchecked {
            balanceOf[msg.sender] -= amount;
            balanceOf[to] += amount;
        }

        emit Transfer(msg.sender, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        require(spender != address(0), "APPROVE_TO_ZERO_ADDRESS");
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transferFrom(
        address from,
        address to,
        uint256 amount
    ) external returns (bool) {
        require(to != address(0), "TRANSFER_TO_ZERO_ADDRESS");
        _beforeTokenTransfer(from, to, amount);
        require(balanceOf[from] >= amount, "INSUFFICIENT_BALANCE");

        uint256 currentAllowance = allowance[from][msg.sender];
        if (currentAllowance != type(uint256).max) {
            require(currentAllowance >= amount, "INSUFFICIENT_ALLOWANCE");
            unchecked {
                allowance[from][msg.sender] = currentAllowance - amount;
            }
        }

        unchecked {
            balanceOf[from] -= amount;
            balanceOf[to] += amount;
        }

        emit Transfer(from, to, amount);
        return true;
    }

    /**
     * @notice Mint tokens to a recipient, strictly callable only by Launchpad.
     * Enforces the hard 1B token total supply cap.
     */
    function mint(address to, uint256 amount) external onlyLaunchpad returns (bool) {
        require(to != address(0), "MINT_TO_ZERO_ADDRESS");
        require(totalSupply + amount <= MAX_TOTAL_SUPPLY, "EXCEEDS_MAX_TOTAL_SUPPLY");

        totalSupply += amount;
        unchecked {
            balanceOf[to] += amount;
        }

        emit Transfer(address(0), to, amount);
        return true;
    }

    /**
     * @notice Burn tokens from a contributor's balance during campaign refund.
     * Strictly callable only by the authorized Launchpad contract.
     * @param from Contributor address whose tokens are burned
     * @param amount Base units of tokens to burn
     */
    function burn(address from, uint256 amount) external onlyLaunchpad returns (bool) {
        require(from != address(0), "BURN_FROM_ZERO_ADDRESS");
        require(amount > 0, "ZERO_BURN_AMOUNT");
        require(balanceOf[from] >= amount, "INSUFFICIENT_BALANCE_FOR_BURN");

        balanceOf[from] -= amount;
        totalSupply -= amount;

        emit Transfer(from, address(0), amount);
        return true;
    }
}
