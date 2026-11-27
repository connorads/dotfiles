import type { PluginMentionItem } from '@get-bb/plugin-sdk';
import { isProfileName } from './choice.ts';
import type { SkillSummary } from './skill-format.ts';
import type { SkillReadOutput } from './skills-service.ts';

export const SKILLS_MENTION_PROVIDER_ID = 'org-skills';

export interface SkillMentionTarget {
  readonly profile: string;
  readonly skillId: string;
}

const SEPARATOR = '|';
const SUBTITLE_MAX = 120;
const RESOLVED_BODY_MAX = 48_000;

/** Encodes profile and skill id into a mention item id (BB calls resolve() without thread context). */
export function encodeSkillMentionId(target: SkillMentionTarget): string {
  if (!isProfileName(target.profile)) {
    throw new Error(`Invalid profile name "${target.profile}" for skill mention.`);
  }
  if (!target.skillId.trim()) {
    throw new Error('Skill id must be non-empty.');
  }
  return `${target.profile}${SEPARATOR}${target.skillId}`;
}

export function decodeSkillMentionId(itemId: string): SkillMentionTarget | null {
  const at = itemId.indexOf(SEPARATOR);
  if (at <= 0 || at === itemId.length - 1) return null;
  const profile = itemId.slice(0, at);
  const skillId = itemId.slice(at + 1);
  if (!isProfileName(profile) || !skillId.trim()) return null;
  return { profile, skillId };
}

function scoreSkill(skill: SkillSummary, terms: readonly string[]): number | null {
  const id = skill.id.toLowerCase();
  const name = skill.name.toLowerCase();
  const desc = skill.description.toLowerCase();
  let total = 0;

  for (const term of terms) {
    if (name === term || id === term) {
      total += 0;
    } else if (name.startsWith(term)) {
      total += 1;
    } else if (id.startsWith(term)) {
      total += 2;
    } else {
      const nameIdx = name.indexOf(term);
      const idIdx = id.indexOf(term);
      if (nameIdx > 0 && /[-_:]/.test(name[nameIdx - 1]!)) {
        total += 3;
      } else if (idIdx > 0 && /[-_:]/.test(id[idIdx - 1]!)) {
        total += 4;
      } else if (nameIdx >= 0 || idIdx >= 0) {
        total += 5;
      } else if (term.length >= 3 && desc.includes(term)) {
        total += 6;
      } else {
        return null;
      }
    }
  }
  return total;
}

function formatSubtitle(description: string): string | undefined {
  const clean = description.replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  return clean.length > SUBTITLE_MAX ? `${clean.slice(0, SUBTITLE_MAX - 1)}…` : clean;
}

/**
 * Filters and ranks profile org skills for composer mention autocomplete (`$` and `@`).
 * Empty query returns all skills up to `limit` (used by `$` if BB ever allows empty non-`@` queries).
 */
export function searchSkillMentions(
  profile: string,
  skills: readonly SkillSummary[],
  query: string,
  limit = 25,
): PluginMentionItem[] {
  const trimmed = query.trim().toLowerCase();
  const terms = trimmed ? trimmed.split(/\s+/).filter(Boolean) : [];

  const ranked: { skill: SkillSummary; score: number }[] = [];
  for (const skill of skills) {
    if (terms.length === 0) {
      ranked.push({ skill, score: 0 });
      continue;
    }
    const score = scoreSkill(skill, terms);
    if (score !== null) ranked.push({ skill, score });
  }

  ranked.sort((a, b) => a.score - b.score || a.skill.id.localeCompare(b.skill.id));
  return ranked.slice(0, limit).map(({ skill }) => {
    const subtitle = formatSubtitle(skill.description);
    return {
      id: encodeSkillMentionId({ profile, skillId: skill.id }),
      title: skill.id,
      ...(subtitle ? { subtitle } : {}),
      icon: 'Layers',
    };
  });
}

/** Formats a resolved skill pill as agent-only context so the agent gets SKILL.md and its local path immediately. */
export function formatResolvedSkillMention(read: SkillReadOutput, maxBodyChars = RESOLVED_BODY_MAX): string {
  const header = [`Organisation skill "${read.skill}" from the "${read.profile}" Claude profile:`];
  if (read.skillDir) {
    header.push(`Skill directory on disk: ${read.skillDir} (read references, sibling ../ skills, scripts, and assets directly when accessible locally).`);
  }
  const extras = (read.files ?? []).filter(f => f !== 'SKILL.md');
  if (extras.length > 0) {
    header.push(
      `Bundled files (${extras.length}): ${extras.slice(0, 20).join(', ')}${extras.length > 20 ? `, … (+${extras.length - 20} more)` : ''}. `
      + `If local disk paths are unreachable, call claude_skills_read({ skill: "${read.skill}", file: "<path>" }).`,
    );
  }

  const rawBody = read.content ?? '';
  const body = rawBody.length > maxBodyChars
    ? `${rawBody.slice(0, maxBodyChars)}\n\n[Truncated at ${maxBodyChars} characters; call claude_skills_read to inspect specific sections.]`
    : rawBody;

  return `${header.join('\n')}\n\n${body}`;
}
