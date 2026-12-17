import { stripTypeScriptTypes } from 'node:module';
import variant from '@jitl/quickjs-singlefile-cjs-release-sync';
import { newQuickJSWASMModuleFromVariant, type QuickJSHandle, type QuickJSWASMModule } from 'quickjs-emscripten-core';
import { extractInputBlocks, utf8ByteLength } from './core.ts';

/**
 * Script discovery, `export const meta` handling and parse-only validation.
 * Only `validateScriptSource` touches QuickJS, and it compiles without running.
 */

export interface ScriptMeta {
  name?: string;
  description?: string;
  phases?: Array<{ title: string; detail?: string }>;
}

export const MAX_SCRIPT_BYTES = 512 * 1024;

// ---------------------------------------------------------------------------
// Pure literal parser
// ---------------------------------------------------------------------------

class LiteralError extends Error {}

type Literal = null | boolean | number | string | Literal[] | { [key: string]: Literal };

const IDENT_START = /[A-Za-z_$]/;
const IDENT_PART = /[\w$]/;
const NUMBER = /^-?(?:0[xX][\da-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/;
const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  n: '\n',
  r: '\r',
  t: '\t',
  b: '\b',
  f: '\f',
  v: '\v',
  '0': '\0',
};

/**
 * Parses a pure JS literal: objects, arrays, strings, numbers, booleans and `null`.
 * Accepts comments, trailing commas, bare keys and `${}`-free template strings.
 * Anything else, such as identifiers, calls or spreads, is rejected rather than evaluated.
 */
class LiteralParser {
  pos: number;
  readonly src: string;

  constructor(src: string, pos: number) {
    this.src = src;
    this.pos = pos;
  }

  fail(message: string): never {
    const line = this.src.slice(0, this.pos).split('\n').length;
    throw new LiteralError(`${message} at line ${line}`);
  }

  skipTrivia(): void {
    for (;;) {
      const rest = this.src.slice(this.pos);
      const ws = /^\s+/.exec(rest);
      if (ws !== null) {
        this.pos += ws[0].length;
        continue;
      }
      if (rest.startsWith('//')) {
        const nl = this.src.indexOf('\n', this.pos);
        this.pos = nl < 0 ? this.src.length : nl;
        continue;
      }
      if (rest.startsWith('/*')) {
        const close = this.src.indexOf('*/', this.pos + 2);
        if (close < 0) this.fail('Unterminated comment');
        this.pos = close + 2;
        continue;
      }
      return;
    }
  }

  peek(): string {
    return this.src[this.pos] ?? '';
  }

  expect(ch: string): void {
    this.skipTrivia();
    if (this.peek() !== ch) this.fail(`Expected '${ch}'`);
    this.pos += 1;
  }

  value(): Literal {
    this.skipTrivia();
    const ch = this.peek();
    if (ch === '{') return this.object();
    if (ch === '[') return this.array();
    if (ch === '"' || ch === "'" || ch === '`') return this.string();
    if (ch === '-' || ch === '.' || /\d/.test(ch)) return this.number();
    if (IDENT_START.test(ch)) return this.keyword();
    return this.fail(ch === '' ? 'Unexpected end of input' : `Unexpected '${ch}'`);
  }

  keyword(): Literal {
    const word = this.identifier();
    if (word === 'true') return true;
    if (word === 'false') return false;
    if (word === 'null') return null;
    return this.fail(`Only literal values are allowed, found '${word}'`);
  }

  identifier(): string {
    const start = this.pos;
    if (!IDENT_START.test(this.peek())) this.fail('Expected a property name');
    while (IDENT_PART.test(this.peek())) this.pos += 1;
    return this.src.slice(start, this.pos);
  }

  number(): number {
    const match = NUMBER.exec(this.src.slice(this.pos));
    if (match === null) this.fail('Invalid number');
    this.pos += match[0].length;
    return Number(match[0]);
  }

  string(): string {
    const quote = this.peek();
    this.pos += 1;
    let out = '';
    for (;;) {
      const ch = this.peek();
      if (ch === '') this.fail('Unterminated string');
      this.pos += 1;
      if (ch === quote) return out;
      if (ch === '\\') {
        out += this.escape();
      } else if (quote === '`' && ch === '$' && this.peek() === '{') {
        this.fail('Template interpolation is not allowed in meta');
      } else if (ch === '\n' && quote !== '`') {
        this.fail('Unterminated string');
      } else {
        out += ch;
      }
    }
  }

  escape(): string {
    const ch = this.peek();
    this.pos += 1;
    if (Object.hasOwn(SIMPLE_ESCAPES, ch)) return SIMPLE_ESCAPES[ch]!;
    if (ch === '\n') return '';
    if (ch === 'u' || ch === 'x') return this.hexEscape(ch === 'u' ? 4 : 2);
    if (ch === '') this.fail('Unterminated string');
    return ch;
  }

  hexEscape(digits: number): string {
    if (digits === 4 && this.peek() === '{') {
      const close = this.src.indexOf('}', this.pos);
      const hex = close < 0 ? '' : this.src.slice(this.pos + 1, close);
      if (!/^[\da-fA-F]{1,6}$/.test(hex)) this.fail('Invalid unicode escape');
      this.pos = close + 1;
      return String.fromCodePoint(Number.parseInt(hex, 16));
    }
    const hex = this.src.slice(this.pos, this.pos + digits);
    if (!new RegExp(`^[\\da-fA-F]{${digits}}$`).test(hex)) this.fail('Invalid escape');
    this.pos += digits;
    return String.fromCharCode(Number.parseInt(hex, 16));
  }

  key(): string {
    this.skipTrivia();
    const ch = this.peek();
    if (ch === '"' || ch === "'") return this.string();
    if (/\d/.test(ch)) return String(this.number());
    if (ch === '[') this.fail('Computed keys are not allowed in meta');
    if (ch === '.') this.fail('Spread is not allowed in meta');
    return this.identifier();
  }

  object(): Literal {
    this.pos += 1;
    const out: { [key: string]: Literal } = {};
    for (;;) {
      this.skipTrivia();
      if (this.peek() === '}') {
        this.pos += 1;
        return out;
      }
      const key = this.key();
      this.expect(':');
      Object.defineProperty(out, key, { value: this.value(), enumerable: true, writable: true, configurable: true });
      this.skipTrivia();
      if (this.peek() === ',') this.pos += 1;
      else if (this.peek() !== '}') this.fail("Expected ',' or '}'");
    }
  }

  array(): Literal[] {
    this.pos += 1;
    const out: Literal[] = [];
    for (;;) {
      this.skipTrivia();
      if (this.peek() === ']') {
        this.pos += 1;
        return out;
      }
      out.push(this.value());
      this.skipTrivia();
      if (this.peek() === ',') this.pos += 1;
      else if (this.peek() !== ']') this.fail("Expected ',' or ']'");
    }
  }
}

// ---------------------------------------------------------------------------
// export const meta
// ---------------------------------------------------------------------------

const META_HEAD = /^export\s+const\s+meta\s*=\s*/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const optionalString = (record: Record<string, unknown>, key: string, issues: string[]): string | undefined => {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;
  issues.push(`meta.${key} must be a string`);
  return undefined;
};

const parsePhases = (value: unknown, issues: string[]): ScriptMeta['phases'] => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    issues.push('meta.phases must be an array');
    return undefined;
  }
  const phases: Array<{ title: string; detail?: string }> = [];
  value.forEach((phase: unknown, index) => {
    if (!isRecord(phase) || typeof phase['title'] !== 'string') {
      issues.push(`meta.phases[${index}].title must be a string`);
      return;
    }
    const detail = optionalString(phase, 'detail', issues);
    phases.push(detail === undefined ? { title: phase['title'] } : { title: phase['title'], detail });
  });
  return phases;
};

