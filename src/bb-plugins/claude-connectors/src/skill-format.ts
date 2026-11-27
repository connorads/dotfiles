export type SkillOrigin =
  | { readonly kind: 'org-plugin'; readonly pluginId: string; readonly pluginName: string; readonly marketplace: string; readonly version: string }
  | { readonly kind: 'custom-skill'; readonly skillId: string; readonly updatedAt: string };

export interface SkillSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly origin: SkillOrigin;
  readonly files: readonly string[];
}

export interface ExtractedSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly origin: SkillOrigin;
  readonly files: ReadonlyMap<string, Uint8Array>;
}

export interface ParsedFrontmatter {
  readonly name?: string;
  readonly description?: string;
  readonly disableModelInvocation?: boolean;
}

const decoder = new TextDecoder('utf-8', { fatal: true });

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

export interface PluginZipMeta {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly marketplace: string;
  readonly version: string;
}

/**
 * Extracts skills from an org plugin archive. Each skill lives under `skills/<dir>/SKILL.md`
 * (optionally beneath a single top-level wrapper folder) along with any sibling files.
 */
export function extractPluginSkills(entries: ReadonlyMap<string, Uint8Array>, meta: PluginZipMeta): ExtractedSkill[] {
  const roots = new Map<string, { dirName: string; skillMdPath: string }>();
  for (const path of entries.keys()) {
    const match = path.match(/^(?:([^/]+)\/)?skills\/([^/]+)\/SKILL\.md$/);
    if (!match) continue;
    const prefix = match[1] ? `${match[1]}/skills/${match[2]}/` : `skills/${match[2]}/`;
    roots.set(prefix, { dirName: match[2]!, skillMdPath: path });
  }

  const skills: ExtractedSkill[] = [];
  for (const [prefix, { dirName, skillMdPath }] of [...roots.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const rawMd = entries.get(skillMdPath);
    if (!rawMd) continue;
    const text = Buffer.from(rawMd).toString('utf8');
    const fm = parseSkillFrontmatter(text);
    if (fm.disableModelInvocation === true) continue;

    const name = fm.name || dirName;
    const files = new Map<string, Uint8Array>();
    for (const [path, bytes] of entries) {
      if (path.startsWith(prefix)) {
        const rel = path.slice(prefix.length);
        if (rel) files.set(rel, bytes);
      }
    }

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
      files,
    });
  }
  return skills;
}

export interface StandaloneSkillZipMeta {
  readonly skillId: string;
  readonly name: string;
  readonly description: string;
  readonly updatedAt: string;
}

/** Extracts a standalone custom skill archive (`SKILL.md` at archive root or one folder deep). */
export function extractStandaloneSkill(entries: ReadonlyMap<string, Uint8Array>, meta: StandaloneSkillZipMeta): ExtractedSkill | null {
  let prefix: string | null = null;
  let skillMdPath: string | null = null;

  if (entries.has('SKILL.md')) {
    prefix = '';
    skillMdPath = 'SKILL.md';
  } else {
    for (const path of [...entries.keys()].sort()) {
      const match = path.match(/^([^/]+)\/SKILL\.md$/);
      if (match) {
        prefix = `${match[1]}/`;
        skillMdPath = path;
        break;
      }
    }
  }
  if (prefix === null || skillMdPath === null) return null;

  const rawMd = entries.get(skillMdPath)!;
  const fm = parseSkillFrontmatter(Buffer.from(rawMd).toString('utf8'));
  if (fm.disableModelInvocation === true) return null;

  const name = fm.name || meta.name;
  const description = fm.description || meta.description;
  const files = new Map<string, Uint8Array>();
  for (const [path, bytes] of entries) {
    if (prefix === '' || path.startsWith(prefix)) {
      const rel = prefix === '' ? path : path.slice(prefix.length);
      if (rel) files.set(rel, bytes);
    }
  }

  return {
    id: name,
    name,
    description,
    origin: { kind: 'custom-skill', skillId: meta.skillId, updatedAt: meta.updatedAt },
    files,
  };
}

/** Normalises and jails a requested skill file path. Empty/omitted defaults to `SKILL.md`. */
export function normaliseSkillFilePath(requested?: string): string {
  const trimmed = (requested ?? '').trim();
  if (!trimmed) return 'SKILL.md';
  if (trimmed.includes('\0') || trimmed.includes('\\') || trimmed.startsWith('/')) {
    throw new Error(`Invalid skill file path "${requested}". Use a relative path inside the skill directory.`);
  }
  const parts = trimmed.split('/');
  const clean: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      throw new Error(`Invalid skill file path "${requested}". Path traversal is not allowed.`);
    }
    clean.push(part);
  }
  if (clean.length === 0) return 'SKILL.md';
  return clean.join('/');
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
 * keeping full descriptions so triggering stays faithful to the authored frontmatter.
 */
export function formatSkillsInstruction(
  profile: string,
  skills: readonly SkillSummary[],
  maxChars = DEFAULT_INSTRUCTION_BUDGET,
): string {
  const header = `Organisation skills from the "${profile}" Claude profile are enabled. `
    + 'When a task matches a skill below, call claude_skills_read with its id before proceeding; '
    + 'use its optional `file` parameter to read bundled references or scripts. '
    + 'Call claude_skills_list to inspect files or refresh the list.';

  if (skills.length === 0) {
    return `${header} No cached skills are loaded yet; call claude_skills_list to sync them.`;
  }

  const lines: string[] = [header, '', `Available "${profile}" profile skills:`];
  let used = lines.join('\n').length;
  let omitted = 0;

  for (const skill of skills) {
    const desc = skill.description.replace(/\s+/g, ' ').trim();
    const line = desc ? `- ${skill.id}: ${desc}` : `- ${skill.id}`;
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
