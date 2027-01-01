import type { Extras } from '../contracts.ts';

export const maxBytes = 200_000;
type Patch = Omit<Extras['files'][number], 'revision'> & { patch: string };

export function patches(branch: string, text: string, budget = maxBytes) {
  const files = new Map<string, Patch>();
  for (const part of text.split(/(?=^diff --git )/m)) {
    if (!part || budget <= 0 || files.size >= 100) break;
    const path = /^\+\+\+ b\/([^\t\n]+)\t?$/m.exec(part)?.[1] ?? /^diff --git .+ b\/(.+)$/m.exec(part)?.[1];
    if (!path) continue;
    const bytes = Buffer.from(part);
    const partial = bytes.length > budget;
    const patch = partial ? new TextDecoder().decode(bytes.subarray(0, budget), { stream: true }) : part;
    budget -= bytes.length;
    const start = patch.indexOf('\n@@ ');
    const hunk = start < 0 ? '' : patch.slice(start);
    const previous = files.get(path);
    files.set(path, {
      branch,
      path,
      patch: (previous?.patch ?? '') + patch,
      partial,
      added: (previous?.added ?? 0) + (hunk.match(/^\+/gm)?.length ?? 0),
      removed: (previous?.removed ?? 0) + (hunk.match(/^-/gm)?.length ?? 0),
    });
  }
  return [...files.values()];
}