const toScriptMeta = (value: unknown): { meta: ScriptMeta } | { issues: string[] } => {
  if (!isRecord(value)) return { issues: ['meta must be an object literal'] };
  const issues: string[] = [];
  const name = optionalString(value, 'name', issues);
  const description = optionalString(value, 'description', issues);
  const phases = parsePhases(value['phases'], issues);
  if (issues.length > 0) return { issues };
  return {
    meta: {
      ...(name !== undefined ? { name } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(phases !== undefined ? { phases } : {}),
    },
  };
};

/** Replaces a span with its newlines only, so later line numbers stay put. */
const blankSpan = (code: string, start: number, end: number): string =>
  code.slice(0, start) + code.slice(start, end).replace(/[^\n]/g, '') + code.slice(end);

const findMetaStart = (code: string): number | null => {
  const scanner = new LiteralParser(code, 0);
  try {
    scanner.skipTrivia();
  } catch {
    return null;
  }
  return META_HEAD.test(code.slice(scanner.pos)) ? scanner.pos : null;
};

/**
 * Detects a leading `export const meta = { ... };`, as in BB `.bb/workflows/*.js` files.
 * The literal is parsed, never evaluated. The declaration is blanked, keeping its newlines.
 * Scripts without a leading meta block pass through unchanged.
 * A meta block that is not a pure literal is left in place and reported in `metaError`.
 */
export function extractWorkflowMeta(code: string): {
  meta: ScriptMeta | null;
  executableCode: string;
  metaError: string | null;
} {
  const start = findMetaStart(code);
  if (start === null) return { meta: null, executableCode: code, metaError: null };
  const head = META_HEAD.exec(code.slice(start))!;
  const parser = new LiteralParser(code, start + head[0].length);
  let literal: Literal;
  try {
    parser.skipTrivia();
    if (parser.peek() !== '{') parser.fail('meta must be an object literal');
    literal = parser.value();
  } catch (error) {
    const reason = error instanceof LiteralError ? error.message : 'Invalid meta literal';
    return { meta: null, executableCode: code, metaError: `export const meta: ${reason}` };
  }
  let end = parser.pos;
  const tail = /^[ \t]*;/.exec(code.slice(end));
  if (tail !== null) end += tail[0].length;
  const executableCode = blankSpan(code, start, end);
  const parsed = toScriptMeta(literal);
  if ('issues' in parsed) {
    return { meta: null, executableCode, metaError: `export const meta: ${parsed.issues.join('; ')}` };
  }
  return { meta: parsed.meta, executableCode, metaError: null };
}

// ---------------------------------------------------------------------------
// Script references
// ---------------------------------------------------------------------------

export const SCRIPT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type ScriptPathResolution = { ok: true; candidates: string[] } | { ok: false; reason: string };

const normaliseScriptPath = (raw: string): ScriptPathResolution => {
  if (raw.includes('\0')) return { ok: false, reason: 'scriptPath must not contain null bytes.' };
  const slashed = raw.trim().replace(/\\/g, '/');
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) {
    return { ok: false, reason: 'scriptPath must be relative to the workspace root.' };
  }
  const segments = slashed.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.includes('..')) return { ok: false, reason: "scriptPath must not contain '..' segments." };
  if (segments.length === 0) return { ok: false, reason: 'scriptPath must name a file.' };
  return { ok: true, candidates: [segments.join('/')] };
};

