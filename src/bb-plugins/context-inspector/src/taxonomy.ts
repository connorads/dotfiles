import { plural } from './format';

export const sessionIds = ['shell', 'files', 'codemode', 'chat', 'reasoning', 'agents', 'media', 'compaction', 'other'] as const;
export const setupIds = ['cm_catalog', 'mcp', 'skills', 'agents_local', 'agents_global', 'baseline'] as const;
export const bucketIds = [...sessionIds, ...setupIds] as const;
export type BucketId = typeof bucketIds[number];
/** `unattributed` is what the provider measured and nothing explains. It is never a classified bucket. */
export type SegmentId = BucketId | 'unattributed';

/** Light then dark. */
type Pair = readonly [light: string, dark: string];
interface BucketInfo { label: string; colour: { fill: Pair; mark: Pair; icon: Pair } }
/** Quiet category hues. The contrast of every icon and tile label is checked in taxonomy.test.ts. */
export const bucketInfo: Record<SegmentId, BucketInfo> = {
  shell: { label: 'Shell', colour: { fill: ['#e3ede8', '#2a3732'], mark: ['#42a478', '#5ab18a'], icon: ['#2e5e49', '#aed1c1'] } },
  files: { label: 'Files', colour: { fill: ['#e3eaf1', '#2b343e'], mark: ['#498dd2', '#619dda'], icon: ['#33577b', '#b3cae1'] } },
  codemode: { label: 'Tool calls', colour: { fill: ['#e7ecef', '#2c3236'], mark: ['#5a8eb3', '#6f9ebe'], icon: ['#3d596c', '#b3c7d5'] } },
  chat: { label: 'Messages', colour: { fill: ['#eaeaea', '#323232'], mark: ['#535353', '#c0c0c0'], icon: ['#535353', '#c6c6c6'] } },
  reasoning: { label: 'Reasoning', colour: { fill: ['#f1ece4', '#3b352c'], mark: ['#cb9443', '#d8ab68'], icon: ['#6b522d', '#dec8a6'] } },
  agents: { label: 'Subagents', colour: { fill: ['#ebe7f0', '#38343d'], mark: ['#916bc1', '#b69bd7'], icon: ['#604a7d', '#d2c6df'] } },
  media: { label: 'Images', colour: { fill: ['#f1e9e5', '#3b332e'], mark: ['#c7784f', '#d69978'], icon: ['#754b36', '#dec4b5'] } },
  compaction: { label: 'Compaction summary', colour: { fill: ['#e9edee', '#2d3333'], mark: ['#5f98a0', '#7cacb3'], icon: ['#3e5b60', '#b2cacd'] } },
  other: { label: 'Other reported', colour: { fill: ['#ebecec', '#2f2f30'], mark: ['#646a72', '#a2a7ae'], icon: ['#52565d', '#bfc1c5'] } },
  cm_catalog: { label: 'Tool schemas', colour: { fill: ['#e6eaf0', '#31353b'], mark: ['#587fbc', '#8ba7d3'], icon: ['#3f5579', '#bfcadd'] } },
  mcp: { label: 'MCP tools', colour: { fill: ['#e3ecee', '#30393b'], mark: ['#469cac', '#7fbbc7'], icon: ['#305b63', '#b8d2d8'] } },
  skills: { label: 'Skills', colour: { fill: ['#efe6eb', '#3c3438'], mark: ['#b96690', '#d298b5'], icon: ['#75455e', '#ddc5d1'] } },
  agents_local: { label: 'Instructions (project)', colour: { fill: ['#f0ece3', '#3a372d'], mark: ['#bc9a3d', '#d0b772'], icon: ['#64542a', '#dacca7'] } },
  agents_global: { label: 'Instructions (global)', colour: { fill: ['#f0e9e3', '#3d3630'], mark: ['#c17b48', '#d6a480'], icon: ['#714d32', '#dfc9b9'] } },
  baseline: { label: 'System prompt', colour: { fill: ['#eeeeee', '#2b2b2b'], mark: ['#737373', '#979797'], icon: ['#5d5d5d', '#b4b4b4'] } },
  unattributed: { label: 'Unattributed', colour: { fill: ['#f7f7f7', '#1e1e1e'], mark: ['#7f7f7f', '#7c7c7c'], icon: ['#5c5c5c', '#adadad'] } },
};
const setup: ReadonlySet<SegmentId> = new Set(setupIds);
export const isSetup = (id: SegmentId) => setup.has(id);

export interface CategoryInput {
  id: string;
  label: string;
  kind: 'used' | 'reserved' | 'free' | 'deferred';
  tokens: number;
  entries: readonly { id: string; label: string; tokens: number; rawIndex?: number }[];
  /** Set by a classifier that read the request itself. Provider categories are mapped by name. */
  bucket?: BucketId;
  inputTokens?: number;
  outputTokens?: number;
}
export interface BucketItem { id: string; label: string; tokens: number; rawIndex: number | null }
export interface Bucket {
  id: BucketId;
  tokens: number;
  items: BucketItem[];
  /** How many items it holds, where that says more than their size. */
  hint: string | null;
  /** Tokens the model sent against tokens it got back, when the source reports both. */
  split: { input: number; output: number } | null;
}

