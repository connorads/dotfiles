import { Ajv, type ErrorObject } from 'ajv';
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
  | { readonly ok: true; readonly value: JsonValue }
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

  const run = (candidate: unknown): StructuredValidation =>
    check(candidate)
      ? { ok: true, value: candidate as JsonValue }
      : { ok: false, issues: (check.errors ?? []).map((e) => formatIssue(e, wrapped)) };

  const validate = (raw: unknown): StructuredValidation => {
    if (!wrapped) return run(raw);
    if (isWrapperShape(raw)) {
      const asWrapper = run(raw);
      if (asWrapper.ok) return { ok: true, value: raw.value as JsonValue };
      const asDirect = run({ value: raw });
      return asDirect.ok ? { ok: true, value: raw as JsonValue } : asWrapper;
    }
    const direct = run({ value: raw });
    return direct.ok ? { ok: true, value: raw as JsonValue } : direct;
  };

  return { wrapped, toolSchema, validate };
}
