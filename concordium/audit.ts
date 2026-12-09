/**
 * Hash-chained accountability log + RegisterData anchoring - PORT-PLAN Day 6.
 *
 * Every agent decision lands here as an append-only entry:
 *   { seq, ts, kind, data, prevHash, hash }
 *   hash = SHA-256(prevHash || canonical JSON of { seq, ts, kind, data })
 *
 * Kinds (PORT-PLAN section 3): badge_check, cis8_resolution, x402_payment,
 * invoice_settlement, policy_refusal, revoke_observed.
 *
 * The chain head is periodically anchored on Concordium testnet via a native
 * RegisterData transaction (no custom contract), so history cannot be quietly
 * rewritten - the EU AI Act Article 12 record-keeping story. verifyChain()
 * recomputes the chain from genesis; verifyAgainstAnchor() additionally
 * compares the head against the value committed on-chain.
 *
 * Storage: JSONL file at AUDIT_LOG_PATH (default ./audit-log.jsonl next to
 * this module) - runtime state, gitignored. Anchors are recorded in
 * audit-anchors.json alongside it (tx hash + anchored payload).
 *
 * CLI:
 *   npx tsx audit.ts append <kind> '<json data>'
 *   npx tsx audit.ts verify
 *   npx tsx audit.ts anchor            (needs CCD_KEYS_DIR; sponsor account pays)
 *   npx tsx audit.ts show-anchor <txHash>
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TransactionHash, type ConcordiumGRPCClient } from "@concordium/web-sdk";
import { loadAccount, makeClient, type LoadedAccount } from "./accounts.js";
import { submitRegisterData } from "./submit.js";
import { EXPLORER_BASE } from "./config.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export type AuditKind =
  | "badge_check"
  | "cis8_resolution"
  | "x402_payment"
  | "invoice_settlement"
  | "policy_refusal"
  | "revoke_observed";

export interface AuditEntry {
  seq: number;
  ts: string; // ISO 8601
  kind: AuditKind;
  data: Record<string, unknown>;
  prevHash: string; // hex SHA-256; genesis uses 64 zero chars
  hash: string; // hex SHA-256
}

export interface AnchorRecord {
  txHash: string;
  headHash: string;
  entryCount: number;
  anchoredAt: string; // ISO 8601
  account: string;
}

const GENESIS_HASH = "0".repeat(64);
const ANCHOR_APP_TAG = "agentpay-audit/v1";

export function logPath(): string {
  return process.env.AUDIT_LOG_PATH ?? path.join(HERE, "audit-log.jsonl");
}

function anchorsPath(): string {
  return path.join(path.dirname(logPath()), "audit-anchors.json");
}

/** Deterministic JSON: object keys sorted recursively. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}

function entryHash(e: Omit<AuditEntry, "hash">): string {
  const payload = canonicalJson({ seq: e.seq, ts: e.ts, kind: e.kind, data: e.data });
  return createHash("sha256").update(e.prevHash, "utf8").update(payload, "utf8").digest("hex");
}

export function readEntries(file = logPath()): AuditEntry[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as AuditEntry);
}

export function appendEntry(
  kind: AuditKind,
  data: Record<string, unknown>,
  file = logPath(),
): AuditEntry {
  const entries = readEntries(file);
  const prev = entries[entries.length - 1];
  const base: Omit<AuditEntry, "hash"> = {
    seq: entries.length,
    ts: new Date().toISOString(),
    kind,
    data,
    prevHash: prev ? prev.hash : GENESIS_HASH,
  };
  const entry: AuditEntry = { ...base, hash: entryHash(base) };
  appendFileSync(file, JSON.stringify(entry) + "\n");
  return entry;
}

export interface VerifyResult {
  ok: boolean;
  entries: number;
  headHash?: string;
  badSeq?: number;
  reason?: string;
}

/** Recompute the whole chain from genesis; report the first mismatch. */
export function verifyChain(file = logPath()): VerifyResult {
  const entries = readEntries(file);
  let prevHash = GENESIS_HASH;
  for (const [i, e] of entries.entries()) {
    if (e.seq !== i) return { ok: false, entries: entries.length, badSeq: e.seq, reason: `seq gap at ${e.seq}` };
    if (e.prevHash !== prevHash) {
      return { ok: false, entries: entries.length, badSeq: e.seq, reason: `prevHash mismatch at seq ${e.seq}` };
    }
    if (entryHash(e) !== e.hash) {
      return { ok: false, entries: entries.length, badSeq: e.seq, reason: `hash mismatch at seq ${e.seq}` };
    }
    prevHash = e.hash;
  }
  return { ok: true, entries: entries.length, headHash: prevHash };
}

// ------------------------------------------------------------- anchoring
/** The exact bytes committed on-chain for a chain head (<= 256 bytes). */
export function anchorPayload(headHash: string, entryCount: number): Uint8Array {
  const json = canonicalJson({ app: ANCHOR_APP_TAG, count: entryCount, head: headHash });
  const bytes = new TextEncoder().encode(json);
  if (bytes.length > 256) throw new Error(`anchor payload too large: ${bytes.length} bytes`);
  return bytes;
}

