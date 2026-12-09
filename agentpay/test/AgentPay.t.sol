// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PayeeRegistry} from "../src/PayeeRegistry.sol";
import {InvoiceCheckout} from "../src/InvoiceCheckout.sol";
import {AgentVault} from "../src/AgentVault.sol";
import {MockUSD8} from "../src/MockUSD8.sol";

contract AgentPayBase is Test {
    MockUSD8 internal token;
    InvoiceCheckout internal checkout;

    uint256 internal merchantKey = 0xA11CE;
    uint256 internal payerKey = 0xB0B;
    address internal merchant;
    address internal payer;

    function setUp() public virtual {
        token = new MockUSD8();
        checkout = new InvoiceCheckout(IERC20(address(token)));
        merchant = vm.addr(merchantKey);
        payer = vm.addr(payerKey);
        token.mint(payer, 1_000_000); // 1.00 tUSD8 (6 decimals scale used loosely in tests)
        token.mint(merchant, 0);
    }

    function makeQuote(bytes32 orderId, uint256 amount, uint64 expiry)
        internal
        view
        returns (InvoiceCheckout.Quote memory)
    {
        return InvoiceCheckout.Quote({
            orderId: orderId, payee: merchant, amount: amount, expiry: expiry, salt: bytes32(uint256(1))
        });
    }

    function signQuote(InvoiceCheckout.Quote memory quote, uint256 key) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, checkout.quoteDigest(quote));
        return abi.encodePacked(r, s, v);
    }
}

contract PayeeRegistryTest is Test {
    PayeeRegistry internal registry;
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    function setUp() public {
        registry = new PayeeRegistry();
    }

    function test_registerAndResolve() public {
        vm.prank(alice);
        registry.registerName("alice.eth-pay");
        assertEq(registry.resolve("alice.eth-pay"), alice);
        assertEq(registry.nameOf(alice), "alice.eth-pay");
    }

    function test_duplicateNameReverts() public {
        vm.prank(alice);
        registry.registerName("shop-1");
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(PayeeRegistry.NameTaken.selector, "shop-1"));
        registry.registerName("shop-1");
    }

    function test_invalidNamesRevert() public {
        vm.prank(alice);
        vm.expectRevert(PayeeRegistry.InvalidName.selector);
        registry.registerName("AB"); // uppercase + too short
        vm.expectRevert(PayeeRegistry.InvalidName.selector);
        registry.registerName("has space");
    }

    function test_transferName() public {
        vm.prank(alice);
        registry.registerName("alice.eth-pay");
        vm.prank(alice);
        registry.transferName(bob);
        assertEq(registry.resolve("alice.eth-pay"), bob);
        assertEq(registry.nameOf(alice), "");
        assertEq(registry.nameOf(bob), "alice.eth-pay");
    }

    function test_secondNameReleasesFirst() public {
        vm.prank(alice);
        registry.registerName("first-name");
        vm.prank(alice);
        registry.registerName("second-name");
        assertEq(registry.resolve("first-name"), address(0));
        assertEq(registry.resolve("second-name"), alice);
    }
}

