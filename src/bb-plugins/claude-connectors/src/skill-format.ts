import { posix, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

export type SkillOrigin =
  | { readonly kind: 'org-plugin'; readonly pluginId: string; readonly pluginName: string; readonly marketplace: string; readonly version: string }
  | { readonly kind: 'custom-skill'; readonly skillId: string; readonly updatedAt: string };

export interface SkillSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly origin: SkillOrigin;
  /** Absolute path to the materialised skill directory on disk (holding SKILL.md). */
  readonly skillDir: string;
  readonly files: readonly string[];
}

export interface ExtractedSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly origin: SkillOrigin;
  /** Relative directory inside the bundle root, e.g. `skills/pr-review` or `.`. */
  readonly skillRelDir: string;
  readonly files: readonly { readonly relPath: string; readonly size: number }[];
  readonly disableModelInvocation?: boolean;
}

export interface ExtractedBundle {
  readonly bundleFiles: ReadonlyMap<string, Uint8Array>;
  readonly skills: readonly ExtractedSkill[];
}

export interface ParsedFrontmatter {
  readonly name?: string;
  readonly description?: string;
  readonly disableModelInvocation?: boolean;
}

const decoder = new TextDecoder('utf-8', { fatal: true });

/** Converts an arbitrary plugin or skill name into a safe single directory segment. */
export function safeDirSegment(raw: string, fallback: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^\.+|\.+$/g, '').slice(0, 80);
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(["\\ntr])/g, (_, ch: string) =>
      ch === 'n' ? '\n' : ch === 't' ? '\t' : ch === 'r' ? '\r' : ch);
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return trimmed;
}

/**
 * Parses the YAML frontmatter fields relevant to skill discovery (`name`, `description`,
 * `disable-model-invocation`). Supports single-line, quoted, folded (`>`), literal (`|`),
 * and indented continuation blocks.
 */
export function parseSkillFrontmatter(markdown: string): ParsedFrontmatter {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return {};

  const lines = match[1]!.split(/\r?\n/);
  const fields = new Map<string, string>();
  let currentKey: string | null = null;
  let blockMode: 'folded' | 'literal' | 'plain' | null = null;
  let blockLines: string[] = [];

  const flush = () => {
    if (!currentKey || blockMode === null) return;
    if (blockMode === 'literal') {
      fields.set(currentKey, blockLines.join('\n').trim());
    } else if (blockMode === 'folded') {
      const joined = blockLines
        .map(line => line.trim())
        .reduce((acc, line) => {
          if (!line) return acc ? `${acc}\n` : '';
          if (!acc) return line;
          return acc.endsWith('\n') ? `${acc}${line}` : `${acc} ${line}`;
        }, '');
      fields.set(currentKey, joined.trim());
    } else {
      fields.set(currentKey, blockLines.map(l => l.trim()).filter(Boolean).join(' '));
    }
    currentKey = null;
    blockMode = null;
    blockLines = [];
  };

  for (const line of lines) {
    const kv = line.match(/^([a-zA-Z0-9_-]+):(?:\s*(.*))?$/);
    if (kv && !line.startsWith(' ') && !line.startsWith('\t')) {
      flush();
      const key = kv[1]!;
      const value = (kv[2] ?? '').trim();
      if (value === '>' || value === '>-' || value === '>+') {
        currentKey = key;
        blockMode = 'folded';
        blockLines = [];
      } else if (value === '|' || value === '|-' || value === '|+') {
        currentKey = key;
        blockMode = 'literal';
        blockLines = [];
      } else if (value === '') {
        currentKey = key;
        blockMode = 'plain';
        blockLines = [];
      } else {
        currentKey = key;
        blockMode = 'plain';
        blockLines = [unquoteYamlScalar(value)];
      }
      continue;
    }
    if (currentKey !== null && (/^\s+/.test(line) || line === '')) {
      blockLines.push(line);
    }
  }
  flush();

  const name = fields.get('name')?.trim() || undefined;
  const description = fields.get('description')?.trim() || undefined;
  const disableRaw = fields.get('disable-model-invocation')?.trim().toLowerCase();
  const disableModelInvocation = disableRaw === 'true' ? true : disableRaw === 'false' ? false : undefined;
  return { name, description, disableModelInvocation };
}

