// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { assert, beforeAll, expect, test, vi } from 'vitest';
import { entries } from './catalogue.ts';

const modifiers = { mod: false, meta: false, control: false, alt: false, shift: false };

declare const jsdom: { window: Window };
beforeAll(() => {
  // Use jsdom storage even when Node defines its own localStorage.
  vi.stubGlobal('localStorage', jsdom.window.localStorage);
});

async function registeredCommands(pluginId: string): Promise<unknown[]> {
  const directory = resolve(import.meta.dirname, '..', pluginId);
  const manifest: unknown = JSON.parse(readFileSync(resolve(directory, 'package.json'), 'utf8'));
  assert(manifest && typeof manifest === 'object' && 'bb' in manifest);
  expect(manifest).toHaveProperty('name', `bb-plugin-${pluginId}`);
  const { bb } = manifest;
  assert(bb && typeof bb === 'object' && 'app' in bb && typeof bb.app === 'string');
  const source = resolve(directory, bb.app);

  // Plugins pin different SDK versions. Use the harness that supports their slots.
  const harness = createRequire(source).resolve('@get-bb/plugin-sdk/testing/app');
  const { loadPluginApp }: typeof import('@get-bb/plugin-sdk/testing/app') = await import(harness);
  const app = await loadPluginApp(() => import(source));

  // The SDK collector combines app and composer commands in this runtime-only field.
  assert('commandPaletteActions' in app && Array.isArray(app.commandPaletteActions));
  return app.commandPaletteActions;
}

test.for(entries.filter(entry => entry.id.startsWith('plugin:') || entry.plugin))(
  '$id matches the registered command and default shortcut',
  async ({ id, plugin, title, defaultShortcut }) => {
    const match = /^plugin:([\w-]+)\/([\w-]+)$/u.exec(id);
    assert(match, `Invalid plugin command ID: ${id}`);
    const [, pluginId, commandId] = match;
    expect(plugin).toBe(pluginId);

    const commands = await registeredCommands(pluginId);
    const command = commands.find(row => row && typeof row === 'object' && 'id' in row && row.id === commandId);
    expect(command, `Unregistered command: ${id}`).toBeDefined();
    expect(command).toHaveProperty('title', title);
    expect(command).toHaveProperty('defaultShortcut', defaultShortcut ? { ...modifiers, ...defaultShortcut } : null);
  },
);

test('the guide button asks BB for the thread header, not the thread menus', async () => {
  // This plugin's pinned harness drops `placement`. Git Glance pins one that keeps it.
  const harness = createRequire(resolve(import.meta.dirname, '../git-glance/app.tsx')).resolve('@get-bb/plugin-sdk/testing/app');
  const { loadPluginApp }: typeof import('@get-bb/plugin-sdk/testing/app') = await import(harness);
  const app = await loadPluginApp(() => import('./app.tsx'));
  expect(app.threadActions).toEqual([expect.objectContaining({ id: 'guide', placement: 'header' })]);
});
