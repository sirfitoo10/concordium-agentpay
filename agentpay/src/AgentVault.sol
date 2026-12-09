// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {InvoiceCheckout} from "./InvoiceCheckout.sol";

/// @title AgentVault
/// @notice A guarded allowance that lets an AI agent pay tUSD8 invoices on the owner's
///         behalf — inside hard on-chain limits the agent cannot exceed:
///         only allowlisted merchants, a cap per invoice, a cap per day, and an owner
///         pause/revoke switch. The agent's key can never move funds anywhere else:
///         the only thing it can do is settle valid, merchant-signed invoices through
///         the InvoiceCheckout, which itself only pays the quoted payee the quoted amount.
/// @dev Funds sit in this contract. The owner funds it, sets the rules, and can withdraw
///      or revoke at any time. Every agent payment emits an event: a full audit trail.
contract AgentVault is Ownable {
    using SafeERC20 for IERC20;

    IERC20 public immutable token;
    InvoiceCheckout public immutable checkout;

    address public agent;
    uint256 public perInvoiceCap;
    uint256 public dailyCap;
    bool public paused;

    mapping(address merchant => bool allowed) public merchantAllowed;
    mapping(uint256 day => uint256 spent) public spentOnDay;

    event Funded(address indexed from, uint256 amount);
    event AgentSet(address indexed agent, uint256 perInvoiceCap, uint256 dailyCap);
    event AgentRevoked();
    event MerchantAllowed(address indexed merchant, bool allowed);
    event PausedSet(bool paused);
    event AgentPaid(bytes32 indexed orderId, address indexed agent, address indexed payee, uint256 amount);
    event Withdrawn(address indexed to, uint256 amount);

    error NotAgent();
    error VaultPaused();
    error MerchantNotAllowed(address merchant);
    error OverPerInvoiceCap(uint256 amount, uint256 cap);
    error OverDailyCap(uint256 amount, uint256 spentToday, uint256 cap);
    error ZeroAddress();

    constructor(IERC20 token_, InvoiceCheckout checkout_) Ownable(msg.sender) {
        if (address(token_) == address(0) || address(checkout_) == address(0)) revert ZeroAddress();
        token = token_;
        checkout = checkout_;
    }

    /// @notice Fund the vault (anyone may top it up; only the owner can withdraw).
    function fund(uint256 amount) external {
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit Funded(msg.sender, amount);
    }

    /// @notice Set (or replace) the agent and its limits. Owner only.
    function setAgent(address agent_, uint256 perInvoiceCap_, uint256 dailyCap_) external onlyOwner {
        agent = agent_;
        perInvoiceCap = perInvoiceCap_;
        dailyCap = dailyCap_;
        emit AgentSet(agent_, perInvoiceCap_, dailyCap_);
    }

    /// @notice Revoke the agent immediately. Owner only.
    function revokeAgent() external onlyOwner {
        agent = address(0);
        perInvoiceCap = 0;
        dailyCap = 0;
        emit AgentRevoked();
    }

    /// @notice Allow or block a merchant address for agent payments. Owner only.
    function setMerchantAllowed(address merchant, bool allowed) external onlyOwner {
        merchantAllowed[merchant] = allowed;
        emit MerchantAllowed(merchant, allowed);
    }

    /// @notice Freeze or unfreeze agent payments. Owner only.
    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    /// @notice Withdraw funds back to the owner. Owner only.
    function withdraw(uint256 amount) external onlyOwner {
        token.safeTransfer(owner(), amount);
        emit Withdrawn(owner(), amount);
    }

    /// @notice Pay one invoice as the agent, if every guard passes. The checkout verifies
    ///         the merchant's signed quote, so the funds can only go to the quoted payee
    ///         for exactly the quoted amount.
    function agentPay(InvoiceCheckout.Quote calldata quote, bytes calldata signature) external {
        if (msg.sender != agent) revert NotAgent();
        if (paused) revert VaultPaused();
        if (!merchantAllowed[quote.payee]) revert MerchantNotAllowed(quote.payee);
        if (quote.amount > perInvoiceCap) revert OverPerInvoiceCap(quote.amount, perInvoiceCap);
        uint256 day = block.timestamp / 1 days;
        uint256 spent = spentOnDay[day];
        if (spent + quote.amount > dailyCap) revert OverDailyCap(quote.amount, spent, dailyCap);
        spentOnDay[day] = spent + quote.amount;
        token.forceApprove(address(checkout), quote.amount);
        checkout.pay(quote, signature);
        emit AgentPaid(quote.orderId, msg.sender, quote.payee, quote.amount);
    }

    /// @notice How much the agent has spent in the current UTC day window.
    function spentToday() external view returns (uint256) {
        return spentOnDay[block.timestamp / 1 days];
    }
}
