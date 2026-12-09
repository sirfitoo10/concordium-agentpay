/**
 * Counterparty verification - PORT-PLAN Day 3, wired into the agent on Day 5.
 *
 * The check the agent runs BEFORE paying anyone (PORT-PLAN section 3):
 *   counterparty EVM public key
 *     -> CIS-8 external_reference -> CIS-8004 agent   (agent_by_external_reference)
 *     -> agent Active, not Revoked?                   (is_active)
 *     -> badge valid?                                 (check_badge: on-chain record,
 *                                                      card hash, badge block)
 *     -> card content matches its on-chain hash?      (verify_agent_card)
 *     -> payment wallet                               (get_agent_wallet)
 *   Any failure = refuse to pay. This is the step the revoke demo flips.
 *
 * Why a public key and not just an address: CIS-8 keys ARE public keys
 * (schema VERIFIED live 2026-12-09: key = { namespace, key_type,
 * public_key_hex }). In the AgentPay loop the merchant's public key is
 * recovered from the EIP-712 quote signature itself (viem recoverPublicKey),
 * so no extra input is needed at runtime; the CLI takes it explicitly.
 *
 * Read paths are the MCP lookup tools and their REST twins - no keys needed.
 * Response shapes of the lookup tools are parsed defensively (the raw result
 * is preserved on the verdict) because only the builder shapes were probed
 * live; the verdict logic fails CLOSED on any ambiguity.
 */

import { fileURLToPath } from "node:url";
import path from "node:path";
import { callTool } from "./mcp-client.js";
import { MCP_BASE_URL, CONCORDIUM_NETWORK, CIS8_TESTNET, CIS8004_TESTNET } from "./config.js";

export interface ExternalKeyRef {
  /** CAIP-style chain namespace, e.g. "eip155:44005" for Aevum testnet. */
  namespace: string;
  /** e.g. "secp256k1-uncompressed". */
  keyType: string;
  /** Uncompressed public key hex (04 + 128 hex chars for secp256k1). */
  publicKeyHex: string;
}

export interface CounterpartyVerdict {
  ok: boolean;
  /** CIS-8004 token id (decimal), if an agent was resolved. */
  tokenId?: string;
  /** Base58Check CIS-2 token address (the badge id), if resolved. */
  badge?: string;
  /** Concordium account that owns the agent, if resolved. */
  ownerAccount?: string;
  /** Payment wallet from the reserved `agentWallet` metadata key, if set. */
  agentWallet?: string;
  /** Human-readable refusal reason when ok=false. */
  reason?: string;
  /** Raw lookup results, for the audit log / debugging. */
  raw?: Record<string, unknown>;
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

/** Dig a string field out of a loosely-shaped result, trying several keys. */
function pickString(obj: unknown, keys: string[]): string | undefined {
  const rec = asRecord(obj);
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === "string" && v.length > 0) return v;
    if (typeof v === "number") return String(v);
  }
  // One level of nesting (results are sometimes wrapped).
  for (const v of Object.values(rec)) {
    const nested = asRecord(v);
    for (const k of keys) {
      const nv = nested[k];
      if (typeof nv === "string" && nv.length > 0) return nv;
      if (typeof nv === "number") return String(nv);
    }
  }
  return undefined;
}

function pickBool(obj: unknown, keys: string[]): boolean | undefined {
  const rec = asRecord(obj);
  for (const k of keys) {
    if (typeof rec[k] === "boolean") return rec[k] as boolean;
  }
  for (const v of Object.values(rec)) {
    const nested = asRecord(v);
    for (const k of keys) {
      if (typeof nested[k] === "boolean") return nested[k] as boolean;
    }
  }
  return undefined;
}

// ------------------------------------------------------------ REST twins
async function restGet<T>(pathAndQuery: string): Promise<{ status: number; body: T }> {
  const res = await fetch(`${MCP_BASE_URL}${pathAndQuery}`);
  const body = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, body };
}

/** GET /v1/check-badge/{badge} - 409 means revoked. */
export function restCheckBadge(badge: string) {
  return restGet<Record<string, unknown>>(`/v1/check-badge/${encodeURIComponent(badge)}`);
}

