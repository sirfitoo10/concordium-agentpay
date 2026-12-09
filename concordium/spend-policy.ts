/**
 * x402 spend policy - PORT-PLAN Day 5.
 *
 * The Concordium-side mirror of AgentVault's on-chain caps (PORT-PLAN
 * section 3): AgentVault enforces per-invoice / per-day limits for tUSD8
 * settlement on Aevum; this module enforces the same pattern for CCD spent
 * over x402, client-side, BEFORE the agent signs anything. If policy refuses,
 * no payment payload is ever created.
 *
 * The daily counter is persisted to a JSON state file (next to the audit
 * log) so a process restart cannot reset the day total.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export interface SpendPolicy {
  /** Max microCCD for a single x402 call. */
  perCallCapMicroCcd: bigint;
  /** Max microCCD across all x402 calls in one UTC day. */
  dailyCapMicroCcd: bigint;
}

export interface SpendDecision {
  allowed: boolean;
  reason?: string;
}

interface PolicyState {
  dayStamp: string; // UTC YYYY-MM-DD
  spentMicroCcd: string; // bigint as string
}

function utcDayStamp(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export class SpendPolicyEnforcer {
  private readonly stateFile: string;
  private state: PolicyState;

  constructor(
    private readonly policy: SpendPolicy,
    stateFile = process.env.X402_POLICY_STATE ?? path.join(HERE, "x402-spend-state.json"),
  ) {
    this.stateFile = stateFile;
    this.state = this.load();
  }

  private load(): PolicyState {
    const today = utcDayStamp();
    if (existsSync(this.stateFile)) {
      try {
        const parsed = JSON.parse(readFileSync(this.stateFile, "utf8")) as PolicyState;
        if (parsed.dayStamp === today) return parsed;
      } catch {
        /* fall through to a fresh state */
      }
    }
    return { dayStamp: today, spentMicroCcd: "0" };
  }

  private persist(): void {
    writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2));
  }

  private rollDay(): void {
    const today = utcDayStamp();
    if (this.state.dayStamp !== today) {
      this.state = { dayStamp: today, spentMicroCcd: "0" };
      this.persist();
    }
  }

  spentTodayMicroCcd(): bigint {
    this.rollDay();
    return BigInt(this.state.spentMicroCcd);
  }

  check(amountMicroCcd: bigint): SpendDecision {
    this.rollDay();
    if (amountMicroCcd <= 0n) {
      return { allowed: false, reason: "amount must be positive" };
    }
    if (amountMicroCcd > this.policy.perCallCapMicroCcd) {
      return {
        allowed: false,
        reason: `per-call cap exceeded: ${amountMicroCcd} > ${this.policy.perCallCapMicroCcd} microCCD`,
      };
    }
    const spent = BigInt(this.state.spentMicroCcd);
    if (spent + amountMicroCcd > this.policy.dailyCapMicroCcd) {
      return {
        allowed: false,
        reason: `daily cap exceeded: ${spent} + ${amountMicroCcd} > ${this.policy.dailyCapMicroCcd} microCCD`,
      };
    }
    return { allowed: true };
  }

  /** Record spend ONLY after a settled payment, never on attempt. */
  record(amountMicroCcd: bigint): void {
    this.rollDay();
    this.state.spentMicroCcd = (BigInt(this.state.spentMicroCcd) + amountMicroCcd).toString();
    this.persist();
  }
}

/** Demo defaults: 1 CCD per call, 5 CCD per day. Tune on rehearsal day. */
export const DEMO_POLICY: SpendPolicy = {
  perCallCapMicroCcd: 1_000_000n,
  dailyCapMicroCcd: 5_000_000n,
};
