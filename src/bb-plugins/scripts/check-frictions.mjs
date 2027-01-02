#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultFile = path.resolve(__dirname, '../docs/sdk-frictions.md');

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
  'Impact',
  'Category',
  'Upstream',
  'Scenario',
  'Symptom',
  'Workaround',
  'Ask',
  'Evidence',
];

const VALID_STATUS = new Set(['open', 'partial', 'tracked', 'ready-to-retire']);
const VALID_IMPACT = new Set(['daily', 'weekly', 'occasional', 'spike', 'cosmetic']);
const VALID_CATEGORY = new Set(['sdk-gap', 'app-bug', 'provider', 'cli', 'other']);
const VALID_VERIFIED_MODE = new Set(['repro', 'observed', 'code-read', 'unverified']);
const VERIFIED_RE = /^(\d{4}-\d{2}-\d{2}), .+\((repro|observed|code-read|unverified)\)$/;
const UPSTREAM_RE =
  /^(none|(exact|partial|related) (\[#\d+\]\(https:\/\/github\.com\/get-bb\/bb\/(issues|pull)\/\d+\)|<https:\/\/github\.com\/get-bb\/bb\/(issues|pull)\/\d+>)(?:.*)?)$/;
const FIELD_RE = /^- ([A-Z][A-Za-z0-9 ]*):\s*(.*)$/;
const MD_LINK_RE = /\[[^\]]+\]\(([^)]+)\)/g;

function printHelp() {
  console.log(`Usage:
  node check-frictions.mjs [file]                 Validate sdk-frictions.md (default)
  node check-frictions.mjs check [file]           Validate explicitly
  node check-frictions.mjs list [options] [file]  Query entries

List options:
  --unfiled               Only entries with Upstream: none
  --impact <csv>          Filter by Impact (daily,weekly,occasional,spike,cosmetic)
  --status <csv>          Filter by Status (open,partial,tracked,ready-to-retire)
  --category <csv>        Filter by Category (sdk-gap,app-bug,provider,cli,other)
  --verified <csv>        Filter by Verified mode (repro,observed,code-read,unverified)
  --section <text>        Case-insensitive substring match on H2 section
  --stale-days <N>        Only entries verified more than N days ago
  --search <text>         Case-insensitive substring match across entry text
  --limit <N>             Max rows to print in text mode (default: 50, 0 = all)
  --json                  Output structured JSON
  -h, --help              Show this help`);
}

function checkRelativeLinks({ text, entryTitle, fieldName, lineNum }, targetDir, errors) {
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

function parseAndValidateFrictions(filePath) {
  const errors = [];
  const entries = [];
  if (!fs.existsSync(filePath)) {
    return { errors: [`File not found: ${filePath}`], stats: null, entries };
  }

  const targetDir = path.dirname(filePath);
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  let currentH2 = null;
  let inFence = false;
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
          targetDir,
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
      if (foundOrder.join(',') !== REQUIRED_FIELDS.join(',')) {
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
          targetDir,
          errors,
        );
      }

      const verified = byKey.get('Verified');
      let verifiedDate = null;
      let verifiedMode = null;
      if (verified) {
        const vm = verified.value.match(VERIFIED_RE);
        if (!vm) {
          errors.push(
            `L${verified.line} (${title}): Verified must match "YYYY-MM-DD, ... (repro|observed|code-read|unverified)", got "${verified.value}"`,
          );
        } else {
          verifiedDate = vm[1];
          verifiedMode = vm[2];
        }
      }

      const status = byKey.get('Status');
      if (status && !VALID_STATUS.has(status.value)) {
        errors.push(
          `L${status.line} (${title}): invalid Status "${status.value}" (allowed: ${[...VALID_STATUS].join(', ')})`,
        );
      }

      const impact = byKey.get('Impact');
      if (impact && !VALID_IMPACT.has(impact.value)) {
        errors.push(
          `L${impact.line} (${title}): invalid Impact "${impact.value}" (allowed: ${[...VALID_IMPACT].join(', ')})`,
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
          `L${upstream.line} (${title}): invalid Upstream "${upstream.value}" (expected "none" or "exact|partial|related [#NNN](https://github.com/get-bb/bb/issues|pull/NNN)...")`,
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
          `L${status.line} (${title}): Status: tracked requires "Upstream: exact [#NNN](https://github.com/get-bb/bb/...)"`,
        );
      }

      entries.push({
        line: titleLine,
        section: currentH2,
        title,
        found: byKey.get('Found')?.value ?? '',
        verified: verified?.value ?? '',
        verifiedDate,
        verifiedMode,
        status: status?.value ?? '',
        impact: impact?.value ?? '',
        category: category?.value ?? '',
        upstream: upstream?.value ?? '',
        scenario: byKey.get('Scenario')?.value ?? '',
        symptom: byKey.get('Symptom')?.value ?? '',
        workaround: byKey.get('Workaround')?.value ?? '',
        ask: byKey.get('Ask')?.value ?? '',
        evidence: byKey.get('Evidence')?.value ?? '',
      });

      i = j;
      continue;
    }

    i += 1;
  }

  return {
    errors,
    entries,
    stats: {
      entries: entries.length,
      unconfirmedBullets: bulletCount,
    },
  };
}

function parseCsvSet(raw, validSet, flagName) {
  const values = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (values.length === 0) {
    console.error(`Error: ${flagName} requires at least one value`);
    process.exit(2);
  }
  for (const v of values) {
    if (!validSet.has(v)) {
      console.error(
        `Error: invalid value "${v}" for ${flagName} (allowed: ${[...validSet].join(', ')})`,
      );
      process.exit(2);
    }
  }
  return new Set(values);
}