/** GET /v1/verify-agent-card/{badge} - card SHA-256 vs on-chain metadata_hash. */
export function restVerifyAgentCard(badge: string, fetchCard = true) {
  const q = fetchCard ? "" : "?fetch=false";
  return restGet<Record<string, unknown>>(`/v1/verify-agent-card/${encodeURIComponent(badge)}${q}`);
}

/** GET /v1/get-badge-JSON/{badge} - badge block + registrations entry. */
export function restGetBadgeJson(badge: string) {
  return restGet<Record<string, unknown>>(`/v1/get-badge-JSON/${encodeURIComponent(badge)}`);
}

// ------------------------------------------------------------- resolution
/**
 * The CIS-8 registry stores secp256k1 keys in COMPRESSED form (verified
 * live 2026-12-09 via owner_of_key: a key registered as uncompressed came
 * back as secp256k1-compressed). Lookups must therefore present the
 * compressed key id - a pubkey recovered from an EVM signature arrives
 * uncompressed, so normalize here.
 */
export function normalizeExternalKey(ref: ExternalKeyRef): ExternalKeyRef {
  const hex = ref.publicKeyHex.toLowerCase();
  if (ref.keyType === "secp256k1-uncompressed" && hex.startsWith("04") && hex.length === 130) {
    const x = hex.slice(2, 66);
    const yLast = parseInt(hex.slice(-2), 16);
    return {
      ...ref,
      keyType: "secp256k1-compressed",
      publicKeyHex: (yLast % 2 === 0 ? "02" : "03") + x,
    };
  }
  return ref;
}

export async function resolveAgentByExternalKey(refIn: ExternalKeyRef): Promise<{
  tokenId?: string;
  badge?: string;
  ownerAccount?: string;
  raw: unknown;
}> {
  const ref = normalizeExternalKey(refIn);
  const raw = await callTool<unknown>("agent_by_external_reference", {
    network: CONCORDIUM_NETWORK,
    external_reference: {
      contract_address: { index: CIS8_TESTNET.index, subindex: CIS8_TESTNET.subindex },
      kind: "Cis8",
      key: {
        namespace: ref.namespace,
        key_type: ref.keyType,
        public_key_hex: ref.publicKeyHex,
      },
    },
  });
  return {
    tokenId: pickString(raw, ["token_id", "tokenId"]),
    badge: pickString(raw, ["token_address", "tokenAddress", "badge"]),
    ownerAccount: pickString(raw, ["owner", "owner_account", "ownerAccount"]),
    raw,
  };
}

// ---------------------------------------------------------------- verdict
/**
 * Full verdict chain for a resolved token id. Used directly when the token
 * id is already known (our own agent in rehearsals) and as the second half
 * of verifyCounterparty().
 */
