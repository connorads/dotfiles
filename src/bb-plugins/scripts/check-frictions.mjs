#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultFile = path.resolve(__dirname, '../docs/sdk-frictions.md');
const targetPath = path.resolve(process.argv[2] ?? defaultFile);
const targetDir = path.dirname(targetPath);

const ALLOWED_H2 = new Set([
  'Entry format',
  'Ready to retire',
  'Open: SDK gaps',
  'Open: app and provider bugs',
  'Open: CLI and tooling',
  'Unconfirmed signals',
]);

const ENTRY_SECTIONS = new Set([
  'Ready to retire',
  'Open: SDK gaps',
  'Open: app and provider bugs',
  'Open: CLI and tooling',
]);

const REQUIRED_FIELDS = [
  'Found',
  'Verified',
  'Status',
  'Category',
  'Upstream',
  'Wanted',
  'Gap',
  'Workaround',
  'Ask',
  'Evidence',
];

const VALID_STATUS = new Set(['open', 'partial', 'tracked', 'ready-to-retire']);
const VALID_CATEGORY = new Set(['sdk-gap', 'app-bug', 'provider', 'cli', 'other']);
const VERIFIED_RE = /^\d{4}-\d{2}-\d{2}, .+\((observed|code-read|unverified)\)$/;
const UPSTREAM_RE =
  /^(none|(exact|partial|related) (\[#\d+\]\(https:\/\/github\.com\/get-bb\/bb\/(issues|pull)\/\d+\)|<https:\/\/github\.com\/get-bb\/bb\/(issues|pull)\/\d+>)(?:.*)?)$/;
const FIELD_RE = /^- ([A-Z][A-Za-z0-9 ]*):\s*(.*)$/;
const MD_LINK_RE = /\[[^\]]+\]\(([^)]+)\)/g;

function checkRelativeLinks({ text, entryTitle, fieldName, lineNum }, errors) {
  for (const match of text.matchAll(MD_LINK_RE)) {
    const rawDest = match[1].trim();
    if (
      rawDest.startsWith('http://') ||
      rawDest.startsWith('https://') ||
      rawDest.startsWith('#') ||
      rawDest.startsWith('mailto:')
    ) {
      continue;
    }
    const cleanDest = rawDest.split('#')[0].split('?')[0];
    if (!cleanDest) continue;
    const resolved = path.resolve(targetDir, cleanDest);
    if (!fs.existsSync(resolved)) {
      errors.push(
        `L${lineNum} (${entryTitle}): broken relative link in ${fieldName}: ${rawDest}`,
      );
    }
  }
}

function validateFrictions(filePath) {
  const errors = [];
  if (!fs.existsSync(filePath)) {
    return { errors: [`File not found: ${filePath}`], stats: null };
  }

  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  let currentH2 = null;
  let inFence = false;
  let entryCount = 0;
  let bulletCount = 0;
  const seenTitles = new Map();

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const lineNum = i + 1;

    if (line.startsWith('```')) {
      inFence = !inFence;
      i += 1;
      continue;
    }
    if (inFence) {
      i += 1;
      continue;
    }

    if (line.startsWith('## ')) {
      currentH2 = line.slice(3).trim();
      if (!ALLOWED_H2.has(currentH2)) {
        errors.push(`L${lineNum}: unknown H2 section "${currentH2}"`);
      }
      i += 1;
      continue;
    }

    if (currentH2 === 'Entry format') {
      i += 1;
      continue;
    }

    if (currentH2 === 'Unconfirmed signals') {
      if (line.startsWith('### ')) {
        errors.push(
          `L${lineNum}: H3 entry "${line.slice(4).trim()}" is not allowed inside "Unconfirmed signals"`,
        );
      } else if (line.startsWith('- ')) {
        bulletCount += 1;
        const body = line.slice(2).trim();
        if (!body) {
          errors.push(`L${lineNum}: empty bullet in "Unconfirmed signals"`);
        }
        checkRelativeLinks(
          { text: body, entryTitle: 'Unconfirmed signals', fieldName: 'bullet', lineNum },
          errors,
        );
      }
      i += 1;
      continue;
    }

    if (line.startsWith('### ')) {
      const title = line.slice(4).trim();
      const titleLine = lineNum;
      if (!currentH2 || !ENTRY_SECTIONS.has(currentH2)) {
        errors.push(`L${titleLine}: H3 entry "${title}" outside a valid entry section`);
      }
      const normTitle = title.toLowerCase();
      if (seenTitles.has(normTitle)) {
        errors.push(
          `L${titleLine}: duplicate H3 heading "${title}" (first seen at L${seenTitles.get(normTitle)})`,
        );
      } else {
        seenTitles.set(normTitle, titleLine);
      }

      // Collect lines until next H2 or H3 (outside fences)
      const entryLines = [];
      let j = i + 1;
      let innerFence = false;
      while (j < lines.length) {
        const nextLine = lines[j];
        if (nextLine.startsWith('```')) {
          innerFence = !innerFence;
        } else if (!innerFence && (nextLine.startsWith('## ') || nextLine.startsWith('### '))) {
          break;
        }
        entryLines.push({ num: j + 1, text: nextLine });
        j += 1;
      }

      // Parse top-level "- Key: value" fields
      const fields = [];
      let activeField = null;
      for (const item of entryLines) {
        if (!item.text.trim()) continue;
        const m = item.text.match(FIELD_RE);
        if (m) {
          activeField = { key: m[1], value: m[2].trim(), line: item.num };
          fields.push(activeField);
        } else if (item.text.startsWith('  ') && activeField) {
          activeField.value = `${activeField.value} ${item.text.trim()}`.trim();
        } else {
          errors.push(`L${item.num} (${title}): unexpected non-field line "${item.text.slice(0, 60)}"`);
        }
      }

      const foundOrder = fields.map((f) => f.key);
      const expectedJoined = REQUIRED_FIELDS.join(',');
      const foundJoined = foundOrder.join(',');
      if (foundJoined !== expectedJoined) {
        const missing = REQUIRED_FIELDS.filter((k) => !foundOrder.includes(k));
        const extra = foundOrder.filter((k) => !REQUIRED_FIELDS.includes(k));
        if (missing.length > 0) {
          errors.push(`L${titleLine} (${title}): missing fields: ${missing.join(', ')}`);
        }
        if (extra.length > 0) {
          errors.push(`L${titleLine} (${title}): disallowed fields: ${extra.join(', ')}`);
        }
        if (missing.length === 0 && extra.length === 0) {
          errors.push(
            `L${titleLine} (${title}): fields out of order (expected ${REQUIRED_FIELDS.join(' -> ')})`,
          );
        }
      }

      const byKey = new Map(fields.map((f) => [f.key, f]));
      for (const key of REQUIRED_FIELDS) {
        const f = byKey.get(key);
        if (!f) continue;
        if (!f.value) {
          errors.push(`L${f.line} (${title}): empty ${key} field`);
        }
        checkRelativeLinks(
          { text: f.value, entryTitle: title, fieldName: key, lineNum: f.line },
          errors,
        );
      }

      const verified = byKey.get('Verified');
      if (verified && !VERIFIED_RE.test(verified.value)) {
        errors.push(
          `L${verified.line} (${title}): Verified must match "YYYY-MM-DD, ... (observed|code-read|unverified)", got "${verified.value}"`,
        );
      }

      const status = byKey.get('Status');
      if (status && !VALID_STATUS.has(status.value)) {
        errors.push(
          `L${status.line} (${title}): invalid Status "${status.value}" (allowed: ${[...VALID_STATUS].join(', ')})`,
        );
      }

      const category = byKey.get('Category');
      if (category && !VALID_CATEGORY.has(category.value)) {
        errors.push(
          `L${category.line} (${title}): invalid Category "${category.value}" (allowed: ${[...VALID_CATEGORY].join(', ')})`,
        );
      }

      const upstream = byKey.get('Upstream');
      if (upstream && !UPSTREAM_RE.test(upstream.value)) {
        errors.push(
          `L${upstream.line} (${title}): invalid Upstream "${upstream.value}" (expected "none" or "exact|partial|related https://github.com/get-bb/bb/issues|pull/NNN...")`,
        );
      }

      if (status && currentH2 === 'Ready to retire' && status.value !== 'ready-to-retire') {
        errors.push(
          `L${status.line} (${title}): entry in "Ready to retire" must have Status: ready-to-retire`,
        );
      }
      if (status && currentH2 !== 'Ready to retire' && status.value === 'ready-to-retire') {
        errors.push(
          `L${status.line} (${title}): Status: ready-to-retire must live in "## Ready to retire"`,
        );
      }
      if (status && status.value === 'tracked' && upstream && !upstream.value.startsWith('exact ')) {
        errors.push(
          `L${status.line} (${title}): Status: tracked requires "Upstream: exact https://github.com/get-bb/bb/..."`,
        );
      }

      entryCount += 1;
      i = j;
      continue;
    }

    i += 1;
  }

  return {
    errors,
    stats: {
      entries: entryCount,
      unconfirmedBullets: bulletCount,
    },
  };
}

const { errors, stats } = validateFrictions(targetPath);
if (errors.length > 0) {
  console.error(`FAIL ${path.relative(process.cwd(), targetPath)}: ${errors.length} error(s)`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `OK ${path.relative(process.cwd(), targetPath)}: ${stats.entries} entries, ${stats.unconfirmedBullets} unconfirmed signals`,
);