function compactUpstream(upstream) {
  if (upstream === 'none') return 'unfiled';
  const m = upstream.match(/^(exact|partial|related)\s+\[(#\d+)\]/);
  if (m) return `${m[1]}:${m[2]}`;
  return upstream.slice(0, 24);
}

function truncate(text, maxLen) {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
}

function runList(argv) {
  let fileArg = null;
  let unfiled = false;
  let impactSet = null;
  let statusSet = null;
  let categorySet = null;
  let verifiedSet = null;
  let sectionQuery = null;
  let staleDays = null;
  let searchQuery = null;
  let limit = 50;
  let asJson = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        console.error(`Error: missing value for ${arg}`);
        process.exit(2);
      }
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '-h':
      case '--help':
        printHelp();
        return;
      case '--unfiled':
        unfiled = true;
        break;
      case '--impact':
        impactSet = parseCsvSet(next(), VALID_IMPACT, '--impact');
        break;
      case '--status':
        statusSet = parseCsvSet(next(), VALID_STATUS, '--status');
        break;
      case '--category':
        categorySet = parseCsvSet(next(), VALID_CATEGORY, '--category');
        break;
      case '--verified':
        verifiedSet = parseCsvSet(next(), VALID_VERIFIED_MODE, '--verified');
        break;
      case '--section':
        sectionQuery = next().toLowerCase();
        break;
      case '--stale-days': {
        const parsed = Number(next());
        if (!Number.isFinite(parsed) || parsed < 0) {
          console.error('Error: --stale-days must be a non-negative number');
          process.exit(2);
        }
        staleDays = parsed;
        break;
      }
      case '--search':
        searchQuery = next().toLowerCase();
        break;
      case '--limit': {
        const parsed = Number(next());
        if (!Number.isInteger(parsed) || parsed < 0) {
          console.error('Error: --limit must be a non-negative integer');
          process.exit(2);
        }
        limit = parsed;
        break;
      }
      case '--json':
        asJson = true;
        break;
      default:
        if (arg.startsWith('-')) {
          console.error(`Error: unknown flag "${arg}". Run with --help for usage.`);
          process.exit(2);
        }
        fileArg = arg;
        break;
    }
  }

  const targetPath = path.resolve(fileArg ?? defaultFile);
  const { errors, entries } = parseAndValidateFrictions(targetPath);
  if (errors.length > 0) {
    console.error(`FAIL ${path.relative(process.cwd(), targetPath)}: ${errors.length} error(s)`);
    for (const err of errors) console.error(`  - ${err}`);
    process.exit(1);
  }

  const nowMs = Date.now();
  const matched = entries.filter((e) => {
    if (unfiled && e.upstream !== 'none') return false;
    if (impactSet && !impactSet.has(e.impact)) return false;
    if (statusSet && !statusSet.has(e.status)) return false;
    if (categorySet && !categorySet.has(e.category)) return false;
    if (verifiedSet && (!e.verifiedMode || !verifiedSet.has(e.verifiedMode))) return false;
    if (sectionQuery && !e.section.toLowerCase().includes(sectionQuery)) return false;
    if (staleDays !== null) {
      if (!e.verifiedDate) return true;
      const verifiedMs = Date.parse(`${e.verifiedDate}T00:00:00Z`);
      const ageDays = (nowMs - verifiedMs) / 86_400_000;
      if (ageDays <= staleDays) return false;
    }
    if (searchQuery) {
      const hay = [
        e.title,
        e.found,
        e.scenario,
        e.symptom,
        e.workaround,
        e.ask,
        e.evidence,
      ]
        .join('\n')
        .toLowerCase();
      if (!hay.includes(searchQuery)) return false;
    }
    return true;
  });

  if (asJson) {
    const out = limit > 0 ? matched.slice(0, limit) : matched;
    console.log(
      JSON.stringify(
        {
          total: entries.length,
          matched: matched.length,
          returned: out.length,
          entries: out,
        },
        null,
        2,
      ),
    );
    return;
  }

  const shown = limit > 0 ? matched.slice(0, limit) : matched;
  for (const e of shown) {
    console.log(
      `L${e.line} [${e.impact}] [${e.status}] [${e.verifiedMode ?? '?'}] [${compactUpstream(e.upstream)}] ${e.title}`,
    );
    console.log(`  Scenario: ${truncate(e.scenario, 100)}`);
  }
  const omitted = matched.length - shown.length;
  const suffix = omitted > 0 ? ` (${omitted} more omitted; pass --limit 0 for all)` : '';
  console.log(`Matched ${matched.length} of ${entries.length} entries${suffix}`);
}

const args = process.argv.slice(2);
if (args[0] === '-h' || args[0] === '--help') {
  printHelp();
} else if (args[0] === 'list') {
  runList(args.slice(1));
} else {
  const fileArg = args[0] === 'check' ? args[1] : args[0];
  const targetPath = path.resolve(fileArg ?? defaultFile);
  const { errors, stats } = parseAndValidateFrictions(targetPath);
  if (errors.length > 0) {
    console.error(`FAIL ${path.relative(process.cwd(), targetPath)}: ${errors.length} error(s)`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exitCode = 1;
  } else {
    console.log(
      `OK ${path.relative(process.cwd(), targetPath)}: ${stats.entries} entries, ${stats.unconfirmedBullets} unconfirmed signals`,
    );
  }
}