/** Strips a single common top-level wrapper folder when every entry in the archive shares it. */
function stripWrapper(entries: ReadonlyMap<string, Uint8Array>, prefix: string): Map<string, Uint8Array> {
  if (!prefix) return new Map(entries);
  const out = new Map<string, Uint8Array>();
  for (const [path, bytes] of entries) {
    if (path.startsWith(prefix)) {
      const rel = path.slice(prefix.length);
      if (rel) out.set(rel, bytes);
    }
  }
  return out;
}

export interface PluginZipMeta {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly marketplace: string;
  readonly version: string;
}

const RESERVED_PLUGIN_ROOTS = new Set([
  'skills', 'agents', 'commands', 'hooks', '.claude-plugin', 'themes', 'output-styles', 'monitors', 'workflows',
]);

function detectPluginWrapper(entries: ReadonlyMap<string, Uint8Array>): string {
  const skillWrappers = new Set<string>();
  for (const path of entries.keys()) {
    const match = path.match(/^(?:([^/]+)\/)?skills\/([^/]+)\/SKILL\.md$/);
    if (match) skillWrappers.add(match[1] ? `${match[1]}/` : '');
  }
  if (skillWrappers.size === 1) return [...skillWrappers][0]!;
  if (skillWrappers.size > 1) return '';

  const componentWrappers = new Set<string>();
  for (const path of entries.keys()) {
    const match = path.match(
      /^(?:([^/]+)\/)?(?:\.claude-plugin\/plugin\.json|hooks\/hooks\.json|\.mcp\.json|\.lsp\.json|(?:agents|commands|hooks|themes|output-styles|monitors|workflows)\/.+)$/,
    );
    if (match) componentWrappers.add(match[1] ? `${match[1]}/` : '');
  }
  if (componentWrappers.size === 1) return [...componentWrappers][0]!;
  if (componentWrappers.size > 1) return '';

  if (entries.size === 0) return '';
  let sharedTop: string | null = null;
  for (const path of entries.keys()) {
    const slash = path.indexOf('/');
    if (slash <= 0) return '';
    const top = path.slice(0, slash);
    if (RESERVED_PLUGIN_ROOTS.has(top)) return '';
    if (sharedTop === null) sharedTop = top;
    else if (sharedTop !== top) return '';
  }
  return sharedTop ? `${sharedTop}/` : '';
}

/**
 * Extracts a full org plugin archive (preserving `skills/<dir>/...` and plugin-level files)
 * along with discovered skill metadata.
 */
