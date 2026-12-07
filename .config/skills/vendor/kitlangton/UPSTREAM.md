# Upstream

- Source: <https://skills.kitlangton.com/> (index at <https://skills.kitlangton.com/.well-known/skills.json>)
- Licence: none stated

Seven single-file skills (`api-design`, `catch-up`, `decisions`,
`first-principles`, `pr-brief`, `simplify`, `swarm`). Stored as a manual set
with no `skills-lock.json` because the site publishes `/.well-known/skills.json`
rather than the Agent Skills Discovery endpoint
(`/.well-known/agent-skills/index.json` or `/.well-known/skills/index.json`),
and `kitlangton/skills` on GitHub does not contain these files.

## Pinned digests

| Skill | SHA-256 |
| --- | --- |
| `api-design` | `f49476638fb28083d0293f3629ad5fab0f9dfeb6c437a9dcca705f17914d95f2` |
| `catch-up` | `00c31990e6a7cb0c394dee8318a58fee6b51291517415cde4275cb21c8c79dc9` |
| `decisions` | `9779ad8a145275c96c6e826969bddae3c02979d7e4b17160571884174d6cdce4` |
| `first-principles` | `70e93d1b0ed75ee3d1b00701b311cb272b551ce2b069582540f5407ad55d1d2e` |
| `pr-brief` | `866eb70743a1b072ee07a809f07c847aaf4c25ede77f7f5d98ab59fd3739fdc8` |
| `simplify` | `61c4d63e56a2b0c8436596e5e19e8d3df29209325e77cde5166c9e038ac7e6da` |
| `swarm` | `3ea508e555674a988757d1b740bb6169f5a541770c1cf861200fe1661cefbd8b` |

## Refresh

Fetch `https://skills.kitlangton.com/.well-known/skills.json`, compare each
entry's `sha256` against the table above, download changed `SKILL.md` files
into a temporary directory, verify their SHA-256 digests, review every diff,
copy into `.agents/skills/<slug>/SKILL.md`, and update the digest table.

If upstream adopts `/.well-known/agent-skills/index.json`, convert this folder
to a CLI-managed set with `skills add https://skills.kitlangton.com`.
