/**
 * Shared configuration for the AgentPay x Concordium integration.
 *
 * Everything here is TESTNET. Facts marked VERIFIED were confirmed against
 * the official Concordium docs and, on 2026-12-09, against the live hosted
 * Agent Registry MCP service (tools/list + contract_info + builder probes).
 */

export const CONCORDIUM_NETWORK = "testnet" as const;

/** Public testnet gRPC v2 endpoint (TLS). VERIFIED (network_status tool). */
export const TESTNET_GRPC = { address: "grpc.testnet.concordium.com", port: 20000 } as const;

/** Hosted Agent Registry MCP service. VERIFIED live 2026-12-09 (41 tools). */
export const MCP_BASE_URL = "https://agent-registry-mcp.concordium.com";
export const MCP_ENDPOINT = `${MCP_BASE_URL}/mcp`; // JSON-RPC 2.0 (tools/list, tools/call)

/**
 * Registry contracts on TESTNET. VERIFIED live 2026-12-09 via the MCP
 * `contract_info` tool. (Mainnet is CIS-8004 <10082,0> / CIS-8 <10081,0> -
 * do NOT reuse mainnet addresses here.) register.ts re-reads these from
 * `contract_info` at runtime and only falls back to these constants.
 */
export const CIS8004_TESTNET = { index: 12802, subindex: 0 } as const;
export const CIS8_TESTNET = { index: 12801, subindex: 0 } as const;

/** Explorer for submission links. VERIFIED (contract_info.explorer_base). */
export const EXPLORER_BASE = "https://testnet.ccdscan.io";

/**
 * CAIP-2 network id for Concordium testnet (also the chain component of the
 * badge extension's ccd: URIs). VERIFIED (x402 SDK listings + live card).
 */
export const CCD_TESTNET_CAIP2 = "ccd:4221332d34e1694168c2a0c0b3fd0f27" as const;

/** CCD has 6 decimals: 1 CCD = 1_000_000 microCCD. */
export const MICROCCD_PER_CCD = 1_000_000n;

/** The AgentPay agent's Aevum (EVM) chain id and address - the CIS-8 external key. */
export const AEVUM_CHAIN_ID = 44005;
export const AEVUM_NAMESPACE = `eip155:${AEVUM_CHAIN_ID}` as const;
export const AEVUM_AGENT_ADDRESS =
  process.env.AEVUM_AGENT_ADDRESS ?? "0xFB1E16be397Bd41fc77eF84126F15e1186f6F178";

/** Roles used across the build (PORT-PLAN Day 1): one Concordium account each. */
export type AccountRole = "owner" | "agent" | "merchant" | "sponsor";
export const ACCOUNT_ROLES: AccountRole[] = ["owner", "agent", "merchant", "sponsor"];

/**
 * Directory holding the wallet-exported account key files, one per role:
 *   <CCD_KEYS_DIR>/owner.keys.json, agent.keys.json, ...
 * Set via the CCD_KEYS_DIR env var. NEVER hardcode a path with real keys and
 * never commit the directory (repo .gitignore covers `keys/`).
 */
export function keysDir(): string {
  const dir = process.env.CCD_KEYS_DIR;
  if (!dir) {
    throw new Error(
      "CCD_KEYS_DIR is not set. Point it at the directory holding the wallet-exported " +
        "account key files (owner.keys.json, agent.keys.json, merchant.keys.json, sponsor.keys.json).",
    );
  }
  return dir;
}