export function extractPluginArchive(
  entries: ReadonlyMap<string, Uint8Array>,
  meta: PluginZipMeta,
  { includeModelDisabled = false }: { includeModelDisabled?: boolean } = {},
): ExtractedBundle {
  const commonWrapper = detectPluginWrapper(entries);
  const bundleFiles = stripWrapper(entries, commonWrapper);

  const skillRoots = new Map<string, string>();
  for (const path of bundleFiles.keys()) {
    const match = path.match(/^skills\/([^/]+)\/SKILL\.md$/);
    if (match) skillRoots.set(match[1]!, path);
  }

  const skills: ExtractedSkill[] = [];
  for (const [dirName, skillMdPath] of [...skillRoots.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const rawMd = bundleFiles.get(skillMdPath);
    if (!rawMd) continue;
    const fm = parseSkillFrontmatter(Buffer.from(rawMd).toString('utf8'));
    if (!includeModelDisabled && fm.disableModelInvocation === true) continue;

    const name = fm.name || dirName;
    const prefix = `skills/${dirName}/`;
    const files: { relPath: string; size: number }[] = [];
    for (const [path, bytes] of bundleFiles) {
      if (path.startsWith(prefix)) {
        const relPath = path.slice(prefix.length);
        if (relPath) files.push({ relPath, size: bytes.byteLength });
      }
    }
    files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

    skills.push({
      id: `${meta.pluginName}:${name}`,
      name,
      description: fm.description ?? '',
      origin: {
        kind: 'org-plugin',
        pluginId: meta.pluginId,
        pluginName: meta.pluginName,
        marketplace: meta.marketplace,
        version: meta.version,
      },
      skillRelDir: `skills/${dirName}`,
      files,
      ...(fm.disableModelInvocation === true ? { disableModelInvocation: true } : {}),
    });
  }

  return { bundleFiles, skills };
}

export interface StandaloneSkillZipMeta {
  readonly skillId: string;
  readonly name: string;
  readonly description: string;
  readonly updatedAt: string;
}

/** Extracts a standalone custom skill archive (`SKILL.md` at archive root or one folder deep). */
export function extractStandaloneArchive(
  entries: ReadonlyMap<string, Uint8Array>,
  meta: StandaloneSkillZipMeta,
  { includeModelDisabled = false }: { includeModelDisabled?: boolean } = {},
): ExtractedBundle {
  let wrapper = '';
  let found = false;
  if (entries.has('SKILL.md')) {
    found = true;
  } else {
    for (const path of [...entries.keys()].sort()) {
      const match = path.match(/^([^/]+)\/SKILL\.md$/);
      if (match) {
        wrapper = `${match[1]}/`;
        found = true;
        break;
      }
    }
  }
  if (!found) return { bundleFiles: new Map(), skills: [] };

  const bundleFiles = stripWrapper(entries, wrapper);
  const rawMd = bundleFiles.get('SKILL.md');
  if (!rawMd) return { bundleFiles: new Map(), skills: [] };

  const fm = parseSkillFrontmatter(Buffer.from(rawMd).toString('utf8'));
  if (!includeModelDisabled && fm.disableModelInvocation === true) return { bundleFiles: new Map(), skills: [] };

  const name = fm.name || meta.name;
  const description = fm.description || meta.description;
  const files = [...bundleFiles.entries()]
    .map(([relPath, bytes]) => ({ relPath, size: bytes.byteLength }))
    .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  return {
    bundleFiles,
    skills: [{
      id: name,
      name,
      description,
      origin: { kind: 'custom-skill', skillId: meta.skillId, updatedAt: meta.updatedAt },
      skillRelDir: '.',
      files,
      ...(fm.disableModelInvocation === true ? { disableModelInvocation: true } : {}),
    }],
  };
}

/**
 * Resolves a requested file path relative to `skillDir`, jailing it inside `jailRoot`
 * (which defaults to `skillDir`, or the plugin's `skills/` directory to allow `../<sibling>/...`).
 */
export function resolveSkillFilePath(
  skillDir: string,
  requested?: string,
  { jailRoot = skillDir }: { jailRoot?: string } = {},
): { readonly absolutePath: string; readonly displayPath: string } {
  const trimmed = (requested ?? '').trim();
  const rel = trimmed || 'SKILL.md';
  if (rel.includes('\0') || rel.includes('\\') || rel.startsWith('/')) {
    throw new Error(`Invalid skill file path "${requested}". Use a relative path inside the skill directory.`);
  }

  const root = resolve(jailRoot);
  const base = resolve(skillDir);
  const candidate = resolve(base, rel);
  if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) {
    throw new Error(`Invalid skill file path "${requested}". Path escapes the allowed skill boundary.`);
  }
  const display = posix.normalize(rel);
  return { absolutePath: candidate, displayPath: display === '.' ? 'SKILL.md' : display };
}

/** Checks whether `candidate` stays strictly within `root` (or equals it when `allowEqual` is true). */
export function isWithinDir(root: string, candidate: string, allowEqual = false): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  if (rel === '') return allowEqual;
  return !rel.startsWith('..') && !rel.startsWith(sep) && rel !== '..';
}

export type SkillLookupResult =
  | { readonly ok: true; readonly skill: SkillSummary }
  | { readonly ok: false; readonly reason: 'not-found' }
  | { readonly ok: false; readonly reason: 'ambiguous'; readonly matches: readonly string[] };

/** Resolves a skill query by exact id (case-insensitive) or unambiguous short skill name. */
export function resolveSkillQuery(skills: readonly SkillSummary[], query: string): SkillLookupResult {
  const wanted = query.trim().toLowerCase();
  if (!wanted) return { ok: false, reason: 'not-found' };

  const byId = skills.find(s => s.id.toLowerCase() === wanted);
  if (byId) return { ok: true, skill: byId };

  const byName = skills.filter(s => s.name.toLowerCase() === wanted);
  if (byName.length === 1) return { ok: true, skill: byName[0]! };
  if (byName.length > 1) return { ok: false, reason: 'ambiguous', matches: byName.map(s => s.id) };

  return { ok: false, reason: 'not-found' };
}

