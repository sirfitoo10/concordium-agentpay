/**
 * Minimal JSON-RPC 2.0 client for the hosted Agent Registry MCP service.
 *
 * VERIFIED live 2026-12-09:
 *   - Endpoint: https://agent-registry-mcp.concordium.com/mcp
 *   - 41 tools; `tools/list` returns every tool with its input schema,
 *     `tools/call` invokes one. The service holds NO private keys - builder
 *     tools return sign-ready payloads we sign ourselves.
 *   - Builder output shape: { network, contract_address {index, subindex},
 *     receive_name, parameter_json, parameter_hex, suggested_energy, sender }.
 *
 * This file is transport only. Tool wrappers live in register.ts and
 * verify-counterparty.ts.
 */

import { MCP_ENDPOINT } from "./config.js";

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

interface JsonRpcResponse<T> {
  jsonrpc: "2.0";
  id: number;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

let nextId = 1;

async function rpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
  const res = await fetch(MCP_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  if (!res.ok) {
    throw new Error(`MCP ${method}: HTTP ${res.status} ${res.statusText}`);
  }
  const body = (await res.json()) as JsonRpcResponse<T>;
  if (body.error) {
    throw new Error(`MCP ${method}: ${body.error.message}`);
  }
  if (body.result === undefined) {
    throw new Error(`MCP ${method}: empty result`);
  }
  return body.result;
}

/** Discover the live tool list (names + input schemas) from the hosted service. */
export async function listTools(): Promise<McpToolInfo[]> {
  const result = await rpc<{ tools: McpToolInfo[] }>("tools/list", {});
  return result.tools;
}

/**
 * Call one tool by name. Registry tools return JSON text in a content block -
 * parsed here, raw text preserved on parse failure.
 */
export async function callTool<T = unknown>(
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const result = await rpc<{
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  }>("tools/call", { name, arguments: args });
  if (result.isError) {
    throw new Error(`MCP tool ${name} returned an error: ${JSON.stringify(result.content)}`);
  }
  const text = result.content?.find((c) => c.type === "text")?.text;
  if (text === undefined) {
    return result as T;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as T;
  }
}
