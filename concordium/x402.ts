/**
 * x402 payments on Concordium testnet - PORT-PLAN Day 4 (HIGHEST RISK LEG).
 *
 * Target design (VERIFIED from the x402 SDK listings + reference impl):
 *   - `@x402/concordium` is part of the official x402 TypeScript SDK; the
 *     Concordium "exact" scheme uses native CCD (6 decimals) on testnet
 *     CAIP-2 `ccd:4221332d34e1694168c2a0c0b3fd0f27`.
 *   - Flow: seller answers 402 + PAYMENT-REQUIRED -> client signs a partially
 *     signed V1 sponsored transaction (sender signs, sponsor slot empty) ->
 *     retry with PAYMENT-SIGNATURE -> facilitator verifies, co-signs as
 *     sponsor, submits -> 200 + PAYMENT-RESPONSE.
 *   - The public https://x402.org/facilitator does NOT serve Concordium, so
 *     the facilitator role is self-hosted with our sponsor account.
 *
 * STATUS: WIRED AND VERIFIED LIVE on testnet 2026-12-09 with
 * @x402/concordium@2.33.0 - client `ExactConcordiumScheme`
 * (@x402/concordium/exact/client) signs a partially-signed V1 sponsored
 * transaction; the self-hosted facilitator `ExactConcordiumScheme`
 * (@x402/concordium/exact/facilitator) verifies it against the 9 spec rules,
 * co-signs as sponsor (our sponsor account) and settles to finalization.
 * First live settlement: tx b41038c6a446ae63214dd096d1d8ffbdbec14956648832c
 * bb0d1e203a839a741 (0.1 CCD, agent -> merchant, sponsor-paid fees).
 *
 * FALLBACK (PORT-PLAN section 6.2) - IMPLEMENTED: if the facilitator fights
 * back, descope to a sponsored-style CCD payment that keeps the 402
 * challenge/response shape: the client asks the seller for a challenge,
 * enforces spend-policy.ts, pays by plain CCD transfer from the agent
 * account to the merchant account (submit.ts submitTransfer), then retries
 * the call presenting the tx hash as the payment receipt. This still demos
 * "agent pays per call in CCD, inside caps, receipt on CCDExplorer".
 */

import type { ConcordiumGRPCClient } from "@concordium/web-sdk";
import { ExactConcordiumScheme as X402ClientScheme } from "@x402/concordium/exact/client";
import { ExactConcordiumScheme as X402FacilitatorScheme } from "@x402/concordium/exact/facilitator";
import { toConcordiumFacilitatorSigner } from "@x402/concordium";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import type { LoadedAccount } from "./accounts.js";
import { submitTransfer } from "./submit.js";
import { SpendPolicyEnforcer } from "./spend-policy.js";
import { CCD_TESTNET_CAIP2, EXPLORER_BASE, TESTNET_GRPC } from "./config.js";

export interface PaymentChallenge {
  scheme: "exact";
  network: string; // CAIP-2
  /** Price of the call in microCCD. */
  amountMicroCcd: bigint;
  /** Concordium account to pay (the merchant's agentWallet). */
  payTo: string;
  resource: string;
}

export interface PaymentReceipt {
  mode: "x402" | "fallback-transfer";
  txHash: string;
  explorerUrl: string;
  amountMicroCcd: bigint;
  payTo: string;
}

/**
 * The real @x402/concordium path (verified live 2026-12-09): the agent signs
 * a partially-signed V1 sponsored transaction for the challenge amount; the
 * self-hosted facilitator (sponsor account) verifies it against the spec
 * rules, co-signs as sponsor, submits and waits for finalization. The spend
 * policy is enforced before signing and recorded after settlement.
 */
export async function payWithX402(
  challenge: PaymentChallenge,
  agent: LoadedAccount,
  sponsor: LoadedAccount,
  policy: SpendPolicyEnforcer,
): Promise<PaymentReceipt> {
  if (challenge.network !== CCD_TESTNET_CAIP2) {
    throw new Error(`unsupported x402 network ${challenge.network} (expected ${CCD_TESTNET_CAIP2})`);
  }
  const decision = policy.check(challenge.amountMicroCcd);
  if (!decision.allowed) {
    throw new Error(`spend policy refused the payment: ${decision.reason}`);
  }
  const requirements: PaymentRequirements = {
    scheme: "exact",
    network: CCD_TESTNET_CAIP2,
    asset: "CCD",
    amount: challenge.amountMicroCcd.toString(),
    payTo: challenge.payTo,
    maxTimeoutSeconds: 600,
    extra: { feePayer: sponsor.addressBase58 },
  };
  const client = new X402ClientScheme(
    { accountAddress: agent.address, signer: agent.signer },
    { grpcUrl: `${TESTNET_GRPC.address}:${TESTNET_GRPC.port}`, useTls: true },
  );
  const partial = await client.createPaymentPayload(2, requirements);
  const payload: PaymentPayload = {
    x402Version: 2,
    accepted: requirements,
    payload: partial.payload as Record<string, unknown>,
  };
  const facilitator = new X402FacilitatorScheme({
    signer: toConcordiumFacilitatorSigner(sponsor.addressBase58, sponsor.signer, {
      host: TESTNET_GRPC.address,
      port: TESTNET_GRPC.port,
      useTls: true,
      network: CCD_TESTNET_CAIP2,
    }),
  });
  const verify = await facilitator.verify(payload, requirements);
  if (!verify.isValid) {
    throw new Error(`x402 facilitator rejected the payment: ${verify.invalidReason ?? "unknown"} ${verify.invalidMessage ?? ""}`.trim());
  }
  const settle = await facilitator.settle(payload, requirements);
  if (!settle.success) {
    throw new Error(`x402 settlement failed: ${settle.errorReason ?? "unknown"} ${settle.errorMessage ?? ""}`.trim());
  }
  policy.record(challenge.amountMicroCcd);
  return {
    mode: "x402",
    txHash: settle.transaction,
    explorerUrl: `${EXPLORER_BASE}/transactions/${settle.transaction}`,
    amountMicroCcd: challenge.amountMicroCcd,
    payTo: challenge.payTo,
  };
}

/**
 * Fallback rail (PORT-PLAN 6.2): policy-checked plain CCD transfer keeping
 * the 402 shape - the caller treats the returned receipt like an x402
 * PAYMENT-RESPONSE and retries the paid call with it.
 */
export async function payWithFallback(
  client: ConcordiumGRPCClient,
  agent: LoadedAccount,
  policy: SpendPolicyEnforcer,
  challenge: PaymentChallenge,
): Promise<PaymentReceipt> {
  if (challenge.network !== CCD_TESTNET_CAIP2) {
    throw new Error(`unsupported x402 network ${challenge.network} (expected ${CCD_TESTNET_CAIP2})`);
  }
  const decision = policy.check(challenge.amountMicroCcd);
  if (!decision.allowed) {
    throw new Error(`spend policy refused the payment: ${decision.reason}`);
  }
  const res = await submitTransfer(client, agent, challenge.payTo, challenge.amountMicroCcd);
  policy.record(challenge.amountMicroCcd);
  return {
    mode: "fallback-transfer",
    txHash: res.txHash,
    explorerUrl: `${EXPLORER_BASE}/transactions/${res.txHash}`,
    amountMicroCcd: challenge.amountMicroCcd,
    payTo: challenge.payTo,
  };
}
