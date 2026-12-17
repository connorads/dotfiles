import { beforeAll, describe, expect, it } from 'vitest';
import { extractWorkflowMeta, MAX_SCRIPT_BYTES, resolveScriptPaths, validateScriptSource } from './scripts.ts';

const lineCount = (text: string): number => text.split('\n').length;

const STOCK_WORKFLOW = `export const meta = {
  name: 'review-changes',
  description: 'Review changed files across dimensions, verify each finding',
  phases: [{ title: 'Review' }, { title: 'Verify', detail: "one verifier per reviewer" }],
}
const DIMENSIONS = [{ key: 'bugs', prompt: '...' }]
const results = await pipeline(
  DIMENSIONS,
  (d) => agent(d.prompt, { label: \`review:\${d.key}\`, phase: 'Review' }),
)
return results.filter(Boolean)
`;

describe('extractWorkflowMeta', () => {
  it('extracts and blanks a stock .bb/workflows meta block', () => {
    const { meta, executableCode, metaError } = extractWorkflowMeta(STOCK_WORKFLOW);
    expect(metaError).toBeNull();
    expect(meta).toStrictEqual({
      name: 'review-changes',
      description: 'Review changed files across dimensions, verify each finding',
      phases: [{ title: 'Review' }, { title: 'Verify', detail: 'one verifier per reviewer' }],
    });
    expect(lineCount(executableCode)).toBe(lineCount(STOCK_WORKFLOW));
    expect(executableCode.split('\n').slice(0, 5)).toStrictEqual(['', '', '', '', '']);
    expect(executableCode.split('\n')[5]).toBe("const DIMENSIONS = [{ key: 'bugs', prompt: '...' }]");
    expect(executableCode).not.toContain('export');
  });

  it('accepts leading comments, a semicolon, trailing commas and quoted keys', () => {
    const code = "// header\n/* block */\nexport const meta = { 'name': \"x\", phases: [`A`.length ? { title: 'A' } : 0] };\nreturn 1";
    expect(extractWorkflowMeta(code).metaError).toMatch(/Expected/);
    const ok = "// header\n/* block */\nexport  const meta={ 'name': \"x\", // note\n  phases: [{ title: `A`, },], };\nreturn 1";
    const result = extractWorkflowMeta(ok);
    expect(result.meta).toStrictEqual({ name: 'x', phases: [{ title: 'A' }] });
    expect(result.executableCode).toBe('// header\n/* block */\n\n\nreturn 1');
  });

  it('passes plain scripts through unchanged', () => {
    const code = "const meta = { name: 'x' };\nreturn meta";
    expect(extractWorkflowMeta(code)).toStrictEqual({ meta: null, executableCode: code, metaError: null });
    const later = "return 1\nexport const meta = { name: 'x' }";
    expect(extractWorkflowMeta(later).meta).toBeNull();
  });

  it('never evaluates the meta block', () => {
    const code = "export const meta = { name: globalThis.process.exit(1) };\nreturn 1";
    const result = extractWorkflowMeta(code);
    expect(result.meta).toBeNull();
    expect(result.executableCode).toBe(code);
    expect(result.metaError).toMatch(/Only literal values are allowed, found 'globalThis'/);
  });

  it('rejects template interpolation, computed keys and spreads', () => {
    for (const body of ['{ name: `${x}` }', '{ [k]: 1 }', '{ ...base }']) {
      expect(extractWorkflowMeta(`export const meta = ${body};`).metaError).not.toBeNull();
    }
  });

  it('reports a wrongly shaped meta but still strips it', () => {
    const result = extractWorkflowMeta('export const meta = { name: 1, phases: [{ detail: "d" }] };\nreturn 1');
    expect(result.meta).toBeNull();
    expect(result.metaError).toContain('meta.name must be a string');
    expect(result.metaError).toContain('meta.phases[0].title must be a string');
    expect(result.executableCode).toBe('\nreturn 1');
  });

  it('decodes string escapes', () => {
    const result = extractWorkflowMeta(String.raw`export const meta = { description: 'a\'b\n\u00e9\u{1F600}\x41' }`);
    expect(result.meta).toStrictEqual({ description: "a'b\né😀A" });
  });
});

