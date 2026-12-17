import { experimental_defineHostEntry } from '@get-bb/plugin-sdk';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { hostContract } from './contracts.ts';
import { extractSlotExperiments, parseTranscript } from './src/transcript.ts';

const paths = new Map<string, string>();

async function findInProjects(projects: string, sessionId: string): Promise<string | null> {
  let entries;
  try {
    entries = await readdir(projects, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const project of entries) {
    const candidate = join(projects, project.name, `${sessionId}.jsonl`);
    if (project.isDirectory() && await stat(candidate).then(value => value.isFile(), () => false)) {
      return candidate;
    }
  }
  return null;
}

async function locate(configDir: string | null, sessionId: string) {
  const defaultDir = join(homedir(), '.claude');
  const candidates = configDir && configDir !== defaultDir ? [configDir, defaultDir] : [defaultDir];
  for (const dir of candidates) {
    const projects = join(dir, 'projects');
    const key = JSON.stringify([projects, sessionId]);
    const known = paths.get(key);
    if (known) return { path: known, configDir: dir === defaultDir ? null : dir };
    const found = await findInProjects(projects, sessionId);
    if (found) {
      paths.set(key, found);
      return { path: found, configDir: dir === defaultDir ? null : dir };
    }
  }
  throw new Error(`No Claude Code transcript for session ${sessionId} under ${candidates.map(d => join(d, 'projects')).join(', ')}.`);
}

async function readSlots(configDir: string | null) {
  const configPath = configDir ? join(configDir, '.claude.json') : join(homedir(), '.claude.json');
  try {
    return extractSlotExperiments(await readFile(configPath, 'utf8'));
  } catch {
    return [];
  }
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    transcript: async input => {
      const located = await locate(input.configDir, input.sessionId);
      const file = await open(located.path, 'r');
      try {
        const { size } = await file.stat();
        if (size <= input.offset) return { offset: input.offset, items: [], slots: [] };
        const chunk = Buffer.alloc(size - input.offset);
        const { bytesRead } = await file.read(chunk, 0, chunk.length, input.offset);
        const { consumed, items } = parseTranscript(chunk.subarray(0, bytesRead));
        const hasExperiment = items.some(item => item.kind === 'latch' && item.atis.length > 0);
        const slots = hasExperiment ? await readSlots(located.configDir) : [];
        return { offset: input.offset + consumed, items, slots };
      } finally {
        await file.close();
      }
    },
  },
});