/** Decodes bytes as UTF-8 text, or returns null when the file appears to be binary. */
export function decodeTextFile(bytes: Uint8Array): string | null {
  for (let i = 0; i < Math.min(bytes.byteLength, 8192); i++) {
    if (bytes[i] === 0) return null;
  }
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

const DEFAULT_INSTRUCTION_BUDGET = 24_000;

/**
 * Formats the profile's synced org skills for `bb.agents.configure` instructions,
 * keeping full descriptions and exposing the materialised `SKILL.md` paths on disk.
 */
export function formatSkillsInstruction(
  profile: string,
  skills: readonly SkillSummary[],
  maxChars = DEFAULT_INSTRUCTION_BUDGET,
): string {
  const header = `Organisation skills from the "${profile}" Claude profile are enabled. `
    + 'When a task matches a skill below, read its SKILL.md file directly from disk (supporting relative references, sibling skills, scripts, and bundled assets). '
    + 'If that local path is unreachable from this environment, use claude_skills_read and claude_skills_list instead.';

  if (skills.length === 0) {
    return `${header} No cached skills are loaded yet; call claude_skills_list to sync them.`;
  }

  const lines: string[] = [header, '', `Available "${profile}" profile skills:`];
  let used = lines.join('\n').length;
  let omitted = 0;

  for (const skill of skills) {
    const desc = skill.description.replace(/\s+/g, ' ').trim();
    const pathPart = skill.skillDir ? ` (SKILL.md: ${skill.skillDir}/SKILL.md)` : '';
    const line = desc ? `- ${skill.id}: ${desc}${pathPart}` : `- ${skill.id}${pathPart}`;
    const reserve = omitted > 0 ? 80 : 120;
    if (used + line.length + 1 + reserve > maxChars) {
      omitted++;
      continue;
    }
    lines.push(line);
    used += line.length + 1;
  }

  if (omitted > 0) {
    lines.push(`(${omitted} more skills omitted for prompt length; call claude_skills_list to see all.)`);
  }
  return lines.join('\n');
}

export type OrgPluginRef =
  | { readonly kind: 'id'; readonly pluginId: string }
  | { readonly kind: 'name'; readonly query: string };

export type ParseRefResult<T> =
  | { readonly ok: true; readonly ref: T }
  | { readonly ok: false; readonly error: string };

const PLUGIN_ID_RE = /^plugin_[A-Za-z0-9_-]+$/;
const PLUGIN_URL_PATH_RE = /^\/plugins\/id\/(plugin_[A-Za-z0-9_-]+)\/?$/;
const SKILL_ID_RE = /^skill_[A-Za-z0-9_-]+$/;

/** Parses an org plugin ID, `https://claude.ai/plugins/id/plugin_...` URL, or plugin name. */
export function parseOrgPluginRef(raw: string): ParseRefResult<OrgPluginRef> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Plugin reference cannot be empty.' };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return { ok: false, error: 'Unsupported plugin URL. Expected https://claude.ai/plugins/id/plugin_...' };
    }
    if (url.protocol !== 'https:' || (url.hostname !== 'claude.ai' && url.hostname !== 'www.claude.ai')) {
      return { ok: false, error: 'Unsupported plugin URL. Expected https://claude.ai/plugins/id/plugin_...' };
    }
    const match = url.pathname.match(PLUGIN_URL_PATH_RE);
    if (!match) {
      return { ok: false, error: 'Unsupported plugin URL. Expected https://claude.ai/plugins/id/plugin_...' };
    }
    return { ok: true, ref: { kind: 'id', pluginId: match[1]! } };
  }
  if (trimmed.includes('://')) {
    return { ok: false, error: 'Unsupported plugin URL. Expected https://claude.ai/plugins/id/plugin_...' };
  }
  if (PLUGIN_ID_RE.test(trimmed)) {
    return { ok: true, ref: { kind: 'id', pluginId: trimmed } };
  }
  return { ok: true, ref: { kind: 'name', query: trimmed } };
}

export type StandaloneSkillRef =
  | { readonly kind: 'id'; readonly skillId: string }
  | { readonly kind: 'name'; readonly query: string };

/** Parses a standalone org skill ID (`skill_...`) or skill name. */
export function parseStandaloneSkillRef(raw: string): ParseRefResult<StandaloneSkillRef> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Skill reference cannot be empty.' };
  }
  if (SKILL_ID_RE.test(trimmed)) {
    return { ok: true, ref: { kind: 'id', skillId: trimmed } };
  }
  return { ok: true, ref: { kind: 'name', query: trimmed } };
}

function normaliseRelDir(dir: string): string {
  const clean = dir.trim().replace(/^\/+|\/+$/g, '');
  return clean === '.' ? '' : clean;
}

/**
 * Resolves a requested file path inside an in-memory archive bundle, jailing it inside `jailDir`.
 * Empty `baseDir`/`jailDir` represents the bundle root.
 */
