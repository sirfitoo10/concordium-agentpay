/**
 * CIS-8004 agent registration + CIS-8 binding - PORT-PLAN Days 2-3.
 *
 * All payloads are built by the hosted Agent Registry MCP service
 * (https://agent-registry-mcp.concordium.com); the service holds no keys.
 * This script signs + submits what it builds with the Web SDK, using the
 * account keys in CCD_KEYS_DIR (see accounts.ts). Tool argument schemas and
 * the builder output shape were VERIFIED live on 2026-12-09.
 *
 * Flow:
 *   1. build-card    build_agent_card -> canonical Agent Card JSON + SHA-256.
 *                    Host the printed card at AGENT_CARD_URI (repo / Pages).
 *   2. register      build_register -> submit (owner). Mints the CIS-2 agent
 *                    token; the token id is read back from the finalized tx
 *                    events (fallback: agents_by_owner).
 *   3. set-wallet    set_agent_wallet_canonical_bytes + build_set_agent_wallet
 *                    -> sets the reserved `agentWallet` metadata to the agent
 *                    account (payment wallet from agent-card.json).
 *   4. badge         build_agent_badge (with token_id) -> re-host the merged
 *                    card -> build_set_agent_uri -> submit. Pins the badge.
 *   5. cis8-bytes    build_cis8_canonical_bytes -> prints the exact bytes the
 *                    agent's AEVUM key must sign (ethereum-personal-sign).
 *                    Sign them in the Aevum project env - the EVM key never
 *                    enters this repo.
 *   6. cis8-register build_cis8_register (with the EVM signature) -> submit,
 *                    then build_set_external_reference attaches the binding
 *                    to the agent.
 *   7. revoke        build_revoke -> submit (owner). The Day-6 kill-switch
 *                    demo: after this, verify-counterparty.ts must refuse.
 *
 * Usage (from this directory):
 *   CCD_KEYS_DIR=./keys AGENT_CARD_URI=https://.../agent-card.json \
 *     npx tsx register.ts <build-card|register|set-wallet|badge|cis8-bytes|cis8-register|revoke> [args]
 * Every subcommand accepts --dry-run (build payloads, print them, submit
 * nothing). Token id comes from --token-id N or AGENT_TOKEN_ID.
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getSignature } from "@concordium/web-sdk";
import { callTool } from "./mcp-client.js";
import { loadAccount, makeClient, type LoadedAccount } from "./accounts.js";
import { submitBuilderPayload, type BuilderPayload } from "./submit.js";
import {
  AEVUM_AGENT_ADDRESS,
  AEVUM_NAMESPACE,
  CIS8004_TESTNET,
  CIS8_TESTNET,
  CONCORDIUM_NETWORK,
  EXPLORER_BASE,
} from "./config.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DRY_RUN = process.argv.includes("--dry-run");

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function tokenId(): string {
  const id = argValue("--token-id") ?? process.env.AGENT_TOKEN_ID;
  if (!id) throw new Error("Missing token id: pass --token-id N or set AGENT_TOKEN_ID.");
  return id;
}

function cardUri(): string {
  const uri = process.env.AGENT_CARD_URI;
  if (!uri) throw new Error("AGENT_CARD_URI is not set (public URL where the Agent Card JSON is hosted).");
  return uri;
}

function explorerTx(txHash: string): string {
  return `${EXPLORER_BASE}/transactions/${txHash}`;
}

/** secp256k1 uncompressed (04||x||y) -> compressed (02/03||x) hex. */
export function compressedPubkeyHex(uncompressedHex: string): string {
  const hex = uncompressedHex.toLowerCase();
  if (!hex.startsWith("04") || hex.length !== 130) return uncompressedHex;
  const x = hex.slice(2, 66);
  const yLast = parseInt(hex.slice(-2), 16);
  return (yLast % 2 === 0 ? "02" : "03") + x;
}

