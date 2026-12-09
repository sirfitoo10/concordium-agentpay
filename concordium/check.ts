/**
 * Hour-0 wiring check (RUNBOOK): proves key loading, node connectivity and
 * faucet balances for all four role accounts. Prints addresses + balances
 * only - never key material.
 *
 *   CCD_KEYS_DIR=./keys npx tsx check.ts
 */

import { CcdAmount } from "@concordium/web-sdk";
import { loadAllAccounts, makeClient } from "./accounts.js";
import { ACCOUNT_ROLES } from "./config.js";

async function main(): Promise<void> {
  const client = makeClient();
  const consensus = await client.getConsensusStatus();
  console.log(`node OK - last finalized block height ${consensus.lastFinalizedBlockHeight}`);
  const accounts = loadAllAccounts();
  for (const role of ACCOUNT_ROLES) {
    const acct = accounts[role];
    const info = await client.getAccountInfo(acct.address);
    const ccd = CcdAmount.toCcd(info.accountAmount);
    console.log(`${role.padEnd(9)} ${acct.addressBase58}  ${ccd} CCD`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