contract InvoiceCheckoutTest is AgentPayBase {
    function test_payHappyPath() public {
        InvoiceCheckout.Quote memory q = makeQuote(keccak256("order-1"), 250_000, uint64(block.timestamp + 1 days));
        bytes memory sig = signQuote(q, merchantKey);
        vm.prank(payer);
        token.approve(address(checkout), q.amount);
        vm.prank(payer);
        checkout.pay(q, sig);
        assertEq(token.balanceOf(merchant), 250_000);
        assertTrue(checkout.isPaid(q.orderId));
        InvoiceCheckout.Payment memory p = checkout.paymentOf(q.orderId);
        assertEq(p.payer, payer);
        assertEq(p.payee, merchant);
        assertEq(p.amount, 250_000);
    }

    function test_payTamperedAmountReverts() public {
        InvoiceCheckout.Quote memory q = makeQuote(keccak256("order-2"), 250_000, uint64(block.timestamp + 1 days));
        bytes memory sig = signQuote(q, merchantKey);
        q.amount = 1; // attacker tries to pay 0.000001 and mark the order paid (the kit flaw)
        vm.prank(payer);
        token.approve(address(checkout), 1);
        vm.expectRevert(InvoiceCheckout.BadQuoteSignature.selector);
        vm.prank(payer);
        checkout.pay(q, sig);
    }

    function test_payWrongSignerReverts() public {
        InvoiceCheckout.Quote memory q = makeQuote(keccak256("order-3"), 100, uint64(block.timestamp + 1 days));
        bytes memory sig = signQuote(q, payerKey); // signed by payer, not the payee
        vm.prank(payer);
        token.approve(address(checkout), 100);
        vm.expectRevert(InvoiceCheckout.BadQuoteSignature.selector);
        vm.prank(payer);
        checkout.pay(q, sig);
    }

    function test_payExpiredReverts() public {
        InvoiceCheckout.Quote memory q = makeQuote(keccak256("order-4"), 100, uint64(block.timestamp + 1 hours));
        bytes memory sig = signQuote(q, merchantKey);
        vm.warp(block.timestamp + 2 hours);
        vm.prank(payer);
        token.approve(address(checkout), 100);
        vm.expectRevert(
            abi.encodeWithSelector(InvoiceCheckout.QuoteExpired.selector, q.orderId, q.expiry)
        );
        vm.prank(payer);
        checkout.pay(q, sig);
    }

    function test_doublePayReverts() public {
        InvoiceCheckout.Quote memory q = makeQuote(keccak256("order-5"), 100, uint64(block.timestamp + 1 days));
        bytes memory sig = signQuote(q, merchantKey);
        vm.startPrank(payer);
        token.approve(address(checkout), 200);
        checkout.pay(q, sig);
        vm.expectRevert(abi.encodeWithSelector(InvoiceCheckout.AlreadyPaid.selector, q.orderId));
        checkout.pay(q, sig);
        vm.stopPrank();
    }

    function test_payWithAuthorizationHappyPath() public {
        InvoiceCheckout.Quote memory q = makeQuote(keccak256("order-6"), 400_000, uint64(block.timestamp + 1 days));
        bytes memory sig = signQuote(q, merchantKey);
        bytes32 nonce = checkout.authorizationNonce(q.orderId);
        uint256 validAfter = 0;
        uint256 validBefore = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(
            abi.encode(
                token.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(),
                payer,
                address(checkout),
                q.amount,
                validAfter,
                validBefore,
                nonce
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(payerKey, digest);
        // A relayer (any third party) submits; the payer signs nothing on-chain.
        address relayer = makeAddr("relayer");
        vm.prank(relayer);
        checkout.payWithAuthorization(q, sig, payer, validAfter, validBefore, v, r, s);
        assertEq(token.balanceOf(merchant), 400_000);
        assertTrue(checkout.isPaid(q.orderId));
        assertEq(checkout.paymentOf(q.orderId).payer, payer);
    }

    function test_announceInvoice() public {
        InvoiceCheckout.Quote memory q = makeQuote(keccak256("order-7"), 100, uint64(block.timestamp + 1 days));
        bytes memory sig = signQuote(q, merchantKey);
        vm.expectEmit(true, true, false, true);
        emit InvoiceCheckout.InvoiceAnnounced(q.orderId, merchant, 100, q.expiry);
        checkout.announceInvoice(q, sig);
        assertFalse(checkout.isPaid(q.orderId));
    }
}

contract AgentVaultTest is AgentPayBase {
    AgentVault internal vault;
    address internal agent;

    function setUp() public override {
        super.setUp();
        agent = makeAddr("agent");
        // The vault's owner is this test contract (it deploys the vault), so all
        // owner calls below are made directly, without prank.
        vault = new AgentVault(IERC20(address(token)), checkout);
    }

    // The vault above is owned by this test contract (msg.sender at construction).
    // All owner calls below are made directly (no prank) for that reason.

    function _fundAndArm(uint256 fundAmount, uint256 perCap, uint256 dailyCap) internal {
        token.mint(address(this), fundAmount);
        token.approve(address(vault), fundAmount);
        vault.fund(fundAmount);
        vault.setAgent(agent, perCap, dailyCap);
        vault.setMerchantAllowed(merchant, true);
    }

    function test_agentPayHappyPath() public {
        _fundAndArm(500_000, 300_000, 400_000);
        InvoiceCheckout.Quote memory q = makeQuote(keccak256("v-1"), 250_000, uint64(block.timestamp + 1 days));
        bytes memory sig = signQuote(q, merchantKey);
        vm.prank(agent);
        vault.agentPay(q, sig);
        assertEq(token.balanceOf(merchant), 250_000);
        assertEq(vault.spentToday(), 250_000);
        assertTrue(checkout.isPaid(q.orderId));
    }

    function test_agentPayNotAgentReverts() public {
        _fundAndArm(500_000, 300_000, 400_000);
        InvoiceCheckout.Quote memory q = makeQuote(keccak256("v-2"), 100, uint64(block.timestamp + 1 days));
        bytes memory sig = signQuote(q, merchantKey);
        vm.prank(payer);
        vm.expectRevert(AgentVault.NotAgent.selector);
        vault.agentPay(q, sig);
    }

    function test_agentPayMerchantNotAllowedReverts() public {
        _fundAndArm(500_000, 300_000, 400_000);
        vault.setMerchantAllowed(merchant, false);
        InvoiceCheckout.Quote memory q = makeQuote(keccak256("v-3"), 100, uint64(block.timestamp + 1 days));
        bytes memory sig = signQuote(q, merchantKey);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentVault.MerchantNotAllowed.selector, merchant));
        vault.agentPay(q, sig);
    }

    function test_agentPayOverPerInvoiceCapReverts() public {
        _fundAndArm(500_000, 100_000, 400_000);
        InvoiceCheckout.Quote memory q = makeQuote(keccak256("v-4"), 250_000, uint64(block.timestamp + 1 days));
        bytes memory sig = signQuote(q, merchantKey);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentVault.OverPerInvoiceCap.selector, 250_000, 100_000));
        vault.agentPay(q, sig);
    }

    function test_agentPayDailyCapAccumulates() public {
        _fundAndArm(900_000, 300_000, 400_000);
        InvoiceCheckout.Quote memory q1 = makeQuote(keccak256("v-5a"), 250_000, uint64(block.timestamp + 1 days));
        InvoiceCheckout.Quote memory q2 = makeQuote(keccak256("v-5b"), 250_000, uint64(block.timestamp + 1 days));
        q2.salt = bytes32(uint256(2));
        bytes memory sig1 = signQuote(q1, merchantKey);
        bytes memory sig2 = signQuote(q2, merchantKey);
        vm.prank(agent);
        vault.agentPay(q1, sig1);
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(AgentVault.OverDailyCap.selector, 250_000, 250_000, 400_000)
        );
        vault.agentPay(q2, sig2);
    }

    function test_agentPayPausedReverts() public {
        _fundAndArm(500_000, 300_000, 400_000);
        vault.setPaused(true);
        InvoiceCheckout.Quote memory q = makeQuote(keccak256("v-6"), 100, uint64(block.timestamp + 1 days));
        bytes memory sig = signQuote(q, merchantKey);
        vm.prank(agent);
        vm.expectRevert(AgentVault.VaultPaused.selector);
        vault.agentPay(q, sig);
    }

    function test_revokeStopsAgent() public {
        _fundAndArm(500_000, 300_000, 400_000);
        vault.revokeAgent();
        InvoiceCheckout.Quote memory q = makeQuote(keccak256("v-7"), 100, uint64(block.timestamp + 1 days));
        bytes memory sig = signQuote(q, merchantKey);
        vm.prank(agent);
        vm.expectRevert(AgentVault.NotAgent.selector);
        vault.agentPay(q, sig);
    }

    function test_ownerWithdraw() public {
        _fundAndArm(500_000, 300_000, 400_000);
        uint256 before = token.balanceOf(address(this));
        vault.withdraw(200_000);
        assertEq(token.balanceOf(address(this)), before + 200_000);
    }
}
