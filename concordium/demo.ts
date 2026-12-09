/**
 * AgentPay demo rehearsal - PORT-PLAN section 3, Concordium legs end-to-end.
 *
 *   1. The merchant issues an invoice (data object; the signed EIP-712 quote
 *      itself lives on the Aevum side - agentpay/agent/make-quote.ts).
 *   2. The agent verifies the merchant counterparty in CIS-8004:
 *      Active + Concordium badge valid + card hash matches the on-chain
 *      anchor (verify-counterparty.ts). No badge, no payment.
 *   3. The agent pays the merchant's invoice-issuance fee over x402 on
 *      Concordium testnet (@x402/concordium exact scheme, self-hosted
 *      facilitator, sponsor-paid fees, spend-policy enforced).
 *   4. The Aevum settlement leg (AgentVault) runs in the Aevum project env;
 *      see agentpay/agent/agent.ts. This script prints its status line.
 *   5. Every decision is appended to the hash-chained audit log and the head
 *      is anchored on-chain via RegisterData; the chain is re-verified
 *      against the anchor.
 *   6. Kill switch: the merchant agent's owner revokes it in CIS-8004; the
 *      next verification FAILS and the flow refuses to pay. (Only the demo
 *      merchant agent is revoked - never the main AgentPay agent, 2052.)
 *
 * Usage: CCD_KEYS_DIR=./keys npx tsx demo.ts [--skip-revoke]
 */

import { loadAccount, makeClient } from "./accounts.js";
import { verifyByTokenId } from "./verify-counterparty.js";
import { payWithX402, type PaymentChallenge } from "./x402.js";
import { SpendPolicyEnforcer, DEMO_POLICY } from "./spend-policy.js";
import { appendEntry, anchorLogHead, verifyAgainstAnchor } from "./audit.js";
import { callTool } from "./mcp-client.js";
import { submitBuilderPayload, type BuilderPayload } from "./submit.js";
import { CCD_TESTNET_CAIP2, CONCORDIUM_NETWORK, EXPLORER_BASE } from "./config.js";

const MERCHANT_TOKEN_ID = process.env.DEMO_MERCHANT_TOKEN_ID ?? "2054";
const skipRevoke = process.argv.includes("--skip-revoke");

const agent = loadAccount("agent");
const sponsor = loadAccount("sponsor");
const merchant = loadAccount("merchant");
const client = makeClient();
const policy = new SpendPolicyEnforcer(DEMO_POLICY);

console.log("=== AgentPay demo rehearsal (Concordium legs) ===");

// -- Step 1: the merchant's invoice -----------------------------------------
const invoice = {
  id: `INV-${Date.now()}`,
  merchantTokenId: MERCHANT_TOKEN_ID,
  service: "verified invoice issuance",
  issuanceFeeMicroCcd: "100000", // 0.1 CCD
  settlement: "0.5 tUSD8 on Aevum via AgentVault (separate leg)",
};
console.log("\n[1] Invoice issued by the merchant:", JSON.stringify(invoice));

// -- Step 2: counterparty verification (badge gate) --------------------------
console.log("\n[2] Verifying the merchant in CIS-8004 (badge gate)...");
const verdict = await verifyByTokenId(MERCHANT_TOKEN_ID);
appendEntry("badge_check", {
  tokenId: MERCHANT_TOKEN_ID,
  ok: verdict.ok,
  badge: verdict.badge ?? null,
  context: "demo step 2 - pre-payment counterparty check",
});
console.log(`    ok=${verdict.ok} badge=${verdict.badge} agentWallet=${verdict.agentWallet}`);
if (!verdict.ok || !verdict.agentWallet) {
  throw new Error(`counterparty check failed (${verdict.reason ?? "unknown"}) - refusing to pay`);
}

// -- Step 3: x402 payment -----------------------------------------------------
console.log("\n[3] Paying the issuance fee over x402 (Concordium testnet)...");
const challenge: PaymentChallenge = {
  scheme: "exact",
  network: CCD_TESTNET_CAIP2,
  amountMicroCcd: BigInt(invoice.issuanceFeeMicroCcd),
  payTo: verdict.agentWallet,
  resource: `agentpay://invoice-issuance/${invoice.id}`,
};
const receipt = await payWithX402(challenge, agent, sponsor, policy);
appendEntry("x402_payment", {
  mode: receipt.mode,
  txHash: receipt.txHash,
  amountMicroCcd: receipt.amountMicroCcd.toString(),
  payTo: receipt.payTo,
  invoice: invoice.id,
  context: "demo step 3",
});
console.log(`    mode=${receipt.mode} tx=${receipt.txHash}`);
console.log(`    ${receipt.explorerUrl}`);

// -- Step 4: Aevum settlement leg (external) ----------------------------------
console.log("\n[4] Aevum settlement leg: AgentVault invoice settlement runs in the");
console.log("    Aevum env (agentpay/agent/agent.ts). Probed separately - see report.");

// -- Step 5: audit anchor + verify --------------------------------------------
console.log("\n[5] Anchoring the audit log head (RegisterData, sponsor pays)...");
const anchor1 = await anchorLogHead(client, sponsor);
console.log(`    anchor tx ${anchor1.txHash} (${anchor1.entryCount} entries)`);
console.log(`    ${EXPLORER_BASE}/transactions/${anchor1.txHash}`);

// -- Step 6: kill switch --------------------------------------------------------
if (!skipRevoke) {
  console.log(`\n[6] Kill switch: merchant revokes its own agent (token ${MERCHANT_TOKEN_ID})...`);
  const payload = await callTool<BuilderPayload>("build_revoke", {
    network: CONCORDIUM_NETWORK,
    token_id: MERCHANT_TOKEN_ID,
    reason: "Owner kill switch (AgentPay demo)",
    sender: merchant.addressBase58,
  });
  const res = await submitBuilderPayload(client, merchant, payload);
  console.log(`    revoke tx ${res.txHash}`);
  console.log(`    ${EXPLORER_BASE}/transactions/${res.txHash}`);
  const after = await verifyByTokenId(MERCHANT_TOKEN_ID);
  appendEntry("revoke_observed", {
    tokenId: MERCHANT_TOKEN_ID,
    revokeTx: res.txHash,
    verificationAfterRevokeOk: after.ok,
    reason: after.reason ?? null,
    context: "demo step 6 - payment would now be refused at the badge gate",
  });
  console.log(`    verification after revoke: ok=${after.ok} (${after.reason ?? "no reason"})`);
  if (after.ok) throw new Error("kill switch FAILED: revoked agent still verifies");
  const anchor2 = await anchorLogHead(client, sponsor);
  console.log(`    re-anchored: ${anchor2.txHash} (${anchor2.entryCount} entries)`);
}

const check = verifyAgainstAnchor();
console.log(`\nAudit chain verify: ok=${check.ok} entries=${check.entries} head=${check.headHash}`);
if (!check.ok) throw new Error(`audit verification failed: ${check.reason}`);
console.log("\n=== Rehearsal complete ===");
