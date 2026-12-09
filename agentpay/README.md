# AgentPay — invoices an AI agent can pay, inside rails you set

**Aevum Builder Challenge #1** · tUSD8 payments on **Aevum Testnet (chain 44005)**

**Live demo:** https://sirfitoo10.github.io/aevum-agentpay-invoice/ · **Demo video:** https://www.youtube.com/watch?v=_9tdaDZNGds · **DoraHacks Build:** https://dorahacks.io/build/52278

AgentPay is an invoice payment flow that runs end-to-end — *"I want to pay" → "Paid,
verified, and recorded"* — for two kinds of payers:

1. **A human**, who opens a payment link, sees the payee's **registered name** (not just a
   raw address), and pays an amount that is **locked into the merchant's own signature** —
   it cannot be altered, discounted, or redirected.
2. **An AI agent**, which pays invoices autonomously from a vault whose limits are enforced
   **on-chain**: allowlisted merchants only, a cap per invoice, a cap per day, and an owner
   pause/revoke switch. The agent's key can do nothing else with the money.

## The problem this fixes

The official starter kit's `Checkout` is deliberately minimal — and its own documentation
warns about the consequence: *anyone can pay any order with any amount*, so
`pay(orderId, 1)` marks an invoice "paid" for 0.000001 tUSD8 and can front-run the real
buyer. An app built on `isPaid` alone can be cheated.

AgentPay removes the flaw at the root: **there is no caller-supplied amount or payee.**
Every invoice is a `Quote` — `(orderId, payee, amount, expiry, salt)` — signed by the payee
with EIP-712. The checkout contract recovers the signer and only settles if the signer *is*
the payee. A payment that doesn't match the merchant's quote cannot exist.

## How it works

```
Merchant                          Payer (human)                Agent (autonomous)
   │  register name ─────────────► PayeeRegistry                    │
   │  sign Quote (EIP-712) ──────► payment link / QR                │
   │                               check name, pay ──► InvoiceCheckout ──► merchant paid
   │                                                            ▲
   └─ quote file ─► agent inbox ─► agent verifies signature, ───┘
                                   checks vault guards, calls
                                   AgentVault.agentPay (caps enforced on-chain)
```

- **`PayeeRegistry`** — confirmation of payee. A name (`sari-roti`) maps to exactly one
  address; payers see *who* they are paying before signing. (Per the starter kit's own
  guidance, QDay's ERC-8004 registry is still in internal testing and not open for this
  challenge, so the name→address mapping lives in this contract, as the kit instructs.)
- **`InvoiceCheckout`** — settles signed quotes in tUSD8, exactly once per order id.
  Two rails: `pay` (approve + pay) and `payWithAuthorization` (EIP-3009 gasless — the payer
  signs off-chain, a relayer submits; the authorization nonce is bound to the order id so it
  can only ever settle that invoice). `paymentOf(orderId)` is the verifiable receipt; the
  `Paid` event is the audit trail.
- **`AgentVault`** — the owner funds it and sets the rules (`setAgent`, per-invoice cap,
  daily cap, merchant allowlist, `setPaused`, `revokeAgent`, `withdraw`). `agentPay`
  re-checks every guard on-chain before settling through the checkout.
- **`agent/`** — a TypeScript agent (viem). It watches an inbox of quote files, verifies
  each signature off-chain, re-reads the vault guards, pays, and archives the quote with
  its transaction hash. Retries are bounded; a paid invoice can never be paid twice.
- **`web/`** — a no-build static UI (vanilla JS + viem): merchant signs invoices and
  watches them flip to PAID; payers resolve the payee name and pay; anyone can inspect the
  vault's limits and recent agent payments. Event reads are chunked at 900 blocks because
  Aevum caps `eth_getLogs` at 1,000 blocks per call.

## Quickstart — full local rehearsal (no testnet needed)

Needs Foundry and Node 22+ / pnpm. Dependencies are not committed (`lib/` is
gitignored) — install them first:

```bash
forge install OpenZeppelin/openzeppelin-contracts@v5.1.0 foundry-rs/forge-std@v1.9.6
```

