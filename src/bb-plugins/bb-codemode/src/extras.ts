import type { Extras } from '../contracts.ts';
import type { View } from './embedded/src/apps.ts';
import { record } from './embedded/src/repair.ts';
import { maxBytes, patches } from './patches.ts';
import { ScratchStore } from './scratch.ts';

type Evidence = Omit<Extras, 'apps' | 'files'> & View & {
  files: (Extras['files'][number] & { patch: string })[];
};

/** Live evidence stays outside the journal and the model's return budget. */
export class RunExtras {
  readonly #scratch: ScratchStore;

  readonly #runs = new Map<string, Evidence>();
  readonly #active = new Set<string>();
  readonly #catalogues = new Map<string, Set<string>>();
  #revision = 0;

  constructor(now = Date.now) {
    this.#scratch = new ScratchStore(now);
  }

  expire() {
    this.#scratch.expire();
  }

  clear(thread: string) {
    this.#scratch.clear(thread);
  }

  start(id: string) {
    this.#active.add(id);
  }

  finish(id: string) {
    this.#scratch.release(id);
    this.#active.delete(id);
    const row = this.#runs.get(id);
    if (row) {
      this.#runs.delete(id);
      this.#runs.set(id, row);
    }
    this.#trim();
  }

  #trim() {
    for (const id of this.#runs.keys()) {
      if (this.#runs.size <= 64) break;
      if (!this.#active.has(id)) this.#runs.delete(id);
    }
  }

  #row(id: string): Evidence {
    const row = this.#runs.get(id) ?? { apps: [], files: [], delta: [] };
    this.#runs.set(id, row);
    this.#trim();
    return row;
  }

  view(id: string): Extras | undefined {
    this.expire();
    const row = this.#runs.get(id);
    if (!row) return;
    return {
      ...row,
      files: row.files.map(({ patch: _patch, ...file }) => file),
      apps: row.apps.map(({ id }) => ({ id })),
    };
  }

  apps(id: string) {
    return this.#runs.get(id)?.apps ?? [];
  }

  patch(id: string, branch: string, path: string) {
    return this.#runs.get(id)?.files.find(f => f.branch === branch && f.path === path)?.patch ?? null;
  }

  open(id: string, thread: string, mode: 'warm' | 'clear') {
    const lease = this.#scratch.acquire(id, thread, mode);
    this.#row(id).scratch = lease.meta;
    return lease;
  }

  evict(id: string, thread: string) {
    return this.#scratch.evictCurrent(this.#runs.get(id)?.scratch, thread);
  }

  capture(id: string, view: View) {
    const row = this.#row(id);
    if (view.repair) row.repair = view.repair;
    row.apps = [...row.apps, ...view.apps].slice(0, 8);
  }

  diff(id: string, branch: string, text: string, onlyPath?: string) {
    const row = this.#row(id);
    const matches = (file: Extras['files'][number]) =>
      file.branch === branch && (!onlyPath || file.path === onlyPath);
    const keep = row.files.filter(f => !matches(f));
    const remaining = maxBytes - keep.reduce((n, f) => n + Buffer.byteLength(f.patch), 0);
    const previous = row.files.filter(matches);
    const next = patches(branch, text, remaining).slice(0, 100 - keep.length).map(file => {
      const old = previous.find(f => f.path === file.path);
      return old?.patch === file.patch && old.partial === file.partial ? old : { ...file, revision: ++this.#revision };
    });
    if (previous.length === next.length && previous.every((f, i) => f === next[i])) return false;
    row.files = [...keep, ...next];
    return true;
  }

  catalogue(id: string, thread: string, payload: unknown) {
    if (!record(payload) || !Array.isArray(payload.namespaces)) return;
    const names = new Set<string>();
    for (const item of payload.namespaces.slice(0, 128)) {
      const path = record(item) ? item.path : item;
      if (typeof path !== 'string') continue;
      const name = /^tools\["([\w-]{1,64})"\]$/.exec(path)?.[1] ?? path.replace(/^tools\./, '');
      if (/^[\w-]{1,64}$/.test(name)) names.add(name);
    }
    const previous = this.#catalogues.get(thread);
    this.#catalogues.set(thread, names);
    if (this.#catalogues.size > 128) this.#catalogues.delete(this.#catalogues.keys().next().value ?? '');
    if (!previous) return;
    const delta = [
      ...[...names]
        .filter((n) => !previous.has(n))
        .sort()
        .map((n) => '+ ' + n + ' (more: search)'),
      ...[...previous]
        .filter((n) => !names.has(n))
        .sort()
        .map((n) => '- ' + n),
    ];
    if (delta.length) this.#row(id).delta = delta.slice(0, 32);
  }
}
