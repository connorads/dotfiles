import { Schema } from 'effect';

export class PermissionEscalation extends Schema.TaggedError<PermissionEscalation>()(
  'Codemode.PermissionEscalation',
  {
    requested: Schema.String,
    origin: Schema.String,
    providerId: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class OwnershipConflict extends Schema.TaggedError<OwnershipConflict>()(
  'Codemode.OwnershipConflict',
  {
    requested: Schema.Array(Schema.String),
    conflicting: Schema.Array(Schema.String),
    ownerLabel: Schema.String,
  },
) {
  override get message(): string {
    return `Ownership conflict with ${this.ownerLabel}: ${this.conflicting.join(', ')}. Use separate directories, explicit file paths, or session({ isolation: 'worktree' }).`;
  }
}

export class BreakerOpen extends Schema.TaggedError<BreakerOpen>()(
  'Codemode.BreakerOpen',
  {
    providerId: Schema.String,
    model: Schema.String,
    resetAtMs: Schema.Number,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class SynthUnavailable extends Schema.TaggedError<SynthUnavailable>()(
  'Codemode.SynthUnavailable',
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class SynthToolUse extends Schema.TaggedError<SynthToolUse>()(
  'Codemode.SynthToolUse',
  {
    threadId: Schema.String,
    toolsCalled: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `Synth attempted tool use: ${this.toolsCalled.join(', ')}`;
  }
}

export class SchemaInvalid extends Schema.TaggedError<SchemaInvalid>()(
  'Codemode.SchemaInvalid',
  {
    label: Schema.String,
    issues: Schema.Array(Schema.String),
    lastOutput: Schema.String,
  },
) {
  override get message(): string {
    return `Schema validation failed for ${this.label}: ${this.issues.join('; ')}`;
  }
}

export class WorkerFailed extends Schema.TaggedError<WorkerFailed>()(
  'Codemode.WorkerFailed',
  {
    threadId: Schema.NullOr(Schema.String),
    providerId: Schema.String,
    model: Schema.String,
    reason: Schema.String,
    isRateLimit: Schema.Boolean,
    resetAtMs: Schema.NullOr(Schema.Number),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class HostExecFailed extends Schema.TaggedError<HostExecFailed>()(
  'Codemode.HostExecFailed',
  {
    operation: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class WorktreeFailed extends Schema.TaggedError<WorktreeFailed>()(
  'Codemode.WorktreeFailed',
  {
    phase: Schema.Literals(['create', 'ready', 'delete']),
    environmentId: Schema.NullOr(Schema.String),
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class ExecutorBridgeError extends Schema.TaggedError<ExecutorBridgeError>()(
  'Codemode.ExecutorBridgeError',
  {
    operation: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class UnknownMutationOutcome extends Schema.TaggedError<UnknownMutationOutcome>()(
  'Codemode.UnknownMutationOutcome',
  {
    seq: Schema.Number,
    label: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class ScriptExecutionError extends Schema.TaggedError<ScriptExecutionError>()(
  'Codemode.ScriptExecutionError',
  {
    reason: Schema.String,
    runId: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export type CodemodeError =
  | PermissionEscalation
  | OwnershipConflict
  | BreakerOpen
  | SynthUnavailable
  | SynthToolUse
  | SchemaInvalid
  | WorkerFailed
  | HostExecFailed
  | WorktreeFailed
  | ExecutorBridgeError
  | UnknownMutationOutcome
  | ScriptExecutionError;
