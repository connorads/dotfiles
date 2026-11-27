import { posix, relative, resolve, sep } from 'node:path';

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

/**
 * Extracts a full org plugin archive (preserving `skills/<dir>/...` and plugin-level files)
 * along with discovered skill metadata.
 */
export function extractPluginArchive(entries: ReadonlyMap<string, Uint8Array>, meta: PluginZipMeta): ExtractedBundle {
  const wrappers = new Set<string>();
  for (const path of entries.keys()) {
    const match = path.match(/^(?:([^/]+)\/)?skills\/([^/]+)\/SKILL\.md$/);
    if (match) wrappers.add(match[1] ? `${match[1]}/` : '');
  }
  const commonWrapper = wrappers.size === 1 ? [...wrappers][0]! : '';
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
    if (fm.disableModelInvocation === true) continue;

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
export function extractStandaloneArchive(entries: ReadonlyMap<string, Uint8Array>, meta: StandaloneSkillZipMeta): ExtractedBundle {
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
  if (fm.disableModelInvocation === true) return { bundleFiles: new Map(), skills: [] };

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
