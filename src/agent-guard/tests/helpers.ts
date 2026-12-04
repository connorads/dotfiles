import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AGENT_PROFILES, type AgentName, type PolicyOptions, type Request } from "../src/policy.ts";
import { FALLBACK_SECRET_PATHS } from "../src/secret-paths.ts";

export const FIXTURE_HOME = "/home/fixture";
export const PACKAGE_ROOT = new URL("..", import.meta.url).pathname;

export interface FixtureCase {
  readonly name: string;
  readonly source: string;
  readonly agent?: AgentName;
  readonly request: Request;
  readonly decision: "pass" | "deny" | "ask";
  readonly policy?: string;
}

export function loadCases(): FixtureCase[] {
  return JSON.parse(readFileSync(join(PACKAGE_ROOT, "fixtures/policy-cases.json"), "utf8")) as FixtureCase[];
}

/** Deterministic options: synthetic home and the embedded secret list. */
export function fixtureOptions(agent: AgentName = "eval", extra: Partial<PolicyOptions> = {}): PolicyOptions {
  const profile = AGENT_PROFILES[agent];
  return {
    own: profile.own,
    coverPrMerge: profile.coverPrMerge,
    home: FIXTURE_HOME,
    secretPaths: FALLBACK_SECRET_PATHS,
    ...extra,
  };
}

export function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), `agent-guard-${prefix}-`)));
}

/** Synthetic account addresses: never a real user's. */
export const ADDR = "sam.example@example.test";
export const OTHER = "kit@demo.invalid";
