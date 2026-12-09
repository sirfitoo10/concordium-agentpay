/**
 * Account handling via @concordium/web-sdk (v12).
 *
 * The user creates the testnet identity + accounts in the Concordium Browser
 * Wallet (testnet IP - no documents), claims faucet CCD, and exports each
 * account's keys to a file. This module only LOADS those exports and builds
 * signers. It never creates accounts or identities (issuance is wallet-only),
 * never prints key material, and fails loudly on any mismatch.
 *
 * Key files live in CCD_KEYS_DIR (see config.ts), one per role:
 *   owner.keys.json / agent.keys.json / merchant.keys.json / sponsor.keys.json
 * An explicit per-role override is honoured: CCD_<ROLE>_KEYS_PATH.
 * If CCD_<ROLE>_ADDRESS is set, it must match the address inside the export.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import {
  AccountAddress,
  buildAccountSigner,
  parseSimpleWallet,
  parseWallet,
  type AccountSigner,
  type SimpleAccountKeys,
} from "@concordium/web-sdk";
import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";
import { TESTNET_GRPC, keysDir, type AccountRole } from "./config.js";

export interface LoadedAccount {
  role: AccountRole;
  /** Base58Check account address, taken from the wallet export itself. */
  address: AccountAddress.Type;
  addressBase58: string;
  signer: AccountSigner;
}

function keyFileFor(role: AccountRole): string {
  const override = process.env[`CCD_${role.toUpperCase()}_KEYS_PATH`];
  if (override) return override;
  return path.join(keysDir(), `${role}.keys.json`);
}

/**
 * Build an AccountSigner from a wallet export, accepting both export shapes:
 * the full WalletExportFormat (parseWallet) and the simple format
 * (parseSimpleWallet). Returns the export's own address alongside.
 */
function signerFromExport(raw: string): { signer: AccountSigner; addressBase58: string } {
  try {
    const wallet = parseWallet(raw);
    return { signer: buildAccountSigner(wallet), addressBase58: wallet.value.address };
  } catch {
    // Not the full export format - try the simple wallet format.
  }
  const simple = parseSimpleWallet(raw);
  const keys: SimpleAccountKeys = {};
  for (const [credIdx, cred] of Object.entries(simple.accountKeys.keys)) {
    keys[Number(credIdx)] = {};
    for (const [keyIdx, pair] of Object.entries(cred.keys)) {
      keys[Number(credIdx)][Number(keyIdx)] = pair.signKey;
    }
  }
  return { signer: buildAccountSigner(keys), addressBase58: simple.address };
}

export function loadAccount(role: AccountRole): LoadedAccount {
  const file = keyFileFor(role);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    throw new Error(
      `Cannot read key file for role "${role}" at ${file}. ` +
        "Export the account keys from the Concordium Browser Wallet into CCD_KEYS_DIR first.",
    );
  }
  // Key material stays in memory only - never logged, never re-serialised.
  const { signer, addressBase58 } = signerFromExport(raw);
  const expected = process.env[`CCD_${role.toUpperCase()}_ADDRESS`];
  if (expected && expected !== addressBase58) {
    throw new Error(
      `Address mismatch for role "${role}": env CCD_${role.toUpperCase()}_ADDRESS=${expected} ` +
        `but the key file belongs to ${addressBase58}. Refusing to continue.`,
    );
  }
  return { role, address: AccountAddress.fromBase58(addressBase58), addressBase58, signer };
}

export function loadAllAccounts(): Record<AccountRole, LoadedAccount> {
  return {
    owner: loadAccount("owner"),
    agent: loadAccount("agent"),
    merchant: loadAccount("merchant"),
    sponsor: loadAccount("sponsor"),
  };
}

/** gRPC client for the public testnet node (TLS on port 20000). */
export function makeClient(): ConcordiumGRPCNodeClient {
  return new ConcordiumGRPCNodeClient(
    TESTNET_GRPC.address,
    TESTNET_GRPC.port,
    credentials.createSsl(),
  );
}