export function resolveBundleFilePath(
  baseDir: string,
  requested?: string,
  { jailDir = baseDir, defaultFile }: { jailDir?: string; defaultFile?: string } = {},
): { readonly bundlePath: string; readonly displayPath: string } {
  const trimmed = (requested ?? '').trim();
  const rel = trimmed || defaultFile || '';
  if (!rel) {
    throw new Error('File path is required.');
  }
  if (rel.includes('\0') || rel.includes('\\') || rel.startsWith('/')) {
    throw new Error(`Invalid file path "${requested}". Use a relative path inside the bundle.`);
  }
  const base = normaliseRelDir(baseDir);
  const jail = normaliseRelDir(jailDir);
  const combined = base ? `${base}/${rel}` : rel;
  const normalized = posix.normalize(combined);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    throw new Error(`Invalid file path "${requested}". Path escapes the allowed bundle boundary.`);
  }
  if (jail && !normalized.startsWith(`${jail}/`)) {
    throw new Error(`Invalid file path "${requested}". Path escapes the allowed "${jail}" boundary.`);
  }
  const displayPath = base ? posix.relative(base, normalized) : normalized;
  return { bundlePath: normalized, displayPath };
}

const pluginManifestSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  version: z.string().optional(),
}).passthrough();

export interface PluginManifestSummary {
  readonly name?: string;
  readonly description?: string;
  readonly version?: string;
}

export interface PluginComponentsSummary {
  readonly agents: readonly string[];
  readonly commands: readonly string[];
  readonly hooks: readonly string[];
  readonly mcpConfigs: readonly string[];
}

export interface PluginBundleSummary {
  readonly manifest?: PluginManifestSummary;
  readonly components: PluginComponentsSummary;
  readonly files: readonly string[];
}

/** Summarises manifest metadata, non-skill components, and file listing from an extracted plugin bundle. */
export function summarizePluginBundle(bundle: ExtractedBundle): PluginBundleSummary {
  const files = [...bundle.bundleFiles.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const agents: string[] = [];
  const commands: string[] = [];
  const hooks: string[] = [];
  const mcpConfigs: string[] = [];

  for (const path of files) {
    if (path.startsWith('agents/')) agents.push(path);
    else if (path.startsWith('commands/')) commands.push(path);
    else if (path.startsWith('hooks/') || path === 'hooks.json') hooks.push(path);
    else if (path === '.mcp.json' || path.endsWith('/.mcp.json')) mcpConfigs.push(path);
  }

  let manifest: PluginManifestSummary | undefined;
  const manifestBytes = bundle.bundleFiles.get('.claude-plugin/plugin.json');
  if (manifestBytes) {
    const text = decodeTextFile(manifestBytes);
    if (text !== null) {
      try {
        const parsed = pluginManifestSchema.safeParse(JSON.parse(text));
        if (parsed.success) {
          manifest = {
            ...(parsed.data.name ? { name: parsed.data.name } : {}),
            ...(parsed.data.description ? { description: parsed.data.description } : {}),
            ...(parsed.data.version ? { version: parsed.data.version } : {}),
          };
        }
      } catch { /* ignore malformed plugin.json */ }
    }
  }

  return {
    ...(manifest ? { manifest } : {}),
    components: { agents, commands, hooks, mcpConfigs },
    files,
  };
}

export interface CatalogPluginEntry {
  readonly id: string;
  readonly name: string;
  readonly marketplace: string;
  readonly description: string;
}

export interface CatalogSkillEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

/** Multi-term case-insensitive filter across org plugins and standalone skills. */
export function filterOrgCatalog<P extends CatalogPluginEntry, S extends CatalogSkillEntry>(
  catalog: { readonly plugins: readonly P[]; readonly standaloneSkills: readonly S[] },
  query?: string,
): { readonly plugins: P[]; readonly standaloneSkills: S[] } {
  const terms = (query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) {
    return { plugins: [...catalog.plugins], standaloneSkills: [...catalog.standaloneSkills] };
  }
  const matches = (haystack: string) => {
    const lower = haystack.toLowerCase();
    return terms.every(term => lower.includes(term));
  };
  return {
    plugins: catalog.plugins.filter(p => matches(`${p.id} ${p.name} ${p.marketplace} ${p.description}`)),
    standaloneSkills: catalog.standaloneSkills.filter(s => matches(`${s.id} ${s.name} ${s.description}`)),
  };
}
