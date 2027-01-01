# BB plugins for agents

Read [README.md](README.md) before changing a plugin.

The commit hook typechecks and tests only the plugins whose files you commit.
It does not check plugins that use them. After a shared change, run the wider
checks yourself before you commit:

- **`chip/`.** Run `pnpm build:chip`. It typechecks and tests every plugin that
  depends on chip, then rebuilds them.
- **A plugin that others import.** Find them with `git grep -l '\.\./<name>/'` and
  run `pnpm typecheck` and `pnpm test` in each.
- **The SDK, the catalog or a dependency in several plugins.** Run
  `pnpm -r typecheck` and `pnpm -r --workspace-concurrency=2 test`.
- **A removed plugin.** Run `pnpm test` in `shortcut-guide/`, which loads other
  plugins by name.

Declare any import from another plugin's directory in `package.json` when that
plugin is a shared package, so that `build:chip` and pnpm filters can see it.
