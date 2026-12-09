/**
 * Sign + submit helpers: turns hosted-MCP builder output into finalized
 * Concordium transactions via @concordium/web-sdk (v12 Transaction builder).
 *
 * Builder output shape - VERIFIED live 2026-12-09 (build_register probe):
 *   { network, contract_address: { index, subindex }, receive_name,
 *     parameter_json, parameter_hex, suggested_energy, sender }
 *
 * Submission = an UpdateContract account transaction with amount 0 CCD,
 * message = Parameter.fromHexString(parameter_hex), energy = suggested_energy
 * (with headroom), signed by the sender account and sent to the testnet node.
 *
 * NOTE on sponsored registration: the programme docs state registry
 * registration runs on sponsored transactions (the registrant pays no CCD).
 * The builder output carries no sponsor block, so this submits sender-paid;
 * on testnet the faucet float makes the fee a non-issue. If a sponsored
 * variant is required, the SDK path is builder.addSponsor(...) +
 * Transaction.sponsor(...) before finalize - a live-check item in RUNBOOK.md.
 */

import {
  AccountAddress,
  CcdAmount,
  ContractAddress,
  DataBlob,
  Energy,
  Parameter,
  ReceiveName,
  Transaction,
  TransactionExpiry,
  type ConcordiumGRPCClient,
  type TransactionHash,
} from "@concordium/web-sdk";
import type { LoadedAccount } from "./accounts.js";

export interface BuilderPayload {
  network?: string;
  contract_address: { index: number; subindex: number };
  receive_name: string;
  parameter_json?: unknown;
  parameter_hex: string;
  suggested_energy?: number;
  sender?: string;
}

export interface SubmitResult {
  txHash: string;
  /** Raw finalized-block summary (events carry the minted token id, etc.). */
  summary: unknown;
}

function expiryIn(minutes: number): TransactionExpiry.Type {
  return TransactionExpiry.fromDate(new Date(Date.now() + minutes * 60_000));
}

async function nextNonce(client: ConcordiumGRPCClient, account: LoadedAccount) {
  const { nonce } = await client.getNextAccountNonce(account.address);
  return nonce;
}

/** Submit one MCP builder payload as a contract-update transaction. */
export async function submitBuilderPayload(
  client: ConcordiumGRPCClient,
  sender: LoadedAccount,
  payload: BuilderPayload,
): Promise<SubmitResult> {
  if (payload.sender && payload.sender !== sender.addressBase58) {
    throw new Error(
      `Builder payload sender ${payload.sender} does not match the loaded "${sender.role}" account ${sender.addressBase58}.`,
    );
  }
  const energy = Energy.create(Math.ceil((payload.suggested_energy ?? 30_000) * 1.5));
  const signable = Transaction.updateContract(
    {
      amount: CcdAmount.fromMicroCcd(0n),
      address: ContractAddress.create(
        BigInt(payload.contract_address.index),
        BigInt(payload.contract_address.subindex),
      ),
      receiveName: ReceiveName.fromString(payload.receive_name),
      message: Parameter.fromHexString(payload.parameter_hex),
    },
    energy,
  )
    .addMetadata({
      sender: sender.address,
      nonce: await nextNonce(client, sender),
      expiry: expiryIn(10),
    })
    .build();
  const finalized = await Transaction.signAndFinalize(signable, sender.signer);
  const txHash: TransactionHash.Type = await client.sendTransaction(finalized);
  const summary = await client.waitForTransactionFinalization(txHash);
  return { txHash: txHash.toString(), summary };
}

/** Submit a RegisterData transaction anchoring `data` (<= 256 bytes) on-chain. */
export async function submitRegisterData(
  client: ConcordiumGRPCClient,
  sender: LoadedAccount,
  data: Uint8Array,
): Promise<SubmitResult> {
  const signable = Transaction.registerData({ data: new DataBlob(data.slice().buffer as ArrayBuffer) })
    .addMetadata({
      sender: sender.address,
      nonce: await nextNonce(client, sender),
      expiry: expiryIn(10),
    })
    .build();
  const finalized = await Transaction.signAndFinalize(signable, sender.signer);
  const txHash: TransactionHash.Type = await client.sendTransaction(finalized);
  const summary = await client.waitForTransactionFinalization(txHash);
  return { txHash: txHash.toString(), summary };
}

/** Submit a plain CCD transfer (used by the x402 fallback rail in x402.ts). */
export async function submitTransfer(
  client: ConcordiumGRPCClient,
  sender: LoadedAccount,
  toBase58: string,
  amountMicroCcd: bigint,
): Promise<SubmitResult> {
  const signable = Transaction.transfer({
    amount: CcdAmount.fromMicroCcd(amountMicroCcd),
    toAddress: AccountAddress.fromBase58(toBase58),
  })
    .addMetadata({
      sender: sender.address,
      nonce: await nextNonce(client, sender),
      expiry: expiryIn(10),
    })
    .build();
  const finalized = await Transaction.signAndFinalize(signable, sender.signer);
  const txHash: TransactionHash.Type = await client.sendTransaction(finalized);
  const summary = await client.waitForTransactionFinalization(txHash);
  return { txHash: txHash.toString(), summary };
}
