// AgentPay web UI — vanilla ES module + viem (CDN). No build step.
// Configure the deployment by editing config.js (window.AGENTPAY_CONFIG).
import {
  createPublicClient,
  createWalletClient,
  custom,
  http,
  parseUnits,
  formatUnits,
  keccak256,
  toHex,
} from "https://esm.sh/viem@2.21.0";

const CFG = window.AGENTPAY_CONFIG;
const $ = (id) => document.getElementById(id);

const tokenAbi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "v", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "o", type: "address" }, { name: "s", type: "address" }], outputs: [{ type: "uint256" }] },
];
const registryAbi = [
  { type: "function", name: "resolve", stateMutability: "view", inputs: [{ name: "n", type: "string" }], outputs: [{ type: "address" }] },
  { type: "function", name: "nameOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "string" }] },
  { type: "function", name: "registerName", stateMutability: "nonpayable", inputs: [{ name: "n", type: "string" }], outputs: [] },
];
const checkoutAbi = [
  { type: "function", name: "isPaid", stateMutability: "view", inputs: [{ name: "o", type: "bytes32" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "paymentOf", stateMutability: "view", inputs: [{ name: "o", type: "bytes32" }], outputs: [{ type: "tuple", components: [
    { name: "payer", type: "address" }, { name: "payee", type: "address" },
    { name: "amount", type: "uint256" }, { name: "paidAt", type: "uint64" }] }] },
  { type: "function", name: "announceInvoice", stateMutability: "nonpayable", inputs: [
    { name: "q", type: "tuple", components: quoteComponents() }, { name: "sig", type: "bytes" }], outputs: [] },
  { type: "function", name: "pay", stateMutability: "nonpayable", inputs: [
    { name: "q", type: "tuple", components: quoteComponents() }, { name: "sig", type: "bytes" }], outputs: [] },
  { type: "event", name: "Paid", inputs: [
    { name: "orderId", type: "bytes32", indexed: true }, { name: "payer", type: "address", indexed: true },
    { name: "payee", type: "address", indexed: true }, { name: "amount", type: "uint256" }] },
];
const vaultAbi = [
  { type: "function", name: "agent", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "perInvoiceCap", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "dailyCap", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "spentToday", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "paused", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { type: "event", name: "AgentPaid", inputs: [
    { name: "orderId", type: "bytes32", indexed: true }, { name: "agent", type: "address", indexed: true },
    { name: "payee", type: "address", indexed: true }, { name: "amount", type: "uint256" }] },
];
function quoteComponents() {
  return [
    { name: "orderId", type: "bytes32" }, { name: "payee", type: "address" },
    { name: "amount", type: "uint256" }, { name: "expiry", type: "uint64" },
    { name: "salt", type: "bytes32" },
  ];
}

const chain = {
  id: CFG.chainId, name: CFG.chainName,
  nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: [CFG.rpcUrl] } },
  blockExplorers: CFG.explorerUrl ? { default: { name: "explorer", url: CFG.explorerUrl } } : undefined,
};
const pub = createPublicClient({ chain, transport: http(CFG.rpcUrl) });
let wallet = null;
let account = null;

function log(el, msg) { el.textContent += `${msg}\n`; el.scrollTop = el.scrollHeight; }
function fmt(units) { return `${formatUnits(units, CFG.decimals)} tUSD8`; }
function txLink(hash) { return CFG.explorerUrl ? `${CFG.explorerUrl}/tx/${hash}` : hash; }

async function connect() {
  if (!window.ethereum) { alert("No injected wallet found. Install MetaMask or use a wallet browser."); return; }
  wallet = createWalletClient({ chain, transport: custom(window.ethereum) });
  [account] = await wallet.requestAddresses();
  try {
    await wallet.switchChain({ id: CFG.chainId });
  } catch {
    await wallet.addChain({ chain });
    await wallet.switchChain({ id: CFG.chainId });
  }
  $("account").textContent = account;
  const bal = await pub.readContract({ address: CFG.token, abi: tokenAbi, functionName: "balanceOf", args: [account] });
  $("balance").textContent = fmt(bal);
  const name = await pub.readContract({ address: CFG.registry, abi: registryAbi, functionName: "nameOf", args: [account] });
  $("myName").textContent = name || "(no name registered)";
  refreshVault();
}

// ---------- Merchant: create a signed invoice ----------
async function createInvoice() {
  const out = $("merchantLog");
  const amount = parseUnits($("invAmount").value || "0", CFG.decimals);
  if (amount <= 0n) { log(out, "amount must be > 0"); return; }
  const label = $("invLabel").value || `invoice-${Date.now()}`;
  const expiry = BigInt(Math.floor(Date.now() / 1000) + Number($("invExpiry").value || 1440) * 60);
  const quote = {
    orderId: keccak256(toHex(label)),
    payee: account,
    amount,
    expiry,
    salt: keccak256(toHex(`salt-${Date.now()}-${Math.random()}`)),
  };
  const signature = await wallet.signTypedData({
    account,
    domain: { name: "AgentPay", version: "1", chainId: CFG.chainId, verifyingContract: CFG.checkout },
    types: { Quote: quoteComponents() },
    primaryType: "Quote",
    message: quote,
  });
  const payload = { quote: { ...quote, amount: amount.toString(), expiry: Number(expiry) }, signature };
  const link = `${location.origin}${location.pathname}#pay=${btoa(JSON.stringify(payload))}`;
  $("payLink").value = link;
  log(out, `invoice created: order ${quote.orderId}`);
  log(out, `amount ${fmt(amount)} — share the payment link, or announce it on-chain.`);
  window._lastQuote = { quote, signature };
}

async function announceInvoice() {
  const out = $("merchantLog");
  const { quote, signature } = window._lastQuote ?? {};
  if (!quote) { log(out, "create an invoice first"); return; }
  const hash = await wallet.writeContract({ address: CFG.checkout, abi: checkoutAbi, functionName: "announceInvoice", args: [quote, signature], account });
  log(out, `announced: ${txLink(hash)}`);
  watchPayment(quote.orderId, out);
}

async function watchPayment(orderId, out) {
  for (let i = 0; i < 120; i++) {
    const paid = await pub.readContract({ address: CFG.checkout, abi: checkoutAbi, functionName: "isPaid", args: [orderId] });
    if (paid) {
      const p = await pub.readContract({ address: CFG.checkout, abi: checkoutAbi, functionName: "paymentOf", args: [orderId] });
      log(out, `PAID ✓ ${fmt(p.amount)} from ${p.payer} at ${new Date(Number(p.paidAt) * 1000).toISOString()}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
  log(out, "still unpaid after 10 minutes of watching.");
}

// ---------- Payer: open a payment link, check the payee, pay ----------
async function loadFromLink() {
  const out = $("payerLog");
  const raw = location.hash.startsWith("#pay=") ? location.hash.slice(5) : $("payLinkInput").value.split("#pay=")[1];
  if (!raw) { log(out, "no payment link found"); return; }
  const payload = JSON.parse(atob(raw));
  const q = payload.quote;
  window._payQuote = {
    quote: { orderId: q.orderId, payee: q.payee, amount: BigInt(q.amount), expiry: BigInt(q.expiry), salt: q.salt },
    signature: payload.signature,
  };
  const name = await pub.readContract({ address: CFG.registry, abi: registryAbi, functionName: "nameOf", args: [q.payee] });
  $("payeeName").textContent = name || "(unregistered address — check carefully)";
  $("payeeAddr").textContent = q.payee;
  $("payAmount").textContent = fmt(BigInt(q.amount));
  $("payExpiry").textContent = new Date(q.expiry * 1000).toISOString();
  const paid = await pub.readContract({ address: CFG.checkout, abi: checkoutAbi, functionName: "isPaid", args: [q.orderId] });
  $("payStatus").textContent = paid ? "PAID ✓" : "UNPAID";
  log(out, paid ? "this invoice is already paid." : "invoice loaded. Verify the name above is who you expect, then pay.");
}

async function payInvoice() {
  const out = $("payerLog");
  const { quote, signature } = window._payQuote ?? {};
  if (!quote) { log(out, "load a payment link first"); return; }
  const allowance = await pub.readContract({ address: CFG.token, abi: tokenAbi, functionName: "allowance", args: [account, CFG.checkout] });
  if (allowance < quote.amount) {
    const h = await wallet.writeContract({ address: CFG.token, abi: tokenAbi, functionName: "approve", args: [CFG.checkout, quote.amount], account });
    log(out, `approved: ${txLink(h)}`);
    await pub.waitForTransactionReceipt({ hash: h });
  }
  const hash = await wallet.writeContract({ address: CFG.checkout, abi: checkoutAbi, functionName: "pay", args: [quote, signature], account });
  log(out, `paying: ${txLink(hash)}`);
  await pub.waitForTransactionReceipt({ hash });
  $("payStatus").textContent = "PAID ✓";
  log(out, "payment confirmed. The Paid event is your on-chain receipt.");
}

async function registerMyName() {
  const out = $("merchantLog");
  const name = $("myNameInput").value.trim();
  if (!name) return;
  const hash = await wallet.writeContract({ address: CFG.registry, abi: registryAbi, functionName: "registerName", args: [name], account });
  log(out, `name "${name}" registered: ${txLink(hash)}`);
}

// ---------- Agent vault panel (read-only) ----------
// Aevum caps eth_getLogs at 1,000 blocks per call — always read events in chunks.
async function getLogsChunked(params) {
  const latest = await pub.getBlockNumber();
  const from = CFG.deployBlock ?? 0n;
  const all = [];
  for (let start = from; start <= latest; start += 900n) {
    const end = start + 899n > latest ? latest : start + 899n;
    all.push(...(await pub.getLogs({ ...params, fromBlock: start, toBlock: end })));
  }
  return all;
}

async function refreshVault() {
  if (!CFG.vault) return;
  const [agent, perCap, dailyCap, spent, paused, bal] = await Promise.all([
    pub.readContract({ address: CFG.vault, abi: vaultAbi, functionName: "agent" }),
    pub.readContract({ address: CFG.vault, abi: vaultAbi, functionName: "perInvoiceCap" }),
    pub.readContract({ address: CFG.vault, abi: vaultAbi, functionName: "dailyCap" }),
    pub.readContract({ address: CFG.vault, abi: vaultAbi, functionName: "spentToday" }),
    pub.readContract({ address: CFG.vault, abi: vaultAbi, functionName: "paused" }),
    pub.readContract({ address: CFG.token, abi: tokenAbi, functionName: "balanceOf", args: [CFG.vault] }),
  ]);
  $("vaultState").textContent =
    `agent ${agent}\nbalance ${fmt(bal)}\nper-invoice cap ${fmt(perCap)} · daily cap ${fmt(dailyCap)}\n` +
    `spent today ${fmt(spent)} · paused ${paused}`;
  const logs = await getLogsChunked({ address: CFG.vault, event: vaultAbi[5] });
  $("vaultEvents").textContent = logs
    .slice(-10)
    .map((l) => `order ${l.args.orderId.slice(0, 10)}… → ${l.args.payee} : ${fmt(l.args.amount)} (tx ${l.transactionHash.slice(0, 10)}…)`)
    .join("\n") || "(no agent payments yet)";
}

$("connect").onclick = connect;
$("createInvoice").onclick = () => createInvoice().catch((e) => log($("merchantLog"), `error: ${e.message}`));
$("announceInvoice").onclick = () => announceInvoice().catch((e) => log($("merchantLog"), `error: ${e.message}`));
$("registerName").onclick = () => registerMyName().catch((e) => log($("merchantLog"), `error: ${e.message}`));
$("loadLink").onclick = () => loadFromLink().catch((e) => log($("payerLog"), `error: ${e.message}`));
$("payNow").onclick = () => payInvoice().catch((e) => log($("payerLog"), `error: ${e.message}`));
$("refreshVault").onclick = () => refreshVault().catch((e) => { $("vaultState").textContent = `error: ${e.message}`; });
if (location.hash.startsWith("#pay=")) loadFromLink().catch(() => {});
if (CFG.vault) refreshVault().catch(() => {});
