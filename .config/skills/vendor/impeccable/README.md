# Impeccable

Catalogue-only singleton set from
[pbakaus/impeccable](https://github.com/pbakaus/impeccable). One skill with
command references and helper roles kept in its own set and lockfile at the
user's request.

Its native engine is not provisioned. Local launchers use existing engines,
refuse automatic installation and updates, and disable upstream update checks
and choice telemetry.

## Refresh

Follow the [reviewed update procedure](../../personal/update-vendored-skills/SKILL.md).
When changing the pinned tag, refresh `LICENSE` and `NOTICE.md` at this set root
from that same tag first, then restore them into the skill payload so they
travel with `skl install impeccable/`:

```bash
cd ~/.config/skills/vendor/impeccable
cp LICENSE NOTICE.md .agents/skills/impeccable/
skill-patch apply
bats ~/.config/zsh/tests/impeccable.bats
```
