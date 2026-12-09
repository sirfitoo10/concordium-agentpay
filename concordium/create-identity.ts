/**
 * Programmatic Concordium TESTNET identity + account creation.
 *
 * Replicates, over pure HTTP + the SDK, exactly what the Browser Wallet does:
 *   1. Build a V1 identity request from the seed (SDK wasm).
 *   2. GET the testnet IP's issuanceStart URL (identity provider API:
 *      scope/response_type/redirect_uri/state), walk redirects manually
 *      until the IdP redirects back to our redirect_uri with a
 *      #code_uri=<token-url> fragment.
 *   3. GET the token URL -> { status: "done", token: { identityObject } }.
 *   4. Deploy credentials 0..3 (owner/agent/merchant/sponsor) as credential
 *      deployment transactions - one new account each.
 *   5. Claim the testnet faucet (wallet-proxy GTU drop) for each account.
 *   6. Write wallet-export key files into keys/ (gitignored).
 *
 * Seed handling: the phrase is read from the file named by CCD_SEED_FILE,
 * used in-process only, and NEVER printed/logged/serialised anywhere.
 * The token (code_uri) URL is a bearer capability and is likewise never
 * printed. Only public data (addresses, tx hashes, balances, HTTP status
 * codes) is logged.
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { mnemonicToSeedSync } from "@scure/bip39";
import {
  AccountAddress,
  CcdAmount,
  ConcordiumHdWallet,
  TransactionExpiry,
  TransactionHash,
  createCredentialPayload,
  createIdentityRequestWithKeys,
  getAccountAddress,
  getCredentialDeploymentTransactionHash,
  serializeCredentialDeploymentPayload,
  signCredentialTransaction,
  type ArInfo,
  type IpInfo,
} from "@concordium/web-sdk";
import { loadAllAccounts, makeClient } from "./accounts.js";
import { ACCOUNT_ROLES, keysDir, type AccountRole } from "./config.js";

const IDENTITY_INDEX = 0;
const REDIRECT_URI = "https://example.com/concordium-identity-callback";
const WALLET_PROXY = "https://wallet-proxy.testnet.concordium.com";
const FAUCET_DELAY_MS = 4000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function originPath(u: string): string {
  try {
    const url = new URL(u);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "<unparseable-url>";
  }
}

/** Fake-but-valid attributes for the TESTNET mock identity verifier. */
function testFillFor(field: string): string | undefined {
  const now = new Date();
  const expiryMonth = `${now.getFullYear() + 2}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const fills: Record<string, string> = {
    firstName: "Test",
    lastName: "Agent",
    dob: "1990-01-01",
    idDocNo: "TEST123456",
    idDocIssuedAt: "2020-01-01",
    idDocExpiresAt: "2035-01-01",
    nationalIdNo: "TESTNID123",
    taxIdNo: "TESTTAX123",
    expiry: expiryMonth,
  };
  return fills[field];
}

function pickSelectValue(name: string, options: { value: string; label: string; selected: boolean }[]): string {
  const nonEmpty = options.filter((o) => o.value !== "");
  if (name === "sex") return options.find((o) => o.value === "1")?.value ?? nonEmpty[0]?.value ?? "";
  if (name === "idDocType") {
    const passport = nonEmpty.find((o) => /passport/i.test(o.label) || /passport/i.test(o.value));
    return passport?.value ?? nonEmpty[0]?.value ?? "";
  }
  // Country-like selects: prefer DK, then US, then ID, then any ISO-ish code.
  for (const pref of ["DK", "US", "ID"]) {
    const hit = options.find((o) => o.value === pref);
    if (hit) return hit.value;
  }
  const iso = nonEmpty.find((o) => /^[A-Z]{2}$/.test(o.value));
  if (iso) return iso.value;
  const selected = options.find((o) => o.selected && o.value !== "");
  return selected?.value ?? nonEmpty[0]?.value ?? "";
}

/**
 * Parse the verifier form out of an HTML page and build the POST body:
 * hidden fields verbatim (they carry the idCredPub + its signature, both
 * public), visible fields filled with test data, unchecked checkboxes omitted.
 */
function buildFormSubmission(
  html: string,
  pageUrl: string,
): { action: string; body: URLSearchParams } | undefined {
  const formTag = html.match(/<form[^>]*>/i)?.[0];
  if (!formTag) return undefined;
  const actionAttr = formTag.match(/action="([^"]*)"/i)?.[1];
  if (!actionAttr) return undefined;
  const action = new URL(actionAttr, pageUrl).toString();
  const body = new URLSearchParams();
  for (const m of html.matchAll(/<input[^>]*>/gi)) {
    const tag = m[0];
    const name = tag.match(/name="([^"]*)"/i)?.[1];
    if (!name) continue;
    const type = (tag.match(/type="([^"]*)"/i)?.[1] ?? "text").toLowerCase();
    const value = tag.match(/value="([^"]*)"/i)?.[1];
    if (type === "checkbox" || type === "radio") {
      if (/checked/i.test(tag) && value !== undefined) body.set(name, value);
      continue;
    }
    if (type === "submit" || type === "button" || type === "file" || type === "image") continue;
    body.set(name, value !== undefined && value !== "" ? value : (testFillFor(name) ?? ""));
  }
  for (const m of html.matchAll(/<select[^>]*name="([^"]*)"[^>]*>([\s\S]*?)<\/select>/gi)) {
    const options = [...m[2].matchAll(/<option([^>]*)>([^<]*)<\/option>/gi)].map((o) => ({
      value: o[1].match(/value="([^"]*)"/i)?.[1] ?? o[2].trim(),
      label: o[2].trim(),
      selected: /selected/i.test(o[1]),
    }));
    body.set(m[1], pickSelectValue(m[1], options));
  }
  return { action, body };
}

/**
 * Walk the issuance flow manually: IdP redirects to the testnet verifier page,
 * we submit its form with test data, and follow redirects until the IdP sends
 * us back to redirect_uri with a #code_uri=<token-url> fragment.
 */
async function runIssuance(startUrl: string, request: unknown): Promise<string> {
  const params = new URLSearchParams({
    scope: "identity",
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    state: JSON.stringify({ idObjectRequest: request }),
  });
  let pending: { url: string; init?: RequestInit } = { url: `${startUrl}?${params.toString()}` };
  let formSubmitted = false;
  for (let hop = 0; hop < 14; hop++) {
    const res = await fetch(pending.url, { redirect: "manual", ...pending.init });
    console.log(`issuance hop ${hop}: HTTP ${res.status} at ${originPath(pending.url)}`);
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) throw new Error(`Redirect (HTTP ${res.status}) without Location header`);
      const abs = new URL(loc, pending.url).toString();
      if (abs.startsWith(REDIRECT_URI)) {
        const frag = new URL(abs).hash;
        const marker = "#code_uri=";
        const idx = frag.indexOf(marker);
        if (idx < 0) throw new Error("Final redirect to redirect_uri has no #code_uri fragment");
        return decodeURIComponent(frag.slice(idx + marker.length));
      }
      pending = { url: abs };
      continue;
    }
    if (res.status === 200) {
      const ct = res.headers.get("content-type") ?? "";
      if (ct.includes("application/json")) {
        const body: any = await res.json();
        console.log("issuance returned JSON with keys:", Object.keys(body));
        throw new Error("Issuance endpoint returned JSON instead of redirecting - unexpected shape, stopping.");
      }
      const html = await res.text();
      const submission = buildFormSubmission(html, pending.url);
      if (submission && !formSubmitted) {
        formSubmitted = true;
        console.log(
          `submitting verifier form to ${originPath(submission.action)} with fields: ${[...submission.body.keys()].join(", ")}`,
        );
        pending = {
          url: submission.action,
          init: {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: submission.body.toString(),
          },
        };
        continue;
      }
      // A form came back after submission (validation errors) or an unknown page.
      const errors = [...html.matchAll(/class="[^"]*(?:error|alert|invalid)[^"]*"[^>]*>([^<]{1,200})</gi)].map((e) =>
        e[1].trim(),
      );
      console.log("unexpected HTML page. error hints:", errors.length ? errors : "(none found)");
      const fields = [...html.matchAll(/<(?:input|select|textarea)[^>]*name="([^"]+)"/gi)].map((m) => m[1]);
      console.log("  form fields on page:", fields.length ? [...new Set(fields)] : "(none)");
      throw new Error(
        formSubmitted
          ? "BLOCKED: the verifier re-rendered its form after submission (validation failed). See error hints above."
          : "BLOCKED: the identity provider answered with an HTML page that has no submittable form.",
      );
    }
    const text = await res.text().catch(() => "");
    throw new Error(`Issuance failed: HTTP ${res.status} at ${originPath(pending.url)} - ${text.slice(0, 200)}`);
  }
  throw new Error("Issuance redirect walk exceeded 14 hops");
}

async function retrieveIdentityObject(codeUri: string): Promise<any> {
  for (let attempt = 0; attempt < 12; attempt++) {
    const res = await fetch(codeUri);
    if (!res.ok) throw new Error(`Token retrieval failed: HTTP ${res.status}`);
    const body: any = await res.json();
    if (body.status === "done") {
      console.log("identity issued: token status = done");
      return body.token.identityObject;
    }
    if (body.status === "pending") {
      console.log("identity still pending, waiting...");
      await sleep(10000);
      continue;
    }
    throw new Error(`Identity retrieval error: status=${body.status} detail=${body.detail ?? "<none>"}`);
  }
  throw new Error("Identity still pending after 2 minutes");
}

async function main(): Promise<void> {
  process.env.CCD_KEYS_DIR ??= path.resolve("keys");
  // ---- 0. Seed (in-process only) -------------------------------------------
  const seedFile = process.env.CCD_SEED_FILE;
  if (!seedFile) throw new Error("CCD_SEED_FILE is not set");
  const phrase = readFileSync(seedFile, "utf8").trim().replace(/\s+/g, " ");
  const hd = ConcordiumHdWallet.fromSeedPhrase(phrase, "Testnet"); // validates the phrase
  const seedAsHex = Buffer.from(mnemonicToSeedSync(phrase)).toString("hex");
  console.log("seed loaded and validated (24-word phrase, testnet derivation)");

  const client = makeClient();

  // ---- 1. Chain data --------------------------------------------------------
  const globalContext = await client.getCryptographicParameters();
  let ipInfo: IpInfo | undefined;
  for await (const ip of client.getIdentityProviders()) {
    if (ip.ipIdentity === 0) ipInfo = ip;
  }
  if (!ipInfo) throw new Error("Identity provider 0 not found on testnet");
  const arsInfos: Record<string, ArInfo> = {};
  for await (const ar of client.getAnonymityRevokers()) {
    arsInfos[String(ar.arIdentity)] = ar;
  }
  const arThreshold = Math.min(Object.keys(arsInfos).length - 1, 255);
  console.log(
    `chain data OK: IP ${ipInfo.ipIdentity} ("${ipInfo.ipDescription.name}"), ` +
      `${Object.keys(arsInfos).length} anonymity revokers, arThreshold ${arThreshold}`,
  );

  // ---- 2. Identity request --------------------------------------------------
  const ipIndex = ipInfo.ipIdentity;
  const request = createIdentityRequestWithKeys({
    ipInfo,
    arsInfos,
    arThreshold,
    globalContext,
    idCredSec: hd.getIdCredSec(ipIndex, IDENTITY_INDEX).toString("hex"),
    prfKey: hd.getPrfKey(ipIndex, IDENTITY_INDEX).toString("hex"),
    blindingRandomness: hd.getSignatureBlindingRandomness(ipIndex, IDENTITY_INDEX).toString("hex"),
  });
  console.log("identity request created");

  // ---- 3. Issuance (IdP HTTP flow) ------------------------------------------
  let issuanceStart = "https://id-service.testnet.concordium.com/api/v1/identity";
  try {
    const ipInfoRes = await fetch(`${WALLET_PROXY}/v1/ip_info`);
    const providers: any[] = await ipInfoRes.json();
    const entry = providers.find((p) => p?.ipInfo?.ipIdentity === 0);
    if (entry?.metadata?.issuanceStart) issuanceStart = entry.metadata.issuanceStart;
  } catch {
    console.log("wallet-proxy ip_info lookup failed; falling back to known testnet IP issuance URL");
  }
  console.log("issuance endpoint:", originPath(issuanceStart));
  const codeUri = await runIssuance(issuanceStart, request);
  console.log("got token URL from IdP redirect (value withheld)");
  const identityObjectVersioned = await retrieveIdentityObject(codeUri);
  const identityObject = identityObjectVersioned?.value ?? identityObjectVersioned;
  if (!identityObject?.preIdentityObject || !identityObject?.signature) {
    throw new Error("Retrieved identity object has unexpected shape (missing preIdentityObject/signature)");
  }
  console.log("identity object verified structurally (preIdentityObject + signature present)");

  // Persist creation state (identity object is not key material; keys/ is gitignored).
  const outDir = keysDir();
  mkdirSync(outDir, { recursive: true });
  const state: Record<string, unknown> = {
    network: "testnet",
    ipIdentity: ipIndex,
    identityIndex: IDENTITY_INDEX,
    identityObject: identityObjectVersioned,
    accounts: {} as Record<string, unknown>,
  };

  // ---- 4. Deploy one credential per role ------------------------------------
  const expiry = TransactionExpiry.fromDate(new Date(Date.now() + 3600_000));
  const created: { role: AccountRole; address: string; credId: string }[] = [];
  for (let credNumber = 0; credNumber < ACCOUNT_ROLES.length; credNumber++) {
    const role = ACCOUNT_ROLES[credNumber];
    const payload = createCredentialPayload(
      {
        ipInfo,
        globalContext,
        arsInfos,
        idObject: identityObject,
        revealedAttributes: [],
        credNumber,
        seedAsHex,
        net: "Testnet",
        identityIndex: IDENTITY_INDEX,
      },
      expiry,
    );
    const signingKey = hd.getAccountSigningKey(ipIndex, IDENTITY_INDEX, credNumber).toString("hex");
    const signature = await signCredentialTransaction(payload, signingKey);
    const raw = serializeCredentialDeploymentPayload([signature], payload);
    const hash = await client.sendCredentialDeploymentTransaction(raw, expiry);
    const expected = getCredentialDeploymentTransactionHash(payload, [signature]);
    const address = AccountAddress.toBase58(getAccountAddress(payload.unsignedCdi.credId));
    console.log(
      `${role}: deployment sent, tx ${TransactionHash.toHexString(hash)} (matches local hash: ${expected === TransactionHash.toHexString(hash)}), account ${address}`,
    );

    // Wait for finalization and confirm the account was created.
    let summaryType = "";
    for (let i = 0; i < 40; i++) {
      const status: any = await client.getBlockItemStatus(hash);
      if (status.status === "finalized") {
        summaryType = status.outcome?.summary?.type ?? "<unknown>";
        break;
      }
      await sleep(3000);
    }
    console.log(`${role}: finalized, outcome type = ${summaryType}`);
    if (summaryType !== "accountCreation") {
      throw new Error(`Credential deployment for ${role} did not create an account (outcome: ${summaryType})`);
    }
    created.push({ role, address, credId: payload.unsignedCdi.credId });
    (state.accounts as Record<string, unknown>)[role] = {
      address,
      credId: payload.unsignedCdi.credId,
      credentialIndexOnIdentity: credNumber,
      deploymentTx: TransactionHash.toHexString(hash),
      randomness: payload.randomness,
    };
  }

  // ---- 5. Faucet (before any other transaction touches these accounts) -----
  for (const { role, address } of created) {
    const res = await fetch(`${WALLET_PROXY}/v0/testnetGTUDrop/${address}`, { method: "PUT" });
    console.log(`${role}: faucet PUT -> HTTP ${res.status}`);
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      console.log(`${role}: faucet response: ${t.slice(0, 200)}`);
    }
  }
  await sleep(FAUCET_DELAY_MS);

  // ---- 6. Key files (wallet export format) ----------------------------------
  for (let credNumber = 0; credNumber < created.length; credNumber++) {
    const { role, address, credId } = created[credNumber];
    const signKey = hd.getAccountSigningKey(ipIndex, IDENTITY_INDEX, credNumber).toString("hex");
    const verifyKey = hd.getAccountPublicKey(ipIndex, IDENTITY_INDEX, credNumber).toString("hex");
    const file = {
      type: "concordium-browser-wallet",
      v: 0,
      environment: "testnet",
      value: {
        address,
        accountKeys: {
          keys: {
            "0": { keys: { "0": { signKey, verifyKey } }, threshold: 1 },
          },
          threshold: 1,
        },
        credentials: { "0": credId },
      },
    };
    const filePath = path.join(outDir, `${role}.keys.json`);
    writeFileSync(filePath, JSON.stringify(file, null, 2), { mode: 0o600 });
    console.log(`${role}: key file written (${filePath})`);
  }
  writeFileSync(path.join(outDir, "creation-state.json"), JSON.stringify(state, null, 2), { mode: 0o600 });
  console.log("creation state written (identity object + per-account metadata)");

  // ---- 7. Verify via the normal loader + node --------------------------------
  process.env.CCD_KEYS_DIR = outDir;
  const accounts = loadAllAccounts();
  for (const role of ACCOUNT_ROLES) {
    const acct = accounts[role];
    const info = await client.getAccountInfo(acct.address);
    console.log(`${role.padEnd(9)} ${acct.addressBase58}  ${CcdAmount.toCcd(info.accountAmount)} CCD`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