describe('resolveScriptPaths', () => {
  it('resolves names to codemode then workflows', () => {
    expect(resolveScriptPaths({ name: 'review-changes' })).toStrictEqual({
      ok: true,
      candidates: ['.bb/codemode/review-changes.js', '.bb/workflows/review-changes.js'],
    });
  });

  it('rejects names that are not kebab-case', () => {
    for (const name of ['', 'Review', '-lead', 'a_b', 'a/b', '../x', 'a.js', 'x'.repeat(65)]) {
      expect(resolveScriptPaths({ name }).ok).toBe(false);
    }
    expect(resolveScriptPaths({ name: 'x'.repeat(64) }).ok).toBe(true);
  });

  it('normalises relative script paths', () => {
    expect(resolveScriptPaths({ scriptPath: './scripts//a/./b.js' })).toStrictEqual({ ok: true, candidates: ['scripts/a/b.js'] });
    expect(resolveScriptPaths({ scriptPath: 'scripts\\b.ts' })).toStrictEqual({ ok: true, candidates: ['scripts/b.ts'] });
  });

  it('rejects traversal, absolute paths and null bytes', () => {
    for (const scriptPath of ['../escape.js', 'a/../../b.js', 'a/..', '..\\x.js', '/etc/passwd', '\\\\server\\x', 'C:\\x.js', 'a\0.js', '', './']) {
      expect(resolveScriptPaths({ scriptPath })).toMatchObject({ ok: false });
    }
  });

  it('requires exactly one reference', () => {
    expect(resolveScriptPaths({}).ok).toBe(false);
    expect(resolveScriptPaths({ name: 'a', scriptPath: 'a.js' }).ok).toBe(false);
  });
});

describe('validateScriptSource', () => {
  beforeAll(async () => {
    await validateScriptSource('return 1');
  });

  it('accepts valid JavaScript with top-level await and return', async () => {
    const result = await validateScriptSource("const r = await agent('x');\nreturn r");
    expect(result).toStrictEqual({ valid: true, bytes: 36, meta: null, errors: [] });
  });

  it('accepts TypeScript syntax', async () => {
    const code = 'interface Finding { file: string }\nconst xs: Finding[] = [];\nreturn xs as unknown as number[];';
    expect(await validateScriptSource(code)).toMatchObject({ valid: true, errors: [] });
  });

  it('reports syntax errors with the script line number', async () => {
    const result = await validateScriptSource('const a = 1;\nconst b = ;\nreturn a');
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/^SyntaxError: .+\(line 2:\d+\)$/);
  });

  it('rejects TypeScript that strip mode cannot erase', async () => {
    const result = await validateScriptSource('enum E { A }\nreturn E.A');
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/SyntaxError/);
  });

  it('does not run the script', async () => {
    const started = Date.now();
    const result = await validateScriptSource("for (;;) {}\nthrow new Error('ran')");
    expect(result.valid).toBe(true);
    expect(Date.now() - started).toBeLessThan(100);
  });

  it('does not run code that escapes the wrapper', async () => {
    const started = Date.now();
    await validateScriptSource('}); for (;;) {} (async function () {');
    expect(Date.now() - started).toBeLessThan(100);
  });

  it('validates stock workflow scripts and returns their meta', async () => {
    const result = await validateScriptSource(STOCK_WORKFLOW);
    expect(result.valid).toBe(true);
    expect(result.meta?.name).toBe('review-changes');
  });

  it('strips @input heredocs before compiling', async () => {
    const code = "// @input: brief <<'EOF'\nthis is ) not ( code\nEOF\nreturn inputs.brief";
    expect(await validateScriptSource(code)).toMatchObject({ valid: true });
  });

  it('fails on a non-literal meta block without secondary export syntax noise', async () => {
    const result = await validateScriptSource('export const meta = { name: makeName() };\nreturn 1');
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/^export const meta: /);
  });

  it('allows comments between export const meta = and the opening brace', async () => {
    const result = await validateScriptSource(
      "export const meta = /* leading comment */ {\n  name: 'g2',\n  description: 'test',\n  phases: [{ title: 'P1' }],\n};\nreturn 1;",
    );
    expect(result.valid).toBe(true);
    expect(result.meta?.name).toBe('g2');
    expect(result.errors).toEqual([]);
  });

  it('rejects empty and oversized sources', async () => {
    expect(await validateScriptSource('  \n')).toMatchObject({ valid: false, errors: ['Script is empty.'] });
    const big = await validateScriptSource(`// ${'x'.repeat(MAX_SCRIPT_BYTES)}`);
    expect(big.valid).toBe(false);
    expect(big.bytes).toBe(MAX_SCRIPT_BYTES + 3);
    expect(big.errors[0]).toMatch(/over the 524288-byte limit/);
  });
});
