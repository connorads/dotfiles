import { readdir, readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';

// BB's server bundler rejects imports that leave the plugin directory, so server code needs these copies.
const embedded = new URL('./embedded/', import.meta.url);
const executor = new URL('../../executor/', import.meta.url);

it('keeps only the server-side Executor copies, identical to their originals', async () => {
  const entries = await readdir(embedded, { recursive: true, withFileTypes: true });
  expect(entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort()).toEqual(['apps.ts', 'repair.ts']);
  for (const name of ['src/apps.ts', 'src/repair.ts']) {
    expect(await readFile(new URL(name, embedded), 'utf8'), name).toBe(await readFile(new URL(name, executor), 'utf8'));
  }
});