```bash
# 1. Contracts: build + 20 unit tests
forge build && forge test

# 2. Local chain with Aevum's EVM rules (Shanghai — never Cancun)
anvil --hardfork shanghai --port 8545

# 3. Deploy the stack (deploys a MockUSD8 locally; on Aevum set TOKEN_ADDRESS to tUSD8)
forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 --broadcast \
  --private-key <anvil account 0 key>

# 4. Arm the vault with cast: fund it, setAgent(agent, perInvoiceCap, dailyCap),
#    setMerchantAllowed(merchant, true); merchant registers a name in PayeeRegistry.

# 5. Merchant creates a signed invoice into the agent's inbox
cd agent && pnpm install
MERCHANT_PRIVATE_KEY=… CHECKOUT_ADDRESS=… CHAIN_ID=31337 AMOUNT=250000 \
  ORDER_LABEL="invoice-001" OUT=inbox/invoice-1.json npx tsx make-quote.ts

# 6. Run the agent — it pays the invoice through the vault
RPC_URL=http://127.0.0.1:8545 CHAIN_ID=31337 AGENT_PRIVATE_KEY=… \
  CHECKOUT_ADDRESS=… VAULT_ADDRESS=… npx tsx agent.ts
```

This exact rehearsal was run during development: the merchant's balance increased by
exactly the quoted amount, `isPaid` flipped to true, the vault's daily spend counter
matched — and a run with the *wrong* agent key was rejected by the vault (`NotAgent`).

## Deploy to Aevum Testnet

```bash
cast wallet import aevum-deployer --interactive   # a TEST-ONLY wallet key
# fund it: Discord faucet (1 tQDAY + 5 tUSD8) or https://faucet.qday.info
TOKEN_ADDRESS=0x456569838f1d43009A91ebA4263147Afd7233483 \
  forge script script/Deploy.s.sol --rpc-url aevum --broadcast --legacy \
  --account aevum-deployer
```