/**
 * Lists workspace-relative candidates for a script reference.
 * Names resolve to `.bb/codemode/` first, then `.bb/workflows/`.
 */
export function resolveScriptPaths(ref: { name?: string; scriptPath?: string }): ScriptPathResolution {
  const { name, scriptPath } = ref;
  if (name !== undefined && scriptPath !== undefined) {
    return { ok: false, reason: 'Provide either name or scriptPath, not both.' };
  }
  if (name !== undefined) {
    if (!SCRIPT_NAME_PATTERN.test(name)) {
      return { ok: false, reason: `Script name '${name}' must be kebab-case: lowercase letters, digits and '-', up to 64 characters.` };
    }
    return { ok: true, candidates: [`.bb/codemode/${name}.js`, `.bb/workflows/${name}.js`] };
  }
  if (scriptPath !== undefined) return normaliseScriptPath(scriptPath);
  return { ok: false, reason: 'Provide a script name or scriptPath.' };
}

// ---------------------------------------------------------------------------
// Parse-only validation
// ---------------------------------------------------------------------------

/** Validation never runs code, so this only bounds a pathological parse. */
const VALIDATE_DEADLINE_MS = 2_000;
const VALIDATE_MEMORY_LIMIT_BYTES = 32 * 1024 * 1024;
/** The wrapper adds one line before the script body. */
const WRAPPER_LINE_OFFSET = 1;

