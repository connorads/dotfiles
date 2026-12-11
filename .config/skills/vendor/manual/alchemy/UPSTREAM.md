# Upstream

- Source: <https://github.com/alchemy-run/alchemy>
- Pin and subtree: recorded in [references/upstream.json](references/upstream.json)
- Licence: Apache-2.0. Preserve [LICENSE](LICENSE) and [NOTICE](NOTICE).

Locally authored skill wrapped around a flattened snapshot of upstream's
documentation (`scripts/search.py` searches the snapshot). Manual because
upstream ships only the narrower `alchemy-domain` Agent Skill
(`../alchemy-domain/`) rather than a full Alchemy infrastructure docs skill.

## Refresh

```bash
python3 scripts/update.py            # preview diff against upstream
python3 scripts/update.py --apply    # apply reviewed snapshot and update upstream.json
```

Run the suite in `tests/` after applying a refresh.