Then put the three contract addresses + deploy block into `web/config.js` and serve
`web/` statically. Aevum notes that matter (from the starter kit): Shanghai EVM only
(`evm_version = "shanghai"` is pinned in `foundry.toml` and the bytecode is checked with
the kit's `check-shanghai.mjs`), legacy transactions, HTTPS polling (no WebSocket RPC),
1,000-block log limit, and explorer contract verification is not available yet — so
addresses + the exact commit are published here instead.

**Deployment (Aevum Testnet, chain 44005)** — deployed 2026-11-28 from
`0xFB1E16be397Bd41fc77eF84126F15e1186f6F178` at block 4328295:

- PayeeRegistry: [0x49CeaB89f42000De4A4Ca47eAcFed4A862C2873B](https://explorer-test.qday.info/address/0x49CeaB89f42000De4A4Ca47eAcFed4A862C2873B) — deploy tx [0xe84bb7ce…f8f90](https://explorer-test.qday.info/tx/0xe84bb7ce1a43bccd12a4e4efc130192ee81f333a6ba2c1adaa5b2e86d04f8f90)
- InvoiceCheckout: [0x2B669e3EA29cf2f9e7D30723E95a033eD0CFA1DA](https://explorer-test.qday.info/address/0x2B669e3EA29cf2f9e7D30723E95a033eD0CFA1DA) — deploy tx [0xbf2409bc…df88c](https://explorer-test.qday.info/tx/0xbf2409bc862e507431585618d11c887dc7af6aa467123f5e0e31be09b66df88c)
- AgentVault: [0x103a6945b079636b7EC00a0172341Ff2C1E8d3bB](https://explorer-test.qday.info/address/0x103a6945b079636b7EC00a0172341Ff2C1E8d3bB) — deploy tx [0x550babf3…6f207a](https://explorer-test.qday.info/tx/0x550babf3812643a0be02cf66b819a543cb9795590508dfc5533ef797556c207a)

**Live demo on testnet** (real tUSD8, deployer acting as payee + agent for the demo):
name `agentpay-demo` registered ([tx](https://explorer-test.qday.info/tx/0xd733abbb79ce99aac788c7ae3511307c702baa8f4309765a7c544ec512e21e63)),
vault funded with 2 tUSD8 ([tx](https://explorer-test.qday.info/tx/0x507d8fe6b966e26e19229f2617ce0fc8770c4531c66eb654b38cd15ace0cc590)),
agent set with a 1 tUSD8 per-invoice cap and 2 tUSD8 daily cap
([tx](https://explorer-test.qday.info/tx/0x7bf06834da1279dfc3456b450575f5d80dcf2760013853def1f5212bceac5b2b)).
Two invoices were then announced and paid by the agent within its caps:
0.5 tUSD8 ([announce](https://explorer-test.qday.info/tx/0x89b1ba066bd7bbc8466906838a47b810a7b84bf136e837f86bba5a46e30c1dbc) ·
[agentPay](https://explorer-test.qday.info/tx/0x8bda04969e1830b2130b24e5130f849be5a7465a206cdfb898a6ed286720afdb))
and 0.25 tUSD8 ([announce](https://explorer-test.qday.info/tx/0x977460c975e7d1c39e1ad6c9d9a8cc5e0de4c16f6a10e2f2df0b4acddef5d7c7) ·
[agentPay](https://explorer-test.qday.info/tx/0x81c255519b37a9248c88ede585798f74d53b29957d747c05b259b7168f5d5654)).
Both read `isPaid = true` on-chain; the vault ends holding 1.25 tUSD8 with
`spentToday = 0.75 tUSD8`.

## Safety & controls checklist (what the contracts enforce)

- Amount + payee come only from the payee's EIP-712 signature — no front-running a
  "paid" flag with dust, no redirecting a payment.
- Quotes expire; an expired quote reverts (`QuoteExpired`).
- One payment per order id, ever (`AlreadyPaid`); the agent additionally archives paid
  quotes and re-checks `isPaid` before every attempt (idempotent retries).
- Gasless authorizations are bound to one order id and to this contract as the only
  possible puller (`receiveWithAuthorization`).
- The agent can only settle allowlisted merchants' invoices, under per-invoice and daily
  caps that accumulate on-chain; the owner can pause or revoke instantly and withdraw.
- No private keys in this repo; deployer/relayer/agent keys are test-only wallets held in
  local keystores / env, never committed.

## A note on agent authority (scoped grants, session keys, identity)

AgentPay deliberately enforces the agent's authority **on-chain in `AgentVault`**
rather than through an ERC-4337 smart account with session keys. The security
property is the same — a scoped, revocable capability: the agent's key can *only*
settle allowlisted merchants' signed quotes, under a per-invoice cap and a daily
cap, and the owner can pause or revoke it instantly. The difference is where the
enforcement lives: in the vault contract, so it holds no matter which wallet
software the agent runs, and it needs no account-abstraction infrastructure on
the target chain. Likewise, `PayeeRegistry` is the identity primitive — a unique,
human-readable name→address binding (confirmation of payee) — standing in for
QDay's ERC-8004 registry, which the starter kit states is not open for this
challenge. The gasless rail (`payWithAuthorization`, EIP-3009) is the sponsored
transaction: the payer signs off-chain and a relayer submits and pays the gas.

## Roadmap

- **ERC-8004 integration** — resolve payee names against QDay's ERC-8004 registry
  once it opens, keeping `PayeeRegistry` as the fallback.
- **Recurring invoices** — standing quotes for subscriptions and payroll-style
  schedules, paid by the agent inside the same caps.
- **Multi-agent vaults** — several agents per vault, each with its own caps and
  merchant allowlist, plus per-agent spend reporting.
- **Merchant tooling** — invoice dashboard, payment webhooks and CSV receipts so
  settlements drop straight into accounting software.
- **Mainnet path** — audited contracts, then deployment on Aevum mainnet with a
  production stablecoin.

## Path to scale & business model

The pattern is token- and chain-agnostic: any ERC-20 stablecoin, any EVM chain,
the same three contracts. The first users are the ones who already feel the pain
— freelancers and agencies whose clients pay late, marketplaces settling seller
invoices, and AI-agent operators who need to pay for services without handing an
agent an unrestricted wallet. Revenue: a small per-settlement fee (0.1–0.25%) on
agent-paid invoices, a SaaS tier for teams running multiple agent vaults
(dashboards, webhooks, reporting), and a relayer margin on gasless payments.
Distribution follows the agent ecosystem itself: every agent framework needs a
way to pay, and a capped vault is the piece they cannot safely improvise.

## Stack & credits

Solidity 0.8.24 (Shanghai) · Foundry · OpenZeppelin Contracts · TypeScript + viem ·
MockUSD8 and the checkout pattern are adapted from the MIT-licensed
[Aevum starter kit](https://github.com/qday-io/aevum-starter-kit) by QDay (see NOTICE);
all other code was written for this challenge during the build window (Nov 16 – Dec 11,
2026) and is MIT-licensed (see LICENSE).
