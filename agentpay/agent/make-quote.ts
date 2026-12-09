/**
 * Merchant helper: create a signed invoice quote (a "payment link" as a JSON file).
 * Env: MERCHANT_PRIVATE_KEY, CHECKOUT_ADDRESS, CHAIN_ID, AMOUNT (token base units),
 *      ORDER_LABEL (any string; hashed into the order id), OUT (output file path),
 *      EXPIRY_MINUTES (default 1440).
 */
import { promises as fs } from "node:fs";
import { keccak256, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount(process.env.MERCHANT_PRIVATE_KEY as Hex);
const checkout = process.env.CHECKOUT_ADDRESS as Address;
const chainId = Number(process.env.CHAIN_ID ?? 31337);
const amount = BigInt(process.env.AMOUNT ?? "0");
const expiry = BigInt(Math.floor(Date.now() / 1000) + Number(process.env.EXPIRY_MINUTES ?? 1440) * 60);
const orderId = keccak256(toHex(process.env.ORDER_LABEL ?? `invoice-${Date.now()}`));
const salt = keccak256(toHex(`salt-${Date.now()}-${Math.random()}`));

const signature = await account.signTypedData({
  domain: { name: "AgentPay", version: "1", chainId, verifyingContract: checkout },
  types: {
    Quote: [
      { name: "orderId", type: "bytes32" }, { name: "payee", type: "address" },
      { name: "amount", type: "uint256" }, { name: "expiry", type: "uint64" },
      { name: "salt", type: "bytes32" },
    ],
  },
  primaryType: "Quote",
  message: { orderId, payee: account.address, amount, expiry, salt },
});

const out = process.env.OUT ?? "./quote.json";
await fs.writeFile(out, JSON.stringify({
  quote: { orderId, payee: account.address, amount: amount.toString(), expiry: Number(expiry), salt },
  signature,
}, null, 2));
console.log(`wrote ${out}: order ${orderId} amount ${amount} payee ${account.address}`);
