# Upstream

- Source: <https://github.com/LuminaBench/lumina-sfx>
- Pinned tag: `v1.5.0` (`dbf1a1487fbbaa26e7335f5d3e2943219a0612c3`)
- Paired Nix package: [lumina-sfx.nix](../../../nix/packages/lumina-sfx.nix) (exposed at `~/.local/share/lumina-sfx`)
- Licence: split - MIT for code and documentation (`SKILL.md`, `references/`), Lumina Open Game Audio License 1.0 for the sound bank (`recipes/`, `sources/`, `catalog.json`). Preserve [LICENSE](LICENSE).

Manual because `SKILL.md` sits at the repository root alongside 129 MB / 3,577
files (primarily base64 PCM recordings in `recipes/_recordings/`). Only the MIT
instruction surface (`SKILL.md`, `references/`, `LICENSE`) is tracked here; Nix
owns the SRI-hashed runtime and sound bank outside Git.

## Refresh

1. Fetch the target tag into a temporary directory and compute its SRI hash:

   ```bash
   nix store prefetch-file --unpack --json \
     "https://github.com/LuminaBench/lumina-sfx/archive/refs/tags/<tag>.tar.gz"
   ```

2. Review upstream diffs across `SKILL.md`, `references/`, `scripts/` and `engine/`.
3. Update `version` and `hash` in `~/.config/nix/packages/lumina-sfx.nix`.
4. Copy `SKILL.md`, `references/` and `LICENSE` from the reviewed tag into this directory and update the tag and commit above.
5. Run `skill-patch apply`, `bash .hk-hooks/nix-eval.sh` and `dhk check`, commit both halves together, then run `drs` or `hms`.