let modulePromise: Promise<QuickJSWASMModule> | null = null;

const getModule = (): Promise<QuickJSWASMModule> => {
  if (modulePromise === null) {
    modulePromise = newQuickJSWASMModuleFromVariant(variant).catch((error: unknown) => {
      modulePromise = null;
      throw error;
    });
  }
  return modulePromise;
};

const wrapForValidation = (code: string): string => `(async function __validate__() {\n${code}\n})`;

/** Mirrors the sandbox, which runs the stripped source when stripping succeeds and the raw source otherwise. */
const stripTypes = (wrapped: string): string => {
  try {
    return stripTypeScriptTypes(wrapped, { mode: 'strip' });
  } catch {
    return wrapped;
  }
};

const describeSyntaxError = (error: unknown): string => {
  if (!isRecord(error)) return `SyntaxError: ${typeof error === 'string' ? error : 'Invalid script'}`;
  const name = typeof error['name'] === 'string' ? error['name'] : 'SyntaxError';
  const message = typeof error['message'] === 'string' ? error['message'] : 'Invalid script';
  const stack = typeof error['stack'] === 'string' ? error['stack'] : '';
  const lineMatch = /script\.js:(\d+)(?::(\d+))?/.exec(stack);
  if (lineMatch === null) return `${name}: ${message}`;
  const line = Math.max(1, Number(lineMatch[1]) - WRAPPER_LINE_OFFSET);
  const column = lineMatch[2] === undefined ? '' : `:${lineMatch[2]}`;
  return `${name}: ${message} (line ${line}${column})`;
};

const compileOnly = async (source: string): Promise<string | null> => {
  const mod = await getModule();
  const runtime = mod.newRuntime();
  runtime.setMemoryLimit(VALIDATE_MEMORY_LIMIT_BYTES);
  const deadline = Date.now() + VALIDATE_DEADLINE_MS;
  runtime.setInterruptHandler(() => Date.now() > deadline);
  const vm = runtime.newContext();
  try {
    const result = vm.evalCode(source, 'script.js', { compileOnly: true });
    if (result.error === undefined) {
      result.value.dispose();
      return null;
    }
    const errorHandle: QuickJSHandle = result.error;
    const dumped: unknown = vm.dump(errorHandle);
    errorHandle.dispose();
    return describeSyntaxError(dumped);
  } finally {
    vm.dispose();
    runtime.dispose();
  }
};

/**
 * Checks a script without running it.
 * Strips `@input` heredocs and `export const meta`, strips TypeScript types,
 * then compiles the async wrapper in QuickJS with `compileOnly`.
 */
export async function validateScriptSource(
  code: string,
): Promise<{ valid: boolean; bytes: number; meta: ScriptMeta | null; errors: string[] }> {
  const bytes = utf8ByteLength(code);
  if (code.trim() === '') return { valid: false, bytes, meta: null, errors: ['Script is empty.'] };
  if (bytes > MAX_SCRIPT_BYTES) {
    return {
      valid: false,
      bytes,
      meta: null,
      errors: [`Script is ${bytes} bytes, over the ${MAX_SCRIPT_BYTES}-byte limit.`],
    };
  }
  const { code: withoutInputs } = extractInputBlocks(code);
  const { meta, executableCode, metaError } = extractWorkflowMeta(withoutInputs);
  const errors: string[] = [];
  if (metaError !== null) {
    errors.push(metaError);
    if (executableCode === withoutInputs) {
      return { valid: false, bytes, meta, errors };
    }
  }
  const syntaxError = await compileOnly(stripTypes(wrapForValidation(executableCode)));
  if (syntaxError !== null) errors.push(syntaxError);
  return { valid: errors.length === 0, bytes, meta, errors };
}
