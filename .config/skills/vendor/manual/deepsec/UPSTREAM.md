# Upstream

- Source: <https://github.com/vercel-labs/deepsec> (`SKILL.md` at repo root)
- Pinned revision: `d8b133d`
- Paired CLI: `npm:deepsec` in mise
- Licence: Apache-2.0. Preserve [LICENSE](LICENSE).

The `/deepsec` scan runbook. Manual because `SKILL.md` sits at the repository
root beside 750 other files (5.9 MB, including `pnpm-lock.yaml`, which
`lockfile-audit` would sweep on every `up`). The file is self-contained prose
citing only runtime paths inside a target project's `.deepsec/`.

## Refresh

Fetch `SKILL.md` and `LICENSE` from upstream at the target revision, diff
against this directory, review changes and update the pinned revision above.
Keep aligned with `npm:deepsec` in mise.
