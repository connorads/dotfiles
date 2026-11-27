# Upstream

- Source: <https://gist.github.com/fofr/505e225f9bf5e839d30c12ba6bfa0be2>
- Licence: none stated

GOV.UK / GDS house-style prose skill (plain English, sentence case, no bold).
Single `SKILL.md`, no scripts. Manual because the `skills` CLI rewrites gist
URLs to `github.com/<user>/<id>.git`, which returns 404.

## Refresh

Clone the gist into a temporary directory, diff `SKILL.md` against this copy,
review any changes and copy over.