interface ContractInfo {
  cis8004_contract: { index: number; subindex: number };
  cis8_contract: { index: number; subindex: number };
  explorer_base?: string;
  [key: string]: unknown;
}

export async function getContractInfo(): Promise<ContractInfo> {
  try {
    return await callTool<ContractInfo>("contract_info", { network: CONCORDIUM_NETWORK });
  } catch {
    // Fallback to the values verified live on 2026-12-09.
    return {
      cis8004_contract: { ...CIS8004_TESTNET },
      cis8_contract: { ...CIS8_TESTNET },
      explorer_base: EXPLORER_BASE,
    };
  }
}

/** Extract the minted token id from a finalized register-tx summary's events. */
function tokenIdFromSummary(summary: unknown): string | undefined {
  const text = JSON.stringify(summary, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  // CIS-2 mint events carry the token id; the registry also emits the token
  // address. Defensive scan - the exact event shape is a first-run check.
  const m = text.match(/"tokenId"\s*:\s*"([0-9a-fA-F]+)"/) ?? text.match(/token_id["']?\s*[:=]\s*"?(\d+)"?/);
  if (!m) return undefined;
  const raw = m[1];
  return /^[0-9]+$/.test(raw) ? raw : String(parseInt(raw, 16));
}

async function tokenIdForOwner(owner: LoadedAccount): Promise<string> {
  const agents = await callTool<unknown>("agents_by_owner", {
    network: CONCORDIUM_NETWORK,
    owner_account: owner.addressBase58,
  });
  const text = JSON.stringify(agents);
  const m = text.match(/"token_id"\s*:\s*"?(\d+)"?/) ?? text.match(/"tokenId"\s*:\s*"?(\d+)"?/);
  if (!m) {
    throw new Error(
      "Could not determine the minted token id from the tx summary or agents_by_owner. " +
        `Raw agents_by_owner response: ${text.slice(0, 500)}`,
    );
  }
  return m[1];
}

async function badgeTokenAddress(id: string): Promise<string> {
  const info = await getContractInfo();
  const res = await callTool<{ token_address?: string }>("token_address", {
    contract_index: info.cis8004_contract.index,
    contract_subindex: info.cis8004_contract.subindex,
    token_id: id,
  });
  if (!res.token_address) throw new Error(`token_address tool returned no address: ${JSON.stringify(res)}`);
  return res.token_address;
}

async function submitOrDryRun(
  owner: LoadedAccount,
  payload: BuilderPayload,
  label: string,
): Promise<{ txHash: string; summary: unknown } | null> {
  if (DRY_RUN) {
    console.log(`[dry-run] ${label}: builder payload ready (receive_name=${payload.receive_name}, energy=${payload.suggested_energy}). Nothing submitted.`);
    return null;
  }
  const client = makeClient();
  const res = await submitBuilderPayload(client, owner, payload);
  console.log(`${label}: submitted ${res.txHash}\n  ${explorerTx(res.txHash)}`);
  // A finalized tx can still be a contract REJECT (the first cis8_register
  // attempt failed exactly this way, silently). Fail loudly on any reject.
  const summaryText = JSON.stringify(res.summary, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  if (summaryText.includes('"rejectReason"') || summaryText.includes('"tag":"RejectedReceive"')) {
    throw new Error(`${label}: contract rejected the call (tx ${res.txHash}). Summary: ${summaryText.slice(0, 600)}`);
  }
  return res;
}

// ---------------------------------------------------------------- build-card
async function buildCard(owner: LoadedAccount): Promise<void> {
  const template = JSON.parse(readFileSync(path.join(HERE, "agent-card.json"), "utf8")) as {
    name: string;
    description: string;
  };
  const agent = loadAccount("agent");
  const result = await callTool<{
    agent_card_json: string;
    metadata_hash_hex: string;
    token_address: string | null;
    notes?: string[];
  }>("build_agent_card", {
    network: CONCORDIUM_NETWORK,
    name: template.name,
    description: template.description,
    agent_uri: cardUri(),
    owner_account: owner.addressBase58,
    agent_wallet: agent.addressBase58,
    token_id: null,
    version: "1.0.0",
  });
  const out = path.join(HERE, "agent-card.generated.json");
  writeFileSync(out, result.agent_card_json);
  console.log(`Agent Card written to ${out}`);
  console.log(`SHA-256 (metadata_hash_hex): ${result.metadata_hash_hex}`);
  console.log("Next: host this exact file at AGENT_CARD_URI, then run `register`.");
  for (const note of result.notes ?? []) console.log(`note: ${note}`);
}

// ------------------------------------------------------------------ register
async function register(owner: LoadedAccount): Promise<void> {
  const template = JSON.parse(readFileSync(path.join(HERE, "agent-card.json"), "utf8")) as {
    name: string;
    description: string;
  };
  // Rebuild the card to obtain the authoritative hash for the hosted bytes.
  const agent = loadAccount("agent");
  const card = await callTool<{ metadata_hash_hex: string }>("build_agent_card", {
    network: CONCORDIUM_NETWORK,
    name: template.name,
    description: template.description,
    agent_uri: cardUri(),
    owner_account: owner.addressBase58,
    agent_wallet: agent.addressBase58,
    token_id: null,
    version: "1.0.0",
  });
  const payload = await callTool<BuilderPayload>("build_register", {
    network: CONCORDIUM_NETWORK,
    sender: owner.addressBase58,
    agent_uri: cardUri(),
    metadata_hash_hex: card.metadata_hash_hex,
  });
  const res = await submitOrDryRun(owner, payload, "register");
  if (!res) return;
  const id = tokenIdFromSummary(res.summary) ?? (await tokenIdForOwner(owner));
  const badge = await badgeTokenAddress(id);
  console.log(`Agent registered. token_id=${id}`);
  console.log(`Badge (token address): ${badge}`);
  console.log(`Set AGENT_TOKEN_ID=${id} for the remaining steps.`);
}

// ---------------------------------------------------------------- set-wallet
async function setWallet(owner: LoadedAccount): Promise<void> {
  const id = tokenId();
  const agent = loadAccount("agent");
  // The new wallet's account key must sign canonical bytes proving control.
  // The tool requires deadline_unix_ms in the request itself (verified live
  // 2026-12-09); the SAME deadline must go to build_set_agent_wallet.
  const deadline = Date.now() + 10 * 60_000;
  const canonical = await callTool<{ bytes_hex?: string; canonical_bytes_hex?: string; deadline_unix_ms?: number }>(
    "set_agent_wallet_canonical_bytes",
    {
      network: CONCORDIUM_NETWORK,
      token_id: id,
      new_wallet: agent.addressBase58,
      deadline_unix_ms: deadline,
    },
  );
  const bytesHex = canonical.bytes_hex ?? canonical.canonical_bytes_hex;
  if (!bytesHex) {
    throw new Error(`set_agent_wallet_canonical_bytes returned no bytes: ${JSON.stringify(canonical).slice(0, 400)}`);
  }
  // Sign the canonical bytes with the agent account's first key (ed25519),
  // using the export's raw sign key via the SDK's low-level helper. The
  // wallet export is re-read here; key material never leaves this process.
  const signatureHex = await signWithFirstKey(agent, bytesHex);
  const payload = await callTool<BuilderPayload>("build_set_agent_wallet", {
    network: CONCORDIUM_NETWORK,
    token_id: id,
    new_wallet: agent.addressBase58,
    deadline_unix_ms: deadline,
    signature_hex: signatureHex,
    sender: owner.addressBase58,
  });
  await submitOrDryRun(owner, payload, "set_agent_wallet");
}

/**
 * Ed25519-sign hex bytes with the first credential's first key of a loaded
 * account's wallet export. Implemented via a fresh export read so the signer
 * abstraction (which signs transaction digests, not raw bytes) is not abused.
 */
async function signWithFirstKey(account: LoadedAccount, bytesHex: string): Promise<string> {
  const { readFileSync: read } = await import("node:fs");
  const dir = process.env.CCD_KEYS_DIR;
  if (!dir) throw new Error("CCD_KEYS_DIR is not set.");
  const raw = read(path.join(dir, `${account.role}.keys.json`), "utf8");
  const parsed = JSON.parse(raw) as {
    value?: { accountKeys?: { keys?: Record<string, { keys?: Record<string, { signKey?: string }> }> } };
    accountKeys?: { keys?: Record<string, { keys?: Record<string, { signKey?: string }> }> };
  };
  const creds = parsed.value?.accountKeys?.keys ?? parsed.accountKeys?.keys ?? {};
  const firstCred = creds["0"] ?? Object.values(creds)[0];
  const firstKey = firstCred?.keys?.["0"] ?? (firstCred?.keys ? Object.values(firstCred.keys)[0] : undefined);
  if (!firstKey?.signKey) {
    throw new Error(`No sign key found in the "${account.role}" export (shape not recognised).`);
  }
  const digest = Buffer.from(bytesHex, "hex");
  const sig = await getSignature(digest.buffer.slice(digest.byteOffset, digest.byteOffset + digest.byteLength) as ArrayBuffer, firstKey.signKey);
  return Buffer.from(sig).toString("hex");
}

// --------------------------------------------------------------------- badge
async function badge(owner: LoadedAccount): Promise<void> {
  const id = tokenId();
  const merged = await callTool<{ agent_card_json: string; metadata_hash_hex: string }>(
    "build_agent_badge",
    {
      network: CONCORDIUM_NETWORK,
      card_url: cardUri(),
      owner_account: owner.addressBase58,
      token_id: id,
    },
  );
  const out = path.join(HERE, "agent-card.generated.json");
  writeFileSync(out, merged.agent_card_json);
  console.log(`Badged card written to ${out} (SHA-256 ${merged.metadata_hash_hex}).`);
  console.log("Re-host this exact file at AGENT_CARD_URI, then re-run `badge` with --pin to pin the new hash on-chain.");
  if (process.argv.includes("--pin")) {
    const payload = await callTool<BuilderPayload>("build_set_agent_uri", {
      network: CONCORDIUM_NETWORK,
      token_id: id,
      agent_uri: cardUri(),
      metadata_hash_hex: merged.metadata_hash_hex,
      sender: owner.addressBase58,
    });
    await submitOrDryRun(owner, payload, "set_agent_uri (badge pin)");
  }
}

// ---------------------------------------------------------------- cis8-bytes
async function cis8Bytes(): Promise<void> {
  // The claiming account is the OWNER account: CIS-8004's cross-contract
  // check (CIS-8004 spec, "Cross-contract verification") requires the CIS-8
  // registration's owner to equal the setExternalReference sender (the token
  // owner). Verified live 2026-12-09 - an agent-account registration made
  // setExternalReference reject with InvalidExternalReference (-7206).
  const owner = loadAccount("owner");
  const pubkey = process.env.AEVUM_AGENT_PUBKEY_HEX;
  if (!pubkey) {
    throw new Error(
      "AEVUM_AGENT_PUBKEY_HEX is not set. It is the agent's uncompressed secp256k1 public key " +
        "(04 + 128 hex chars), recoverable in the Aevum project env from any agent signature.",
    );
  }
  const result = await callTool<{ bytes_hex: string; byte_length: number }>(
    "build_cis8_canonical_bytes",
    {
      network: CONCORDIUM_NETWORK,
      concordium_account: owner.addressBase58,
      external_namespace: AEVUM_NAMESPACE,
      external_key_namespace: AEVUM_NAMESPACE,
      external_key_type: "secp256k1-uncompressed",
      external_public_key_hex: pubkey,
      proof_scheme: "ethereum-personal-sign",
    },
  );
  console.log(`Canonical bytes (${result.byte_length} bytes) for the AEVUM key to sign (ethereum-personal-sign):`);
  console.log(result.bytes_hex);
  console.log(`Agent EVM address: ${AEVUM_AGENT_ADDRESS} on ${AEVUM_NAMESPACE}.`);
  console.log("Sign in the Aevum env, then: cis8-register --signature <hex>");
}

// --------------------------------------------------------------- cis8-register
async function cis8Register(owner: LoadedAccount): Promise<void> {
  const signature = argValue("--signature") ?? process.env.CIS8_EVM_SIGNATURE_HEX;
  if (!signature) throw new Error("Missing EVM signature: --signature <hex> or CIS8_EVM_SIGNATURE_HEX.");
  const pubkey = process.env.AEVUM_AGENT_PUBKEY_HEX;
  if (!pubkey) throw new Error("AEVUM_AGENT_PUBKEY_HEX is not set (see cis8-bytes).");
  // CIS-8 binds the SIGNER's account to the external key, and the canonical
  // bytes name that same account as claimant - here the OWNER account, so
  // that CIS-8004's ownership check (registration owner == token owner)
  // passes at attach time. (An agent-account registration was revoked and
  // re-done this way on 2026-12-09.)
  const payload = await callTool<BuilderPayload>("build_cis8_register", {
    network: CONCORDIUM_NETWORK,
    external_key: {
      namespace: AEVUM_NAMESPACE,
      key_type: "secp256k1-uncompressed",
      public_key_hex: pubkey,
    },
    proof: { scheme: "ethereum-personal-sign", signature_hex: signature },
    sender: owner.addressBase58,
  });
  const res = await submitOrDryRun(owner, payload, "cis8_register");
  if (!res) return;
  // Attach the binding to the agent as its external_reference. The registry
  // stores secp256k1 keys in COMPRESSED form (verified via owner_of_key), so
  // the reference must name the compressed key id.
  const info = await getContractInfo();
  const attach = await callTool<BuilderPayload>("build_set_external_reference", {
    network: CONCORDIUM_NETWORK,
    token_id: tokenId(),
    external_reference: {
      contract_address: { index: info.cis8_contract.index, subindex: info.cis8_contract.subindex },
      kind: "Cis8",
      key: {
        namespace: AEVUM_NAMESPACE,
        key_type: "secp256k1-compressed",
        public_key_hex: compressedPubkeyHex(pubkey),
      },
    },
    sender: owner.addressBase58,
  });
  await submitOrDryRun(owner, attach, "set_external_reference");
}

// -------------------------------------------------------------------- revoke
async function revoke(owner: LoadedAccount): Promise<void> {
  const payload = await callTool<BuilderPayload>("build_revoke", {
    network: CONCORDIUM_NETWORK,
    token_id: tokenId(),
    reason: "Owner kill switch (AgentPay demo)",
    sender: owner.addressBase58,
  });
  await submitOrDryRun(owner, payload, "revoke");
}

// ---------------------------------------------------------------------- main
async function main(): Promise<void> {
  const cmd = process.argv[2];
  switch (cmd) {
    case "build-card":
      return buildCard(loadAccount("owner"));
    case "register":
      return register(loadAccount("owner"));
    case "set-wallet":
      return setWallet(loadAccount("owner"));
    case "badge":
      return badge(loadAccount("owner"));
    case "cis8-bytes":
      return cis8Bytes();
    case "cis8-register":
      return cis8Register(loadAccount("owner"));
    case "revoke":
      return revoke(loadAccount("owner"));
    default:
      console.error(
        "Usage: register.ts <build-card|register|set-wallet|badge|cis8-bytes|cis8-register|revoke> [--token-id N] [--signature HEX] [--dry-run|--pin]",
      );
      process.exit(2);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