export function readAnchors(): AnchorRecord[] {
  const file = anchorsPath();
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, "utf8")) as AnchorRecord[];
}

function recordAnchor(rec: AnchorRecord): void {
  const anchors = readAnchors();
  anchors.push(rec);
  writeFileSync(anchorsPath(), JSON.stringify(anchors, null, 2));
}

/** Anchor the current log head on-chain via RegisterData (sponsor pays). */
export async function anchorLogHead(
  client: ConcordiumGRPCClient,
  sponsor: LoadedAccount,
  file = logPath(),
): Promise<AnchorRecord> {
  const check = verifyChain(file);
  if (!check.ok || !check.headHash) {
    throw new Error(`refusing to anchor a broken chain: ${check.reason ?? "empty log"}`);
  }
  const res = await submitRegisterData(client, sponsor, anchorPayload(check.headHash, check.entries));
  const rec: AnchorRecord = {
    txHash: res.txHash,
    headHash: check.headHash,
    entryCount: check.entries,
    anchoredAt: new Date().toISOString(),
    account: sponsor.addressBase58,
  };
  recordAnchor(rec);
  return rec;
}

/**
 * Read a RegisterData payload back from the chain by tx hash and decode it.
 * Returns the anchored { head, count } if the tx is a RegisterData anchor of
 * ours. (Block-item summary shapes vary by SDK version - parsed defensively.)
 */
export async function readAnchorFromChain(
  client: ConcordiumGRPCClient,
  txHash: string,
): Promise<{ headHash: string; entryCount: number } | null> {
  const status = (await client.getBlockItemStatus(TransactionHash.fromHexString(txHash))) as unknown;
  const text = JSON.stringify(status, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  const head = text.match(/"head"\s*:\s*"([0-9a-f]{64})"/)?.[1];
  const count = text.match(/"count"\s*:\s*(\d+)/)?.[1];
  if (head && count) return { headHash: head, entryCount: Number(count) };
  // Fallback: the summary carries the raw data blob as hex; decode and parse.
  const hexMatch = text.match(/"data"\s*:\s*"([0-9a-f]{20,})"/);
  if (hexMatch) {
    try {
      const decoded = JSON.parse(new TextDecoder().decode(Buffer.from(hexMatch[1], "hex"))) as {
        head?: string;
        count?: number;
      };
      if (decoded.head && typeof decoded.count === "number") {
        return { headHash: decoded.head, entryCount: decoded.count };
      }
    } catch {
      /* not our payload */
    }
  }
  return null;
}

/** Local chain check + comparison against the latest recorded anchor. */
export function verifyAgainstAnchor(file = logPath()): VerifyResult & { anchor?: AnchorRecord } {
  const check = verifyChain(file);
  if (!check.ok) return check;
  const anchors = readAnchors();
  const latest = anchors[anchors.length - 1];
  if (!latest) return { ...check, reason: "no anchor recorded yet" };
  if (check.entries < latest.entryCount) {
    return { ok: false, entries: check.entries, badSeq: latest.entryCount, reason: "log is shorter than the anchored state (entries were removed)", anchor: latest };
  }
  const entries = readEntries(file);
  const atAnchor = entries[latest.entryCount - 1];
  if (!atAnchor || atAnchor.hash !== latest.headHash) {
    return { ok: false, entries: check.entries, badSeq: latest.entryCount - 1, reason: "entry at the anchored position no longer matches the on-chain head", anchor: latest };
  }
  return { ...check, anchor: latest };
}

// -------------------------------------------------------------------- CLI
async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "append": {
      const [kind, json] = rest;
      if (!kind || !json) throw new Error("usage: audit.ts append <kind> '<json>'");
      const entry = appendEntry(kind as AuditKind, JSON.parse(json) as Record<string, unknown>);
      console.log(`appended seq=${entry.seq} hash=${entry.hash}`);
      return;
    }
    case "verify": {
      const res = verifyAgainstAnchor();
      console.log(JSON.stringify(res, null, 2));
      process.exit(res.ok ? 0 : 1);
      return;
    }
    case "anchor": {
      const sponsor = loadAccount("sponsor");
      const rec = await anchorLogHead(makeClient(), sponsor);
      console.log(`anchored head ${rec.headHash} (${rec.entryCount} entries)`);
      console.log(`tx ${rec.txHash}\n  ${EXPLORER_BASE}/transactions/${rec.txHash}`);
      return;
    }
    case "show-anchor": {
      const [txHash] = rest;
      if (!txHash) throw new Error("usage: audit.ts show-anchor <txHash>");
      const found = await readAnchorFromChain(makeClient(), txHash);
      console.log(found ? JSON.stringify(found) : "no anchor payload decoded from that tx");
      return;
    }
    default:
      console.error("Usage: audit.ts <append|verify|anchor|show-anchor> ...");
      process.exit(2);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
