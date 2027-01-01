import { repairInput, type Repair } from './embedded/src/repair.ts';
import { Ajv, type ErrorObject } from 'ajv';
import { z } from 'zod';
import type { JsonValue } from './ports.ts';

/**
 * Structured-output schema handling for `bb_code_result`.
 *
 * Pure TypeScript. Schemas come from model-written scripts, so regex keywords
 * are stripped before compilation to rule out catastrophic backtracking.
 */

type SchemaNode = Record<string, unknown>;

const REGEX_KEYWORDS = new Set(['pattern', 'patternProperties']);

/** Keywords whose value maps arbitrary names to subschemas. Names are data, not keywords. */
const SCHEMA_MAP_KEYWORDS = new Set(['properties', '$defs', 'definitions', 'dependentSchemas']);

/** Keywords whose value is an array of subschemas. */
const SCHEMA_ARRAY_KEYWORDS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);

/** Keywords whose value is one subschema, or an array of them for legacy `items`. */
const SCHEMA_SINGLE_KEYWORDS = new Set([
  'items',
  'additionalItems',
  'additionalProperties',
  'unevaluatedItems',
  'unevaluatedProperties',
  'contains',
  'propertyNames',
  'not',
  'if',
  'then',
  'else',
]);

const isPlainObject = (value: unknown): value is SchemaNode =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const stripSubschema = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stripSubschema);
  if (isPlainObject(value)) return stripRegexPatterns(value);
  return value;
};

/**
 * Recursively drops `pattern` and `patternProperties` keywords.
 * Property names such as `properties.pattern` are preserved.
 * Literal data keywords (`enum`, `const`, `default`, `examples`) are kept verbatim.
 */