/** User-level instruction files: a config directory directly under a home, or a system-wide directory. */
export function isGlobalInstructionPath(path: string): boolean {
  return /^(?:~|\/(?:home|Users)\/[^/]+|\/root)\/\.(?:claude|claude-profiles|codex|agents|config|gemini)\//.test(path)
    || /^\/(?:etc|Library)\//.test(path);
}

/** Exact names for the tools Claude Code and Codex ship. Any other tool stays a plain tool call. */
const toolBuckets: Record<string, BucketId> = {
  bash: 'shell', bashoutput: 'shell', killshell: 'shell', shell: 'shell', shell_command: 'shell', local_shell: 'shell', exec_command: 'shell', write_stdin: 'shell',
  read: 'files', write: 'files', edit: 'files', multiedit: 'files', notebookedit: 'files', glob: 'files', grep: 'files', apply_patch: 'files',
  read_file: 'files', write_file: 'files', edit_file: 'files', list_dir: 'files', grep_files: 'files',
  agent: 'agents', task: 'agents', sendmessage: 'agents', spawn_agent: 'agents', send_input: 'agents', wait_agent: 'agents', resume_agent: 'agents', close_agent: 'agents',
  view_image: 'media',
};
export function toolBucket(name: string): BucketId {
  const key = name.toLowerCase();
  return Object.hasOwn(toolBuckets, key) ? toolBuckets[key] : 'codemode';
}

function categoryBucket(label: string): BucketId {
  const name = label.toLowerCase();
  if (/^mcp\b/.test(name)) return 'mcp';
  if (/system prompt/.test(name)) return 'baseline';
  if (/system tools|tool definitions|custom agents/.test(name)) return 'cm_catalog';
  if (/^skills\b/.test(name)) return 'skills';
  if (/compact.*summary|summary.*compact/.test(name)) return 'compaction';
  if (/^messages\b/.test(name)) return 'chat';
  return 'other';
}
/** Where an entry of a mixed category belongs, or null when it stays with its category. */
function entryBucket(category: string, entry: string): { bucket: BucketId; side?: 'input' | 'output' } | null {
  if (/^memory files\b/i.test(category)) return { bucket: isGlobalInstructionPath(entry) ? 'agents_global' : 'agents_local' };
  if (/^messages\b/i.test(category)) {
    if (/^tool results$/i.test(entry)) return { bucket: 'codemode', side: 'output' };
    if (/^tool calls$/i.test(entry)) return { bucket: 'codemode', side: 'input' };
  }
  return null;
}

/** Groups provider categories into buckets, largest first. The bucket total always equals the used-category total. */
export function toBuckets(categories: readonly CategoryInput[]): Bucket[] {
  const found = new Map<BucketId, Bucket & { input: number; output: number }>();
  const at = (id: BucketId) => {
    const bucket = found.get(id) ?? { id, tokens: 0, items: [], hint: null, split: null, input: 0, output: 0 };
    found.set(id, bucket);
    return bucket;
  };
  for (const category of categories) {
    if (category.kind !== 'used' || category.tokens <= 0) continue;
    const home = at(category.bucket ?? categoryBucket(category.label));
    home.input += category.inputTokens ?? 0;
    home.output += category.outputTokens ?? 0;
    const listed = category.entries.reduce((sum, entry) => sum + entry.tokens, 0);
    // Entries that exceed their category were estimated separately, so moving them would invent tokens.
    const splits = !category.bucket && listed <= category.tokens;
    let left = category.tokens;
    const kept = home.items.length;
    for (const entry of category.entries) {
      const item: BucketItem = { id: `${category.id}/${entry.id}`, label: entry.label, tokens: entry.tokens, rawIndex: entry.rawIndex ?? null };
      const target = splits ? entryBucket(category.label, entry.label) : null;
      if (!target) { home.items.push(item); continue; }
      const bucket = at(target.bucket);
      bucket.items.push(item);
      bucket.tokens += entry.tokens;
      if (target.side) bucket[target.side] += entry.tokens;
      left -= entry.tokens;
    }
    home.tokens += left;
    if (home.id === 'other' && left > 0 && home.items.length === kept) home.items.push({ id: category.id, label: category.label, tokens: left, rawIndex: null });
  }
  return [...found.values()].filter(bucket => bucket.tokens > 0)
    .map(({ input, output, ...bucket }) => ({ ...bucket, items: bucket.items.sort((a, b) => b.tokens - a.tokens), hint: hintFor(bucket), split: input > 0 && output > 0 ? { input, output } : null }))
    .sort((a, b) => b.tokens - a.tokens);
}

function hintFor({ id, items }: Pick<Bucket, 'id' | 'items'>): string | null {
  if (!items.length) return null;
  if (id === 'agents_local') {
    const directories = new Set(items.filter(item => item.label.includes('/')).map(item => item.label.slice(0, item.label.lastIndexOf('/'))));
    return directories.size > 1 ? plural(directories.size, 'dir') : null;
  }
  if (id === 'mcp' || id === 'cm_catalog') return plural(items.length, 'tool');
  return id === 'skills' ? plural(items.length, 'skill') : null;
}
