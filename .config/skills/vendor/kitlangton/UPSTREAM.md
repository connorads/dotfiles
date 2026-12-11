# Upstream

- Source: <https://skills.kitlangton.com/> (index at <https://skills.kitlangton.com/.well-known/skills.json>)
- Licence: none stated

Eight skills (`api-design`, `catch-up`, `decisions`, `effect`, `first-principles`,
`pr-brief`, `simplify`, `swarm`; `effect` bundles nine companion markdown
references alongside `SKILL.md`). Stored as a manual set with no
`skills-lock.json` because the site publishes `/.well-known/skills.json` rather
than the Agent Skills Discovery endpoint
(`/.well-known/agent-skills/index.json` or `/.well-known/skills/index.json`),
and `kitlangton/skills` on GitHub does not contain these files.

## Pinned digests

| Skill | SHA-256 |
| --- | --- |
| `api-design` | `f49476638fb28083d0293f3629ad5fab0f9dfeb6c437a9dcca705f17914d95f2` |
| `catch-up` | `00c31990e6a7cb0c394dee8318a58fee6b51291517415cde4275cb21c8c79dc9` |
| `decisions` | `9779ad8a145275c96c6e826969bddae3c02979d7e4b17160571884174d6cdce4` |
| `effect` (`SKILL.md`, verified against `effect@4.1.6`) | `555dc33c927ebb461cc59014ab7e520c1df955e779db4a84a10cc810f0ee200b` |
| `first-principles` | `70e93d1b0ed75ee3d1b00701b311cb272b551ce2b069582540f5407ad55d1d2e` |
| `pr-brief` | `866eb70743a1b072ee07a809f07c847aaf4c25ede77f7f5d98ab59fd3739fdc8` |
| `simplify` | `61c4d63e56a2b0c8436596e5e19e8d3df29209325e77cde5166c9e038ac7e6da` |
| `swarm` | `3ea508e555674a988757d1b740bb6169f5a541770c1cf861200fe1661cefbd8b` |

### `effect` companion files

| File | SHA-256 |
| --- | --- |
| `CACHING.md` | `abd4d7d2dbfb641a055cb59af07105974305b2a6ad47b48202349da528caa5a5` |
| `CONFIG.md` | `da0ef989d7fa1df5e788f3944c9a2e3348d9c61ee239b3707cee6e953163386e` |
| `HTTP_CLIENTS.md` | `7ddb7a487176f829d234ff34ab0b352ed67a647a8d1e92350b2ffe7511ee8b40` |
| `LINT.md` | `d5aec86745cfb45893df4413490af0332fc7bbfbd7800b7edd5d5ec730bbc8b6` |
| `SCHEDULING.md` | `2131f47b73183e20dc4f265a14aae4e145c6c4e9fd5aca3646946563dd8f79be` |
| `SCHEMA.md` | `1e27abb9a0c2c124963669c8888500da465f766d95db45ed3e2cd286193f4209` |
| `SERVICES_LAYERS.md` | `051a26322bf20f16e8b56dcad15aed35c9d98ac92c83ae130fbef792dfd74e1f` |
| `STREAMS.md` | `67a525f5bc95bc409f260246d4e66297c9069c041e4fc9b58e6b56e8c6939525` |
| `TESTING.md` | `0682ee60743d8f69f915bdab947e4b543050d770d006904722cb3a5fcb8194df` |

## Refresh

Fetch `https://skills.kitlangton.com/.well-known/skills.json`, compare each
entry's `sha256` (and companion `files[].sha256`) against the tables above,
download changed files into a temporary directory, verify their SHA-256 digests,
review every diff, copy into `.agents/skills/<slug>/`, and update the digest
tables.

If upstream adopts `/.well-known/agent-skills/index.json`, convert this folder
to a CLI-managed set with `skills add https://skills.kitlangton.com`.
