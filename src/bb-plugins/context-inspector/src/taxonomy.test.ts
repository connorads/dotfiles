import { describe, expect, it } from 'vitest';
import { bucketIds, bucketInfo, isGlobalInstructionPath, sessionIds, setupIds, toBuckets, toolBucket, type CategoryInput } from './taxonomy';

const category = (label: string, tokens: number, entries: [string, number][] = [], kind: CategoryInput['kind'] = 'used'): CategoryInput =>
  ({ id: `["claude","${label}",0]`, label, kind, tokens, entries: entries.map(([name, count], index) => ({ id: String(index), label: name, tokens: count })) });
const totals = (categories: CategoryInput[]) => Object.fromEntries(toBuckets(categories).map(bucket => [bucket.id, bucket.tokens]));

describe('toBuckets', () => {
  it('maps the categories Claude Code reports and leaves capacity out', () => {
    expect(totals([
      category('System prompt', 100), category('System tools', 200), category('MCP tools', 300), category('Skills', 400), category('Messages', 500),
      category('Autocompact buffer', 9_000, [], 'reserved'), category('Free space', 9_000, [], 'free'), category('MCP tools (deferred)', 9_000, [], 'deferred'),
    ])).toEqual({ chat: 500, skills: 400, mcp: 300, cm_catalog: 200, baseline: 100 });
  });
  it('splits instruction files into global and project by path', () => {
    const buckets = toBuckets([category('Memory files', 60, [
      ['/home/sam/.claude/CLAUDE.md', 10], ['/work/demo/CLAUDE.md', 20], ['/work/demo/packages/app/CLAUDE.md', 30],
    ])]);
    expect(buckets.map(bucket => [bucket.id, bucket.tokens, bucket.hint])).toEqual([['agents_local', 50, '2 dirs'], ['agents_global', 10, null]]);
  });
  it('splits messages by their reported kinds and keeps the remainder as messages', () => {
    const buckets = toBuckets([category('Messages', 100, [['Tool results', 60], ['Tool calls', 20], ['Assistant messages', 15]])]);
    expect(buckets.map(bucket => [bucket.id, bucket.tokens])).toEqual([['codemode', 80], ['chat', 20]]);
    expect(buckets[0]).toMatchObject({ hint: null, split: { input: 20, output: 60 } });
  });
  it('does not split a category whose entries exceed it', () => {
    const buckets = toBuckets([category('Messages', 100, [['Tool results', 90], ['User messages', 20]])]);
    expect(buckets.map(bucket => [bucket.id, bucket.tokens])).toEqual([['chat', 100]]);
    expect(buckets[0].items.map(item => item.tokens)).toEqual([90, 20]);
  });
  it('keeps unknown categories under their own label rather than guessing', () => {
    const [bucket] = toBuckets([category('Holograms', 70)]);
    expect(bucket).toMatchObject({ id: 'other', tokens: 70, items: [{ label: 'Holograms', tokens: 70 }] });
  });
  it('trusts a bucket the classifier already chose', () => {
    const [bucket] = toBuckets([{ ...category('Shell', 40, [['exec_command', 40]]), bucket: 'shell', inputTokens: 10, outputTokens: 30 }]);
    expect(bucket).toMatchObject({ id: 'shell', tokens: 40, hint: null, split: { input: 10, output: 30 } });
  });
  it('preserves the total whatever it splits', () => {
    const input = [category('Memory files', 90, [['/home/sam/.codex/AGENTS.md', 10], ['/work/demo/AGENTS.md', 20]]), category('Messages', 100, [['Tool results', 33]])];
    expect(toBuckets(input).reduce((sum, bucket) => sum + bucket.tokens, 0)).toBe(190);
  });
});

it.each([
  ['/home/sam/.claude/CLAUDE.md', true], ['/Users/sam/.codex/AGENTS.md', true], ['~/.agents/AGENTS.md', true], ['/etc/claude-code/CLAUDE.md', true],
  ['/work/demo/AGENTS.md', false], ['/work/demo/.claude/CLAUDE.md', false], ['/home/sam/CLAUDE.md', false],
])('%s global: %s', (path, global) => { expect(isGlobalInstructionPath(path)).toBe(global); });

it.each([
  ['Bash', 'shell'], ['exec_command', 'shell'], ['write_stdin', 'shell'], ['Read', 'files'], ['apply_patch', 'files'], ['Grep', 'files'],
  ['Agent', 'agents'], ['spawn_agent', 'agents'], ['mcp__demo__lookup', 'codemode'], ['view_image', 'media'], ['unheard_of', 'codemode'],
])('tool %s counts as %s', (name, bucket) => { expect(toolBucket(name)).toBe(bucket); });

describe('palette', () => {
  const channel = (value: number) => value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4;
  const luminance = (hex: string) => [1, 3, 5].reduce((sum, at, index) => sum + [0.2126, 0.7152, 0.0722][index] * channel(parseInt(hex.slice(at, at + 2), 16)), 0);
  const contrast = (a: string, b: string) => { const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (high + 0.05) / (low + 0.05); };
  it.each([...bucketIds, 'unattributed' as const])('%s icon and tile text pass WCAG AA in both themes', id => {
    const { fill, icon } = bucketInfo[id].colour;
    for (const theme of [0, 1] as const) expect(contrast(icon[theme], fill[theme])).toBeGreaterThanOrEqual(4.5);
    // BB's foreground, light then dark.
    expect(contrast('#333333', fill[0])).toBeGreaterThanOrEqual(4.5);
    expect(contrast('#c4c4c4', fill[1])).toBeGreaterThanOrEqual(4.5);
  });
  it('puts every bucket in exactly one section', () => {
    expect(new Set([...sessionIds, ...setupIds]).size).toBe(sessionIds.length + setupIds.length);
  });
});
