import { Schema } from 'effect';

export class PermissionEscalation extends Schema.TaggedError<PermissionEscalation>()(
  'Codemode.PermissionEscalation',
  {
    requested: Schema.String,
    origin: Schema.String,
    providerId: Schema.String,
    reason: Schema.String,
  },
) {}

export class OwnershipConflict extends Schema.TaggedError<OwnershipConflict>()(
  'Codemode.OwnershipConflict',
  {
    requested: Schema.Array(Schema.String),
    conflicting: Schema.Array(Schema.String),
    ownerLabel: Schema.String,
  },
) {}

export class BreakerOpen extends Schema.TaggedError<BreakerOpen>()(
  'Codemode.BreakerOpen',
  {
    providerId: Schema.String,
    model: Schema.String,
    resetAtMs: Schema.Number,
    reason: Schema.String,
  },
) {}

export class SynthUnavailable extends Schema.TaggedError<SynthUnavailable>()(
  'Codemode.SynthUnavailable',
  {
    reason: Schema.String,
  },
) {}

export class SynthToolUse extends Schema.TaggedError<SynthToolUse>()(
  'Codemode.SynthToolUse',
  {
    threadId: Schema.String,
    toolsCalled: Schema.Array(Schema.String),
  },
) {}

export class SchemaInvalid extends Schema.TaggedError<SchemaInvalid>()(
  'Codemode.SchemaInvalid',
  {
    label: Schema.String,
    issues: Schema.Array(Schema.String),
    lastOutput: Schema.String,
  },
) {}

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
) {}

export class HostExecFailed extends Schema.TaggedError<HostExecFailed>()(
  'Codemode.HostExecFailed',
  {
    operation: Schema.String,
    reason: Schema.String,
  },
) {}

export class WorktreeFailed extends Schema.TaggedError<WorktreeFailed>()(
  'Codemode.WorktreeFailed',
  {
    phase: Schema.Literals(['create', 'ready', 'delete']),
    environmentId: Schema.NullOr(Schema.String),
    reason: Schema.String,
  },
) {}

export class ExecutorBridgeError extends Schema.TaggedError<ExecutorBridgeError>()(
  'Codemode.ExecutorBridgeError',
  {
    operation: Schema.String,
    reason: Schema.String,
  },
) {}

export class UnknownMutationOutcome extends Schema.TaggedError<UnknownMutationOutcome>()(
  'Codemode.UnknownMutationOutcome',
  {
    seq: Schema.Number,
    label: Schema.String,
    reason: Schema.String,
  },
) {}

export class ScriptExecutionError extends Schema.TaggedError<ScriptExecutionError>()(
  'Codemode.ScriptExecutionError',
  {
    reason: Schema.String,
  },
) {}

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
