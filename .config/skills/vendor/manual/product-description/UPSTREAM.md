# Upstream

- Author: Steve Ruiz
- Source: <https://gist.github.com/steveruizok/83ae5c53f2784ebf8f5fe0a3fb94480f>
- Pinned revision: `f9435a3`
- Licence: none stated

Builds a repo of prose documents describing what a product does, drafted from
code and tests, then verified and triaged into a bug list. Manual for two
reasons: the `skills` CLI cannot track gist URLs, and the gist is flat whereas
this skill maps seven templates plus `check-links.py` under `references/`.

Upstream's `README.md` and `install.sh` are intentionally omitted: the installer
curls the gist directly into `~/.claude/skills/` (unreviewed autoload).

## Refresh

```bash
python3 scripts/update.py            # preview diff and flag any unmapped upstream files
python3 scripts/update.py --apply    # write reviewed changes
```

Update the pinned revision above after applying a refresh.
