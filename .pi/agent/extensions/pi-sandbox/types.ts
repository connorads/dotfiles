export type SandboxMode = "auto" | "ask" | "full";

export const SANDBOX_MODES: readonly SandboxMode[] = ["auto", "ask", "full"];

export function isSandboxMode(value: string): value is SandboxMode {
  return value === "auto" || value === "ask" || value === "full";
}

export interface BaseSrtFile {
  allowPty?: boolean;
  network?: {
    allowedDomains?: string[];
    deniedDomains?: string[];
    allowLocalBinding?: boolean;
    allowUnixSockets?: string[];
    allowAllUnixSockets?: boolean;
  };
  filesystem?: {
    denyRead?: string[];
    allowRead?: string[];
    allowWrite?: string[];
    denyWrite?: string[];
  };
  ignoreViolations?: Record<string, string[]>;
}

export interface ProjectSandboxOverlay {
  network?: {
    allowedDomains?: string[];
    deniedDomains?: string[];
  };
  filesystem?: {
    allowWrite?: string[];
    denyRead?: string[];
    denyWrite?: string[];
  };
}

export type BasePolicyStatus =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly path: string; readonly reason: string };

export interface ResolvedSandboxPolicy {
  readonly workspaceRoot: string;
  /** Home directory used to expand `~` in policy and host file-tool paths. */
  readonly homeDir?: string;
  /** Whether the base srt policy loaded and passed validation. Sandboxed tools fail closed when not ok. */
  readonly baseStatus: BasePolicyStatus;
  readonly canonicalWorkspaceRoot: string;
  readonly allowPty: boolean;
  readonly network: {
    readonly allowedDomains: readonly string[];
    readonly deniedDomains: readonly string[];
    readonly allowLocalBinding: boolean;
  };
  readonly filesystem: {
    readonly denyRead: readonly string[];
    readonly allowRead: readonly string[];
    readonly allowWrite: readonly string[];
    readonly denyWrite: readonly string[];
  };
  readonly ignoreViolations: Record<string, string[]>;
}

export type EscalationKind = "bash-filesystem" | "bash-network" | "file-write";

export interface EscalationRequest {
  readonly kind: EscalationKind;
  readonly cwd: string;
  readonly command?: string;
  readonly toolName?: string;
  readonly targetPath?: string;
  readonly host?: string;
  readonly port?: number;
  readonly exitCode?: number | null;
  readonly seatbeltViolations?: readonly string[];
  /** What a file write or edit would put into the target (edit: replacement fragments only). */
  readonly contentPreview?: string;
}

export interface ReasoningBlindPayload {
  readonly schemaVersion: 1;
  readonly kind: EscalationKind;
  readonly cwd: string;
  readonly workspaceRoot: string;
  readonly command?: string;
  readonly toolName?: string;
  readonly targetPath?: string;
  readonly host?: string;
  readonly port?: number;
  readonly exitCode?: number | null;
  readonly seatbeltViolations: readonly string[];
  /** Bounded, sanitised preview of what a file write would contain. */
  readonly contentPreview?: string;
  /** True when the latest user message was shortened; a model deny then needs a human instead. */
  readonly userMessageTruncated?: boolean;
  /** True when `command` exceeded the review limit; truncated actions are never auto-approved. */
  readonly commandTruncated: boolean;
  /** True when any reviewed action field (command, targetPath, or host) was truncated. */
  readonly actionTruncated?: boolean;
  /** Raw untrusted fields that contained hidden control, bidi or zero-width characters before sanitising. */
  readonly hiddenCharacterFields?: readonly string[];
  /** Raw host/targetPath fields with non-ASCII or punycode text not typed verbatim by the user. */
  readonly unconfirmedNonAsciiFields?: readonly string[];
  readonly userMessages: readonly string[];
  readonly strippedEntryCounts: {
    readonly assistant: number;
    readonly toolResult: number;
    readonly other: number;
  };
}

export type ReviewOutcome = "allow" | "deny" | "defer";
export type RiskLevel = "low" | "medium" | "high" | "critical";

export interface ReviewVerdict {
  readonly outcome: ReviewOutcome;
  readonly risk: RiskLevel;
  readonly rationale: string;
  readonly source: "policy" | "jev-stage1" | "cot-stage2" | "circuit-breaker" | "fail-closed";
  readonly modelId?: string;
  readonly latencyMs: number;
  /** Why Stage 1 did or did not decide (diagnostics only, never contains secrets). */
  readonly stage1?: string;
}
