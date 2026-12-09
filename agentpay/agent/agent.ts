/**
 * AgentPay agent — pays tUSD8 invoices on the owner's behalf, inside the vault's rails.
 *
 * How it works:
 *  - Merchants share signed invoice quotes as payment links. Whoever runs this agent
 *    drops those quote files (JSON: quote + merchant signature) into INBOX_DIR.
 *  - For each quote the agent verifies, off-chain, that the EIP-712 signature really
 *    comes from the quoted payee, that the invoice is still unpaid on-chain, and that
 *    every vault guard passes (merchant allowlisted, per-invoice cap, daily cap,
 *    not paused) — then calls AgentVault.agentPay, which re-checks everything on-chain.
 *  - Paid quotes are archived with their transaction hash; failures are retried on the
 *    next poll up to MAX_ATTEMPTS, then parked in the failed folder. Nothing is ever
 *    paid twice: the checkout itself enforces one payment per order id.
 *
 * Env: RPC_URL, CHAIN_ID, AGENT_PRIVATE_KEY, CHECKOUT_ADDRESS, VAULT_ADDRESS,
 *      INBOX_DIR (default ./inbox), POLL_MS (default 5000), DRY_RUN=1 to only simulate.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  createPublicClient,
  createWalletClient,
  http,
  recoverTypedDataAddress,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC_URL = process.env.RPC_URL ?? "http://127.0.0.1:8545";
const CHAIN_ID = Number(process.env.CHAIN_ID ?? 31337);
const CHECKOUT = required("CHECKOUT_ADDRESS") as Address;
const VAULT = required("VAULT_ADDRESS") as Address;
const INBOX = process.env.INBOX_DIR ?? "./inbox";
const POLL_MS = Number(process.env.POLL_MS ?? 5000);
const DRY_RUN = process.env.DRY_RUN === "1";
const MAX_ATTEMPTS = 3;

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

const checkoutAbi = [
  { type: "function", name: "isPaid", stateMutability: "view", inputs: [{ name: "orderId", type: "bytes32" }], outputs: [{ type: "bool" }] },
] as const;

const vaultAbi = [
  { type: "function", name: "merchantAllowed", stateMutability: "view", inputs: [{ name: "merchant", type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "perInvoiceCap", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "dailyCap", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "spentToday", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "paused", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  {
    type: "function", name: "agentPay", stateMutability: "nonpayable",
    inputs: [
      { name: "quote", type: "tuple", components: [
        { name: "orderId", type: "bytes32" }, { name: "payee", type: "address" },
        { name: "amount", type: "uint256" }, { name: "expiry", type: "uint64" },
        { name: "salt", type: "bytes32" } ] },
      { name: "signature", type: "bytes" },
    ],
    outputs: [],
  },
] as const;

interface QuoteFile {
  quote: { orderId: Hex; payee: Address; amount: string; expiry: number; salt: Hex };
  signature: Hex;
}

const chain = { id: CHAIN_ID, name: "agentpay", nativeCurrency: { name: "t", symbol: "t", decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } } as const;
const pub = createPublicClient({ chain, transport: http(RPC_URL) });
const account = privateKeyToAccount(required("AGENT_PRIVATE_KEY") as Hex);
const wallet = createWalletClient({ account, chain, transport: http(RPC_URL) });

const attempts = new Map<string, number>();

async function verifyQuoteSignature(q: QuoteFile): Promise<boolean> {
  const signer = await recoverTypedDataAddress({
    domain: { name: "AgentPay", version: "1", chainId: CHAIN_ID, verifyingContract: CHECKOUT },
    types: {
      Quote: [
        { name: "orderId", type: "bytes32" }, { name: "payee", type: "address" },
        { name: "amount", type: "uint256" }, { name: "expiry", type: "uint64" },
        { name: "salt", type: "bytes32" },
      ],
    },
    primaryType: "Quote",
    message: { orderId: q.quote.orderId, payee: q.quote.payee, amount: BigInt(q.quote.amount), expiry: BigInt(q.quote.expiry), salt: q.quote.salt },
    signature: q.signature,
  });
  return signer.toLowerCase() === q.quote.payee.toLowerCase();
}

async function processFile(file: string): Promise<void> {
  const full = path.join(INBOX, file);
  const q = JSON.parse(await fs.readFile(full, "utf8")) as QuoteFile;
  const amount = BigInt(q.quote.amount);
  const tag = `${q.quote.orderId.slice(0, 10)}…`;

  if (!(await verifyQuoteSignature(q))) return park(file, "failed", "signature does not match payee");
  if (await pub.readContract({ address: CHECKOUT, abi: checkoutAbi, functionName: "isPaid", args: [q.quote.orderId] }))
    return park(file, "paid", "already paid on-chain");
  if (BigInt(q.quote.expiry) < BigInt(Math.floor(Date.now() / 1000))) return park(file, "failed", "quote expired");

  const [allowed, perCap, dailyCap, spent, paused] = await Promise.all([
    pub.readContract({ address: VAULT, abi: vaultAbi, functionName: "merchantAllowed", args: [q.quote.payee] }),
    pub.readContract({ address: VAULT, abi: vaultAbi, functionName: "perInvoiceCap" }),
    pub.readContract({ address: VAULT, abi: vaultAbi, functionName: "dailyCap" }),
    pub.readContract({ address: VAULT, abi: vaultAbi, functionName: "spentToday" }),
    pub.readContract({ address: VAULT, abi: vaultAbi, functionName: "paused" }),
  ]);
  if (paused) return retry(file, "vault is paused");
  if (!allowed) return park(file, "failed", `merchant ${q.quote.payee} not allowlisted`);
  if (amount > perCap) return park(file, "failed", `amount ${amount} over per-invoice cap ${perCap}`);
  if (spent + amount > dailyCap) return retry(file, `daily cap would break (spent ${spent} + ${amount} > ${dailyCap})`);

  if (DRY_RUN) {
    console.log(`[dry-run] would pay ${tag}: ${amount} to ${q.quote.payee}`);
    return park(file, "paid", "dry-run only");
  }
  const hash = await wallet.writeContract({
    address: VAULT, abi: vaultAbi, functionName: "agentPay",
    args: [{ orderId: q.quote.orderId, payee: q.quote.payee, amount, expiry: BigInt(q.quote.expiry), salt: q.quote.salt }, q.signature],
  });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") return retry(file, `tx ${hash} reverted`);
  console.log(`paid ${tag}: ${amount} to ${q.quote.payee} — tx ${hash}`);
  await park(file, "paid", `tx ${hash}`);
}

async function park(file: string, folder: "paid" | "failed", note: string): Promise<void> {
  const dir = path.join(INBOX, folder);
  await fs.mkdir(dir, { recursive: true });
  await fs.rename(path.join(INBOX, file), path.join(dir, file));
  console.log(`${folder}: ${file} (${note})`);
}

function retry(file: string, why: string): void {
  const n = (attempts.get(file) ?? 0) + 1;
  attempts.set(file, n);
  console.log(`retry ${n}/${MAX_ATTEMPTS}: ${file} (${why})`);
  if (n >= MAX_ATTEMPTS) void park(file, "failed", why);
}

async function tick(): Promise<void> {
  await fs.mkdir(INBOX, { recursive: true });
  const files = (await fs.readdir(INBOX)).filter((f) => f.endsWith(".json"));
  for (const f of files) {
    try { await processFile(f); } catch (e) { retry(f, e instanceof Error ? e.message : String(e)); }
  }
}

console.log(`AgentPay agent ${account.address} watching ${INBOX} (checkout ${CHECKOUT}, vault ${VAULT})`);
for (;;) {
  await tick();
  await new Promise((r) => setTimeout(r, POLL_MS));
}
