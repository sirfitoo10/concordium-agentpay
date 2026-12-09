// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @notice EIP-3009 (USDC-style) signed transfers. tUSD8 on Aevum implements this.
interface IERC3009 {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

/// @title InvoiceCheckout
/// @notice Invoice payments in tUSD8 on Aevum where the price can never be faked:
///         every invoice is a quote signed by the payee (EIP-712), binding the order id,
///         the amount, the payee and an expiry. The contract only ever moves exactly the
///         quoted amount to exactly the quoted payee, exactly once.
/// @dev Why: the starter kit's Checkout lets anyone pay any amount for any order
///      (`pay(orderId, 1)` marks an order paid for 0.000001 tUSD8 and can front-run the
///      real buyer). Here the amount and payee come from the merchant's own signature,
///      so a payment that does not match the quote cannot exist.
///      Two ways to pay, same as the kit:
///      1. `pay`: the payer approves this contract, then calls `pay` (payer pays gas).
///      2. `payWithAuthorization`: the payer signs an EIP-3009 authorization off-chain and
///         anyone (a relayer) submits it. The payer needs no native gas.
contract InvoiceCheckout is EIP712 {
    using SafeERC20 for IERC20;

    struct Quote {
        bytes32 orderId;
        address payee;
        uint256 amount;
        uint64 expiry;
        bytes32 salt;
    }

    struct Payment {
        address payer;
        address payee;
        uint256 amount;
        uint64 paidAt;
    }

    bytes32 public constant QUOTE_TYPEHASH =
        keccak256("Quote(bytes32 orderId,address payee,uint256 amount,uint64 expiry,bytes32 salt)");

    IERC20 public immutable token;

    mapping(bytes32 orderId => Payment) private _payments;

    event InvoiceAnnounced(bytes32 indexed orderId, address indexed payee, uint256 amount, uint64 expiry);
    event Paid(bytes32 indexed orderId, address indexed payer, address indexed payee, uint256 amount);

    error AlreadyPaid(bytes32 orderId);
    error BadQuoteSignature();
    error QuoteExpired(bytes32 orderId, uint64 expiry);
    error ZeroAmount();
    error ZeroAddress();

    constructor(IERC20 token_) EIP712("AgentPay", "1") {
        if (address(token_) == address(0)) revert ZeroAddress();
        token = token_;
    }

    /// @notice Verify a quote and announce the invoice on-chain (no funds move), so
    ///         wallets and indexers can discover it before it is paid.
    function announceInvoice(Quote calldata quote, bytes calldata signature) external {
        _verifyQuote(quote, signature);
        emit InvoiceAnnounced(quote.orderId, quote.payee, quote.amount, quote.expiry);
    }

    /// @notice Pay an invoice with tokens you have approved to this contract.
    function pay(Quote calldata quote, bytes calldata signature) external {
        _verifyQuote(quote, signature);
        _checkPayable(quote);
        _record(quote, msg.sender);
        token.safeTransferFrom(msg.sender, quote.payee, quote.amount);
    }

    /// @notice Pay an invoice with an EIP-3009 `ReceiveWithAuthorization` signed by `from`.
    /// @dev The signed nonce must be `authorizationNonce(orderId)`, tying the signature to
    ///      this order (kit pattern), and `to` in the signed message must be this contract,
    ///      so the authorization can only ever settle this invoice.
    function payWithAuthorization(
        Quote calldata quote,
        bytes calldata signature,
        address from,
        uint256 validAfter,
        uint256 validBefore,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external {
        _verifyQuote(quote, signature);
        _checkPayable(quote);
        _record(quote, from);
        _pullWithAuthorization(quote, from, validAfter, validBefore, v, r, s);
        token.safeTransfer(quote.payee, quote.amount);
    }

    function _pullWithAuthorization(
        Quote calldata quote,
        address from,
        uint256 validAfter,
        uint256 validBefore,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) private {
        IERC3009(address(token)).receiveWithAuthorization(
            from, address(this), quote.amount, validAfter, validBefore, authorizationNonce(quote.orderId), v, r, s
        );
    }

    /// @notice The EIP-3009 nonce a payer must sign to pay `orderId` through this contract.
    function authorizationNonce(bytes32 orderId) public view returns (bytes32) {
        return keccak256(abi.encode(address(this), orderId));
    }

    /// @notice The EIP-712 digest a payee signs to issue a quote.
    function quoteDigest(Quote calldata quote) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(QUOTE_TYPEHASH, quote.orderId, quote.payee, quote.amount, quote.expiry, quote.salt)
        );
        return _hashTypedDataV4(structHash);
    }

    function paymentOf(bytes32 orderId) external view returns (Payment memory) {
        return _payments[orderId];
    }

    function isPaid(bytes32 orderId) external view returns (bool) {
        return _payments[orderId].payer != address(0);
    }

    function _verifyQuote(Quote calldata quote, bytes calldata signature) private view {
        if (quote.amount == 0) revert ZeroAmount();
        if (quote.payee == address(0)) revert ZeroAddress();
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(quoteDigest(quote), signature);
        if (err != ECDSA.RecoverError.NoError || recovered != quote.payee) revert BadQuoteSignature();
    }

    function _checkPayable(Quote calldata quote) private view {
        if (block.timestamp > quote.expiry) revert QuoteExpired(quote.orderId, quote.expiry);
        if (_payments[quote.orderId].payer != address(0)) revert AlreadyPaid(quote.orderId);
    }

    function _record(Quote calldata quote, address payer) private {
        _payments[quote.orderId] =
            Payment({payer: payer, payee: quote.payee, amount: quote.amount, paidAt: uint64(block.timestamp)});
        emit Paid(quote.orderId, payer, quote.payee, quote.amount);
    }
}
