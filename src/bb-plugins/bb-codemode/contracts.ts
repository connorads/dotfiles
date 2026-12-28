import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export const RUN_CHANGED_CHANNEL = 'bb-codemode-changed';
export const RUN_DIRECTIVE = 'bb-codemode-run';

export const permissionModeSchema = z.enum(['accept-edits', 'auto', 'full']);
export type PermissionMode = z.infer<typeof permissionModeSchema>;

export const runStatusSchema = z.enum([
  'running',
  'succeeded',
  'failed',
  'stopped',
  'interrupted',
]);
export type RunStatus = z.infer<typeof runStatusSchema>;

export const callKindSchema = z.enum([
  'agent',
  'session',
  'session_send',
  'llm',
  'workspace',
  'mcp',
]);
export type CallKind = z.infer<typeof callKindSchema>;

export const callDurabilitySchema = z.enum(['read', 'agent', 'mutation']);
export type CallDurability = z.infer<typeof callDurabilitySchema>;

export const callStatusSchema = z.enum([
  'running',
  'retrying',
  'succeeded',
  'failed',
  'cancelled',
  'unknown',
]);
export type CallStatus = z.infer<typeof callStatusSchema>;

export const callViewSchema = z.object({
  id: z.string(),
  seq: z.number().int().nonnegative(),
  kind: callKindSchema,
  durability: callDurabilitySchema,
  label: z.string(),
  phase: z.string().nullable(),
  status: callStatusSchema,
  providerId: z.string().nullable(),
  model: z.string().nullable(),
  reasoningLevel: z.string().nullable(),
  threadId: z.string().nullable(),
  worktreeBranch: z.string().nullable(),
  clampedFull: z.boolean(),
  breakerTripped: z.boolean(),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  error: z.string().nullable(),
  cached: z.boolean().optional(),
});
export type CallView = z.infer<typeof callViewSchema>;

export const journalEntrySchema = z.object({
  runId: z.string(),
  seq: z.number().int().nonnegative(),
  kind: callKindSchema,
  durability: callDurabilitySchema,
  label: z.string(),
  argsHash: z.string(),
  status: callStatusSchema,
  inputJson: z.string().nullable().optional(),
  resultJson: z.string().nullable(),
  error: z.string().nullable(),
  threadId: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type JournalEntryRecord = z.infer<typeof journalEntrySchema>;

export const runViewSchema = z.object({
  id: z.string(),
  originThreadId: z.string(),
  projectId: z.string().nullable(),
  environmentId: z.string().nullable(),
  label: z.string(),
  status: runStatusSchema,
  phase: z.string().nullable(),
  backgrounded: z.boolean(),
  startedAt: z.number(),
  updatedAt: z.number(),
  finishedAt: z.number().nullable(),
  returnBytes: z.number().int().nonnegative().nullable(),
  spilledPath: z.string().nullable(),
  error: z.string().nullable(),
  logs: z.array(z.string()),
  calls: z.array(callViewSchema),
  resumedFromRunId: z.string().nullable().optional(),
  resultJson: z.string().nullable().optional(),
});
export type RunView = z.infer<typeof runViewSchema>;

export const runSummarySchema = z.object({
  id: z.string(),
  label: z.string(),
  status: runStatusSchema,
  phase: z.string().nullable(),
  backgrounded: z.boolean(),
  startedAt: z.number(),
  updatedAt: z.number(),
  finishedAt: z.number().nullable(),
  callCount: z.number().int().nonnegative(),
  runningCallCount: z.number().int().nonnegative(),
  error: z.string().nullable(),
  resumedFromRunId: z.string().nullable().optional(),
});
export type RunSummary = z.infer<typeof runSummarySchema>;

export const MIN_EXEC_TIMEOUT_MS = 100;
export const MAX_EXEC_TIMEOUT_MS = 600_000;
export const MIN_EXEC_OUTPUT_BYTES = 1_024;
export const MAX_EXEC_OUTPUT_BYTES = 262_144;

export const hostContract = defineRpcContract({
  exec: {
    input: z.object({
      rootPath: z.string().min(1),
      cmd: z.string().min(1),
      cwd: z.string().min(1).optional(),
      timeoutMs: z.number().int().min(MIN_EXEC_TIMEOUT_MS).max(MAX_EXEC_TIMEOUT_MS).optional(),
      maxOutputBytes: z.number().int().min(MIN_EXEC_OUTPUT_BYTES).max(MAX_EXEC_OUTPUT_BYTES).optional(),
    }),
    output: z.object({
      exitCode: z.number().int().nullable(),
      stdout: z.string(),
      stderr: z.string(),
      timedOut: z.boolean(),
      truncated: z.boolean(),
    }),
  },
  grep: {
    input: z.object({
      rootPath: z.string().min(1),
      pattern: z.string().min(1),
      glob: z.string().min(1).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    }),
    output: z.object({
      matches: z.array(
        z.object({
          path: z.string(),
          line: z.number().int().positive(),
          text: z.string(),
        }),
      ),
      truncated: z.boolean(),
    }),
  },
  writeFile: {
    input: z.object({
      rootPath: z.string().min(1),
      path: z.string().min(1),
      content: z.string(),
    }),
    output: z.object({
      bytes: z.number().int().nonnegative(),
    }),
  },
  diff: {
    input: z.object({
      rootPath: z.string().min(1),
    }),
    output: z.object({
      files: z.array(
        z.object({
          path: z.string(),
          status: z.string(),
        }),
      ),
      patch: z.string(),
    }),
  },
  listFiles: {
    input: z.object({
      rootPath: z.string().min(1),
      query: z.string().optional(),
      limit: z.number().int().min(1).max(1000).optional(),
    }),
    output: z.object({
      files: z.array(z.string()),
      truncated: z.boolean(),
    }),
  },
});

export const runJournalRpcMethod = {
  input: z.object({
    runId: z.string().min(1),
  }),
  output: z.object({
    entries: z.array(journalEntrySchema),
  }),
} as const;

export const rpcContract = defineRpcContract({
  runView: {
    input: z.object({
      runId: z.string().min(1),
    }),
    output: z.object({
      run: runViewSchema.nullable(),
    }),
  },
  threadRuns: {
    input: z.object({
      threadId: z.string().min(1),
    }),
    output: z.object({
      runs: z.array(runSummarySchema),
    }),
  },
  stopRun: {
    input: z.object({
      runId: z.string().min(1),
    }),
    output: z.object({
      stopped: z.boolean(),
    }),
  },
  runJournal: runJournalRpcMethod,
});

export const journalRpcContract = defineRpcContract({
  runJournal: runJournalRpcMethod,
});
