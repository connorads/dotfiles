import type { Timeline } from '../contracts';
import { boundedSections, indexPart, wireCategories, wireParts, type WireRequest } from './codex-wire';
import { rawSectionLimit } from '../native-contract';
import type { RawSource } from './raw-modal';
import { foldSteps, initialSteps, type StepObservation } from './steps';
import type { BucketId, CategoryInput } from './taxonomy';
import { buildContextView, type ContextInput, type ContextView } from './view-model';

export const previewFixtures = ['acp', 'claude', 'codex', 'drift', 'mismatch', 'compacted'] as const;
export type PreviewFixture = typeof previewFixtures[number];
export interface PreviewData { view: ContextView; timeline: Timeline; raw: RawSource | null; /** The measured size of the raw request. */ measured: number | null }

const start = Date.parse('2026-01-01T12:00:00Z');
/** A repeatable wave from 0 to 1, so the charts have some shape without random numbers. */
const wave = (index: number) => (Math.sin(index * 1.7) * Math.cos(index * 0.61) + 1) / 2;
type Request = Extract<StepObservation, { kind: 'request' }>;

function timeline(source: Timeline['source'], observations: StepObservation[]): Timeline {
  return { steps: foldSteps(initialSteps(), observations).steps, source, error: null };
}
/** Requests that grow from `first` to `last` tokens. The final one always equals the measured prompt. */
function growth(spec: { count: number; first: number; last: number; extra: (index: number, prompt: number) => Partial<Request>; buckets?: readonly BucketId[] }): StepObservation[] {
  const { count, first, last, extra, buckets = [] } = spec;
  const weights = Array.from({ length: count - 1 }, (_, index) => 0.15 + wave(index) ** 3 * 2);
  const total = weights.reduce((sum, value) => sum + value, 0);
  let prompt = first;
  return Array.from({ length: count }, (_, index): StepObservation[] => {
    if (index > 0) prompt += weights[index - 1] / total * (last - first);
    const size = index === count - 1 ? last : Math.round(prompt);
    const material: StepObservation[] = buckets.length ? [{ kind: 'material', bucket: buckets[Math.floor(wave(index * 3 + 1) * buckets.length) % buckets.length], chars: 1 }] : [];
    return [...material, { kind: 'request', at: start + index * 60_000, prompt: size, cacheRead: null, model: null, ...extra(index, size) }];
  }).flat();
}

const used = (label: string, tokens: number, entries: [string, number][] = []): CategoryInput => ({ id: label, label, kind: 'used', tokens, entries: entries.map(([name, size]) => ({ id: name, label: name, tokens: size })) });
const claudeCategories: CategoryInput[] = [
  used('System prompt', 4_200), used('System tools', 14_600), used('MCP tools', 9_800, [['mcp__demo__search', 5_100], ['mcp__demo__fetch', 4_700]]),
  used('Memory files', 11_900, [['/home/demo/.claude/CLAUDE.md', 5_200], ['/workspace/demo/AGENTS.md', 4_300], ['/workspace/demo/packages/app/AGENTS.md', 2_400]]),
  used('Skills', 6_300, [['interface-design', 900], ['testing', 700]]),
  used('Messages', 265_200, [['Tool results', 171_000], ['Assistant messages', 48_600], ['Tool calls', 31_400], ['User messages', 14_200]]),
  { id: 'free', label: 'Free space', kind: 'free', tokens: 655_000, entries: [] },
];
const base = { window: 1_000_000, estimated: false, boundary: null, missing: 'This agent reports the size of its context, but not what fills it.' } as const;
const claudeReading = (used: number) => ({ used, prompt: used, attribution: { source: 'snapshot', capturedAt: '2026-01-01T12:40:00Z', categories: claudeCategories, measured: used, request: null } }) satisfies Partial<ContextInput>;
const claude: ContextInput = { ...base, model: 'claude-opus-demo', ...claudeReading(312_000), autoCompactAt: 967_000 };
const cached = (index: number, prompt: number) => ({ model: 'claude-opus-demo', cacheRead: index === 0 ? 0 : index === 17 ? Math.round(prompt * 0.12) : Math.round(prompt * (0.9 + wave(index) * 0.09)) });
const claudeTimeline = (last: number) => timeline('transcript', [
  ...growth({ count: 26, first: 41_000, last: 640_000, extra: cached, buckets: ['chat', 'files', 'shell', 'codemode'] }), { kind: 'boundary', reason: 'compaction' },
  ...growth({ count: 18, first: 58_000, last, extra: (index, prompt) => cached(index + 30, prompt), buckets: ['files', 'shell', 'chat', 'reasoning'] }),
]);