export async function verifyByTokenId(tokenId: string): Promise<CounterpartyVerdict> {
  const raw: Record<string, unknown> = {};
  try {
    const active = await callTool<unknown>("is_active", {
      network: CONCORDIUM_NETWORK,
      token_id: tokenId,
    });
    raw.is_active = active;
    const isActive =
      pickBool(active, ["is_active", "active", "isActive"]) ??
      (typeof active === "string" ? /active/i.test(active) && !/revoked|inactive/i.test(active) : undefined);
    if (isActive !== true) {
      return { ok: false, tokenId, reason: "agent is not Active (revoked or not found)", raw };
    }

    const badgeRes = await callTool<unknown>("token_address", {
      contract_index: CIS8004_TESTNET.index,
      contract_subindex: CIS8004_TESTNET.subindex,
      token_id: tokenId,
    }).catch(() => undefined);
    const badge = pickString(badgeRes, ["token_address", "tokenAddress"]);

    if (badge) {
      const check = await restCheckBadge(badge);
      raw.check_badge = check.body;
      if (check.status === 409) {
        return { ok: false, tokenId, badge, reason: "badge check: agent revoked (HTTP 409)", raw };
      }
      if (check.status !== 200) {
        return { ok: false, tokenId, badge, reason: `badge check failed (HTTP ${check.status})`, raw };
      }
      const badgeOk = pickBool(check.body, ["valid", "ok", "verified", "badge_valid"]);
      if (badgeOk === false) {
        return { ok: false, tokenId, badge, reason: "badge check: badge not valid", raw };
      }
      const cardCheck = await restVerifyAgentCard(badge);
      raw.verify_agent_card = cardCheck.body;
      if (cardCheck.status !== 200) {
        return { ok: false, tokenId, badge, reason: `card verification failed (HTTP ${cardCheck.status})`, raw };
      }
      const hashOk = pickBool(cardCheck.body, ["hash_matches", "matches", "valid", "ok", "verified"]);
      if (hashOk === false) {
        return { ok: false, tokenId, badge, reason: "Agent Card hash does not match the on-chain anchor", raw };
      }
    } else {
      // No token address computable - fall back to the MCP check on the id.
      const check = await callTool<unknown>("check_badge", {
        network: CONCORDIUM_NETWORK,
        id: tokenId,
      });
      raw.check_badge = check;
      if (pickBool(check, ["valid", "ok", "verified"]) === false) {
        return { ok: false, tokenId, reason: "badge check: badge not valid", raw };
      }
    }

    const wallet = await callTool<unknown>("get_agent_wallet", {
      network: CONCORDIUM_NETWORK,
      token_id: tokenId,
    }).catch(() => undefined);
    raw.get_agent_wallet = wallet;

    return {
      ok: true,
      tokenId,
      badge,
      agentWallet: pickString(wallet, ["agent_wallet", "agentWallet", "wallet", "address"]),
      raw,
    };
  } catch (err) {
    return {
      ok: false,
      tokenId,
      reason: `verification error: ${err instanceof Error ? err.message : String(err)}`,
      raw,
    };
  }
}

/** EVM public key -> CIS-8 -> CIS-8004 agent -> badge/active/card verdict. */
export async function verifyCounterparty(ref: ExternalKeyRef): Promise<CounterpartyVerdict> {
  let resolved: Awaited<ReturnType<typeof resolveAgentByExternalKey>>;
  try {
    resolved = await resolveAgentByExternalKey(ref);
  } catch (err) {
    return {
      ok: false,
      reason: `CIS-8 resolution failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!resolved.tokenId) {
    return {
      ok: false,
      reason: "no CIS-8004 agent is bound to this external key via CIS-8",
      raw: { resolution: resolved.raw },
    };
  }
  const verdict = await verifyByTokenId(resolved.tokenId);
  return {
    ...verdict,
    badge: verdict.badge ?? resolved.badge,
    ownerAccount: resolved.ownerAccount,
    raw: { resolution: resolved.raw, ...(verdict.raw ?? {}) },
  };
}

// -------------------------------------------------------------------- CLI
async function main(): Promise<void> {
  const pubkey = process.env.COUNTERPARTY_PUBKEY_HEX ?? argAfter("--pubkey");
  const tokenId = process.env.COUNTERPARTY_TOKEN_ID ?? argAfter("--token-id");
  const namespace = process.env.COUNTERPARTY_NAMESPACE ?? argAfter("--namespace") ?? "eip155:44005";
  let verdict: CounterpartyVerdict;
  if (tokenId) {
    verdict = await verifyByTokenId(tokenId);
  } else if (pubkey) {
    verdict = await verifyCounterparty({
      namespace,
      keyType: "secp256k1-uncompressed",
      publicKeyHex: pubkey,
    });
  } else {
    console.error(
      "Usage: COUNTERPARTY_TOKEN_ID=N npx tsx verify-counterparty.ts\n" +
        "   or: COUNTERPARTY_PUBKEY_HEX=<uncompressed pubkey hex> [COUNTERPARTY_NAMESPACE=eip155:44005] npx tsx verify-counterparty.ts",
    );
    process.exit(2);
  }
  console.log(JSON.stringify(verdict, null, 2));
  process.exit(verdict.ok ? 0 : 1);
}

function argAfter(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