export function stripRegexPatterns(schema: Record<string, unknown>): Record<string, unknown> {
  const out: SchemaNode = {};
  for (const [key, value] of Object.entries(schema)) {
    if (REGEX_KEYWORDS.has(key)) continue;
    if (SCHEMA_MAP_KEYWORDS.has(key) && isPlainObject(value)) {
      const mapped: SchemaNode = {};
      for (const [name, sub] of Object.entries(value)) mapped[name] = stripSubschema(sub);
      out[key] = mapped;
    } else if (SCHEMA_ARRAY_KEYWORDS.has(key) && Array.isArray(value)) {
      out[key] = value.map(stripSubschema);
    } else if (SCHEMA_SINGLE_KEYWORDS.has(key)) {
      out[key] = stripSubschema(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export type StructuredValidation =
  | { readonly ok: true; readonly value: JsonValue; readonly repair?: Repair }
  | { readonly ok: false; readonly issues: string[] };

export interface CompiledStructuredSchema {
  /** True when the caller's root was not `type: "object"` and is nested under `value`. */
  readonly wrapped: boolean;
  /** Object-rooted schema suitable for the `bb_code_result` tool input. */
  readonly toolSchema: Record<string, unknown>;
  readonly validate: (raw: unknown) => StructuredValidation;
}

export class StructuredSchemaCompileError extends Error {
  override readonly name = 'StructuredSchemaCompileError';
}

const formatIssue = (error: ErrorObject, wrapped: boolean): string => {
  let path = error.instancePath;
  if (wrapped && (path === '/value' || path.startsWith('/value/'))) path = path.slice('/value'.length);
  const where = path === '' ? '(root)' : path;
  const extra =
    error.keyword === 'additionalProperties' && typeof error.params['additionalProperty'] === 'string'
      ? ` '${error.params['additionalProperty']}'`
      : '';
  return `${where}: ${error.message ?? 'is invalid'}${extra}`;
};

const isJsonValue = (value: unknown): value is JsonValue => {
  if (value === null) return true;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return true;
    case 'number':
      return Number.isFinite(value);
    case 'object':
      return Array.isArray(value) ? value.every(isJsonValue) : Object.values(value).every(isJsonValue);
    default:
      return false;
  }
};

const acceptJson = (value: unknown): StructuredValidation =>
  isJsonValue(value) ? { ok: true, value } : { ok: false, issues: ['(root): is not a JSON value'] };

const isWrapperShape = (raw: unknown): raw is { value: unknown } =>
  isPlainObject(raw) && Object.keys(raw).length === 1 && Object.hasOwn(raw, 'value');

/**
 * Compiles a model-supplied JSON Schema for structured worker results.
 * Throws `StructuredSchemaCompileError` when Ajv rejects the schema.
 */
export function compileStructuredSchema(rawSchema: Record<string, unknown>): CompiledStructuredSchema {
  const sanitized = stripRegexPatterns(rawSchema);
  const wrapped = sanitized['type'] !== 'object';
  const toolSchema: Record<string, unknown> = wrapped
    ? {
        type: 'object',
        properties: { value: sanitized },
        required: ['value'],
        additionalProperties: false,
      }
    : sanitized;

  const ajv = new Ajv({ allErrors: true, strict: false, validateFormats: false, logger: false });
  let check: ReturnType<Ajv['compile']>;
  try {
    check = ajv.compile(toolSchema);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new StructuredSchemaCompileError(`Invalid JSON Schema: ${reason}`, { cause });
  }

  const failure = (): StructuredValidation => ({
    ok: false,
    issues: (check.errors ?? []).map((e) => formatIssue(e, wrapped)),
  });

  const checkValue = (raw: unknown): StructuredValidation => {
    if (!wrapped) return check(raw) ? acceptJson(raw) : failure();
    if (isWrapperShape(raw)) {
      if (check(raw)) return acceptJson(raw.value);
      const asWrapper = failure();
      return check({ value: raw }) ? acceptJson(raw) : asWrapper;
    }
    return check({ value: raw }) ? acceptJson(raw) : failure();
  };

  const validate = (raw: unknown): StructuredValidation => {
    const original = checkValue(raw);
    if (original.ok) return original;
    const repair = repairInput(wrapped && isWrapperShape(raw) ? toolSchema : sanitized, raw);
    if (!repair.rulesApplied.length) return original;
    const result = checkValue(repair.after);
    // A partial repair must not hide the original validation errors.
    return result.ok ? { ...result, repair } : original;
  };

  return { wrapped, toolSchema, validate };
}

// ---------------------------------------------------------------------------
// Boundary schemas
// ---------------------------------------------------------------------------

const depthSchema = z.int().min(1);

/** Plugin metadata on a worker thread spawned by `agent()` or `session()`. */
export const workerThreadMetadataSchema = z.strictObject({
  bbCodemodeWorker: z.literal(1),
  runId: z.string().min(1),
  callId: z.string().min(1).optional(),
  depth: depthSchema,
  structured: z.boolean().optional(),
  toolSchema: z.record(z.string(), z.unknown()).optional(),
  wrapped: z.boolean().optional(),
  label: z.string().optional(),
});
export type WorkerThreadMetadata = z.infer<typeof workerThreadMetadataSchema>;

/** Plugin metadata on a hidden tier-2 `llm()` synth thread. */
export const synthThreadMetadataSchema = z.strictObject({
  bbCodemodeSynth: z.literal(1),
  runId: z.string().min(1),
  depth: depthSchema,
});
export type SynthThreadMetadata = z.infer<typeof synthThreadMetadataSchema>;

export const workerMetadataSchema = z.union([workerThreadMetadataSchema, synthThreadMetadataSchema]);
export type WorkerMetadata = z.infer<typeof workerMetadataSchema>;

export type ParsedThreadMetadata =
  | { readonly kind: 'origin' }
  | { readonly kind: 'worker'; readonly meta: WorkerThreadMetadata }
  | { readonly kind: 'synth'; readonly meta: SynthThreadMetadata }
  | { readonly kind: 'invalid'; readonly reason: string };

const WORKER_MARKER = 'bbCodemodeWorker';
const SYNTH_MARKER = 'bbCodemodeSynth';

const decodeAs = <T>(
  schema: z.ZodType<T>,
  raw: Record<string, unknown>,
  wrap: (meta: T) => ParsedThreadMetadata,
): ParsedThreadMetadata => {
  const parsed = schema.safeParse(raw);
  return parsed.success ? wrap(parsed.data) : { kind: 'invalid', reason: z.prettifyError(parsed.error) };
};

/**
 * Classifies a thread's Code Mode plugin metadata. Fails closed.
 * Only `null`, `undefined` or `{}` mean an origin thread. Any other shape that does not decode is `invalid`.
 */
export function parseThreadMetadata(raw: unknown): ParsedThreadMetadata {
  if (raw === null || raw === undefined) return { kind: 'origin' };
  if (!isPlainObject(raw)) return { kind: 'invalid', reason: 'Thread metadata is not an object.' };
  const isWorker = Object.hasOwn(raw, WORKER_MARKER);
  const isSynth = Object.hasOwn(raw, SYNTH_MARKER);
  if (isWorker && isSynth) return { kind: 'invalid', reason: 'Thread metadata has both worker and synth markers.' };
  if (isWorker) return decodeAs(workerThreadMetadataSchema, raw, (meta) => ({ kind: 'worker', meta }));
  if (isSynth) return decodeAs(synthThreadMetadataSchema, raw, (meta) => ({ kind: 'synth', meta }));
  const keys = Object.keys(raw);
  return keys.length === 0
    ? { kind: 'origin' }
    : { kind: 'invalid', reason: `Thread metadata has keys without a Code Mode marker: ${keys.join(', ')}.` };
}

/** `isolation` option for `agent()` and `session()`. Unknown values are rejected, never defaulted. */
export const workerIsolationSchema = z.enum(['shared', 'worktree']);
export type WorkerIsolation = z.infer<typeof workerIsolationSchema>;

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:[\\/]/;

const isWorkspaceRelativeOwnedPattern = (pattern: string): boolean => {
  const trimmed = pattern.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) return false;
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    trimmed === '~' ||
    trimmed.startsWith('~/') ||
    trimmed.startsWith('~\\') ||
    WINDOWS_DRIVE_PREFIX.test(trimmed)
  ) {
    return false;
  }
  return !trimmed.split(/[\\/]+/).some((segment) => segment === '..');
};

/** `owns` globs for workspace-relative write scopes. Rejects absolute paths and `..` segments. */
export const ownsPatternsSchema = z.array(
  z.string().refine(
    isWorkspaceRelativeOwnedPattern,
    'owns pattern must be a non-empty workspace-relative path without ".." segments',
  ),
);