const sentence = 'The synthetic workspace keeps its notes short and its checks quick. ';
const prose = (tokens: number) => sentence.repeat(Math.ceil(tokens * 4 / sentence.length)).slice(0, tokens * 4);
const sourceLine = 'export const total = items.map((item) => item.size).reduce((a, b) => a + b, 0);\n';
const source = (tokens: number) => sourceLine.repeat(Math.ceil(tokens * 3.5 / sourceLine.length)).slice(0, Math.round(tokens * 3.5));
const message = (role: string, text: string) => ({ type: 'message', role, content: [{ type: 'input_text', text }] });
function call(id: number, name: string, input: string, output: string) {
  return [{ type: 'function_call', name, arguments: input, call_id: `call-${id}` }, { type: 'function_call_output', call_id: `call-${id}`, output }];
}
function codexRequest(): WireRequest {
  const input: unknown[] = [
    message('developer', `<skills_instructions>\n${prose(3_100)}`),
    message('user', `# AGENTS.md instructions for /workspace/demo\n\n<INSTRUCTIONS>\n${prose(5_400)}\n\n--- project-doc ---\n\n${prose(3_600)}\n</INSTRUCTIONS>`),
    message('user', 'Find why the synthetic total is wrong and fix it.'),
  ];
  for (let index = 0; index < 60; index++) {
    const heavy = Math.round(400 + wave(index) ** 2 * 14_000);
    if (index % 5 === 4) input.push({ type: 'reasoning', summary: [{ type: 'summary_text', text: prose(350) }], encrypted_content: 'synthetic' });
    if (index % 9 === 8) input.push(message('assistant', prose(620)));
    if (index === 22) input.push(...call(index, 'exec_command', JSON.stringify({ cmd: 'pnpm test', workdir: '/workspace/demo' }), `Process exited with code 1\nOutput:\nFAIL src/total.test.ts\nExpected 12, received 9\n${source(900)}`));
    else if (index % 3 === 0) input.push(...call(index, 'exec_command', JSON.stringify({ cmd: `sed -n 1,200p src/module-${index}.ts` }), `Process exited with code 0\nOutput:\n${source(heavy)}`));
    else if (index % 3 === 1) input.push(...call(index, 'apply_patch', source(Math.round(heavy * 0.4)), 'Applied.'));
    else input.push(...call(index, 'mcp__demo__search', JSON.stringify({ query: `total ${index}` }), prose(heavy)));
  }
  input.push({ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'synthetic' }] });
  const tool = (name: string, size: number) => ({ type: 'function', name, description: prose(size), parameters: { type: 'object', properties: {} } });
  return { instructions: prose(4_800), tools: [tool('exec_command', 900), tool('apply_patch', 1_400), tool('update_plan', 300), tool('mcp__demo__search', 1_100), tool('mcp__demo__fetch', 800)], input };
}
function codex(): PreviewData {
  const parts = wireParts(codexRequest());
  const { categories, total } = wireCategories(parts);
  const measured = Math.round(total * 1.07);
  const [requestId, sessionId] = ['request-demo', 'session-demo'];
  const response = 1_800;
  return {
    measured,
    view: buildContextView({ ...base, model: 'gpt-6-demo', window: 475_000, used: measured + response, prompt: measured, autoCompactAt: null, attribution: { source: 'codex-trace', capturedAt: '2026-01-01T12:59:00Z', categories, measured, request: { requestId, sessionId } } }),
    timeline: timeline('events', growth({ count: 60, first: 27_000, last: measured, extra: (index, prompt) => ({ cacheRead: index === 0 ? 0 : Math.round(prompt * (index === 31 ? 0.2 : 0.92)) }) })),
    raw: {
      loadIndex: async () => ({ kind: 'available', requestId, providerSessionId: sessionId, capturedAt: '2026-01-01T12:59:00Z', totalTokens: total, parts: parts.map(indexPart) }),
      loadPart: async (_, index) => ({ kind: 'available', requestId, index, sections: boundedSections(parts[index], rawSectionLimit) }),
      copy: async () => true,
    },
  };
}

export function previewData(fixture: PreviewFixture): PreviewData {
  const claudeData = (input: ContextInput): PreviewData => ({ raw: null, measured: null, view: buildContextView(input), timeline: claudeTimeline(312_000) });
  switch (fixture) {
    case 'acp': return { raw: null, measured: null,
      view: buildContextView({ ...base, model: null, window: 256_000, used: 64_200, prompt: 64_200, autoCompactAt: null, attribution: null }), timeline: timeline('events', growth({ count: 14, first: 12_400, last: 64_200, extra: () => ({}) })) };
    case 'claude': return claudeData(claude);
    case 'codex': return codex();
    case 'drift': return claudeData({ ...claude, ...claudeReading(284_000) });
    case 'mismatch': return claudeData({ ...claude, ...claudeReading(240_000) });
    case 'compacted': return claudeData({ ...claude, boundary: 'compacted' });
  }
}
