# Upstream

- Source: <https://github.com/alchemy-run/alchemy>
- Subtree: `packages/domain/skills/alchemy-domain` (linked from `.agents/skills/alchemy-domain`)
- Pinned commit: `e24e5976e3c71579eeb3c64d6ca77e08bb1ebe8d` (2026-12-10)
- Licence: Apache-2.0. Preserve [LICENSE](LICENSE).

Vendored manually via sparse checkout rather than `skills add` because
`alchemy-run/alchemy` is a large monorepo whose `.agents/skills/alchemy-domain`
entry is a symlink to `packages/domain/skills/alchemy-domain`.

## Refresh

```bash
tmp=$(mktemp -d)
git clone --depth 1 --filter=blob:none --sparse https://github.com/alchemy-run/alchemy.git "$tmp"
git -C "$tmp" sparse-checkout set --no-cone packages/domain/skills/alchemy-domain LICENSE
git -C "$tmp" rev-parse HEAD
# Review diff against ~/.config/skills/vendor/manual/alchemy-domain/ before copying.
```
