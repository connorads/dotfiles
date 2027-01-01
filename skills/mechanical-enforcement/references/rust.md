# Mechanical Enforcement - Rust

Per-stack rules for Rust: clippy correctness, complexity thresholds, pedantic
allows, workspace lint wiring, supply chain, unused deps, and crate boundaries.
Routed from the picks table and rules-catalogue index in `SKILL.md`.

- [Picks](#picks)
- [Type safety & correctness](#type-safety--correctness)
- [Complexity thresholds (clippy.toml)](#complexity-thresholds-clippytoml)
- [Common pedantic allows](#common-pedantic-allows)
- [Workspace lint wiring](#workspace-lint-wiring)
- [Supply chain (cargo-deny)](#supply-chain-cargo-deny)
- [Unused dependencies (cargo-machete)](#unused-dependencies-cargo-machete)
- [Boundaries](#boundaries)

## Picks

| Slot | Pick | Why |
|---|---|---|
| Formatter | rustfmt | The one formatter in the ecosystem, so there is no style to negotiate. |
| Primary linter | clippy `-D warnings` | The baseline is [Type safety & correctness](#type-safety--correctness); enable `clippy::pedantic` selectively, because full pedantic is too noisy - the standing allow set is [Common pedantic allows](#common-pedantic-allows), the numbers [Complexity thresholds (clippy.toml)](#complexity-thresholds-clippytoml). |
| Also | cargo-deny, cargo-machete | Licence, advisory and ban policy is [Supply chain (cargo-deny)](#supply-chain-cargo-deny); crates declared in `Cargo.toml` and never used are [Unused dependencies (cargo-machete)](#unused-dependencies-cargo-machete). |
| Type-check | `cargo check` | Catches `cfg`-gated code that a clippy run over the default feature set never compiles. |

The typical hook-tier mapping:

```text
tier 1 (format/fix)     → trailing-whitespace, newlines, typos, cargo-fmt
tier 2 (lint/gate)      → cargo-clippy -D warnings, gitleaks, cargo-deny
tier 3 (typecheck)      → cargo check (usually redundant with clippy but catches cfg issues)
tier 4 (deps/test)      → cargo machete (unused deps), cargo test (scoped to changed crates via glob), cargo modules dependencies --acyclic where layering matters
```

## Type safety & correctness

| Rule | Encode with | Prevents | Notes |
|---|---|---|---|
| Deny all default warnings | `clippy -D warnings` | Warnings accumulating silently | Non-negotiable baseline. |
| Pedantic lints (selective) | `[workspace.lints.clippy] pedantic = { level = "warn", priority = -1 }` | Broader code quality issues | Start at `warn`, promote to `deny` once clean. Allow noisy lints per-project - see common allows table below. |
| Unused results | clippy `let_underscore_must_use`, `unused_results` | Silently discarding important return values | Complements `#[must_use]` annotations. |
| Unsafe visibility | `[workspace.lints.rust] unsafe_code = "warn"` | Unsafe blocks spreading unnoticed | `warn` not `deny` - FFI crates need escape hatch with per-crate override. |

## Complexity thresholds (clippy.toml)

All settings go in `clippy.toml` at the workspace root. See
`references/clippy-thresholds.toml` for a drop-in file, and
`references/complexity.md` for the cross-stack numbers and the evidence behind
them.

**A key in `clippy.toml` sets a threshold; it does not enable a lint.** Most of
the settings below belong to `pedantic` or `restriction` lints, which are
allow-by-default - so the key produces nothing, silently and with no warning
that it did nothing, until the lint is enabled in `Cargo.toml`
(`references/rust-workspace-lints.toml`). This is the same fail-open shape as
selecting a preview rule in Ruff, and it is easier to miss because clippy says
nothing at all.

| Setting | Default (tier / level) | Recommended | Prevents |
|---|---|---|---|
| `too-many-arguments-threshold` | 7 (complexity, in `clippy::all`, warn) | 7 | God-functions with too many inputs. Already live under `-D warnings`. |
| `type-complexity-threshold` | 250 (complexity, in `clippy::all`, warn) | 250 | Deeply nested generics. The lint is `type_complexity`. |
| `enum-variant-size-threshold` | 200 bytes (perf, in `clippy::all`, warn) | 200 | An enum sized by its fattest variant. Its suggested fix is boxing, which adds an allocation - measure on a hot path before taking it. |
| `large-error-threshold` | 128 bytes (perf, in `clippy::all`, warn) | 128 | `Result<T, E>` where the error path bloats every return. |
| `excessive-nesting-threshold` | **0 = disabled** (complexity, in `clippy::all`, warn) | 5 | Arrow code. The one clippy lint that weighs nesting, and it ships inert: the lint returns early at threshold 0, so setting this key is what switches it on - no `Cargo.toml` change needed. Counts **blocks**, so a fn body is level 1 and 5 here is the cross-stack depth 4. |
| `too-many-lines-threshold` | 100 (pedantic, allow) | 100 | Functions too long to review in one screen. Needs `too_many_lines = "warn"`. Per-fn `#[expect(clippy::too_many_lines)]` for faithful translations (e.g. ASM ports). |
| `cognitive-complexity-threshold` | 25 (restriction, allow) | 25 | A second branch cap. Needs `cognitive_complexity = "warn"`. **Not Campbell cognitive complexity** - see below. |
| `pass-by-value-size-limit` | 256 bytes (pedantic, allow) | 256 | Silent memcpy of fat structs across call boundaries. The lint is `large_types_passed_by_value`, and **the key is not named after it**; using the lint name as a key is a hard error, not a no-op. |
| `trivial-copy-size-limit` | unset, defaults to target pointer width (pedantic, allow) | leave unset | `&u8` / `&bool` parameters. Hard-coding a byte count breaks cross-compilation parity. |
| `max-fn-params-bools` | 3 (pedantic, allow) | 3 | Boolean-parameter blindness at the call site. |
| `max-struct-bools` | 3 (pedantic, allow) | 3 | Structs that should use enums instead. Standing false positive on state/config structs - it is in the common-allows table below. |
| `struct-field-name-threshold` | 3 (pedantic, allow) | 3 | `User { user_id, user_name, user_email }` - stuttering fields that want their own type. |
| `disallowed-names` | `["foo","baz","quux"]` (style, in `clippy::all`, warn) | `["foo","bar","baz","quux"]` | Placeholder names leaking into prod. Setting the key **replaces** the list; `bar` is absent upstream because it is a real word (progress bar, menu bar), so adding it is a deliberate widening - drop it again in UI or plotting crates. |

**`clippy::cognitive_complexity` does not measure cognitive complexity.** It
moved nursery → **restriction** in Rust 1.91, so it sits outside both
`clippy::all` and `clippy::pedantic` and `-D warnings` will never reach it.
Clippy's own docs disclaim it, keeping it in `restriction` so as not to mislead
users into treating it as a measurement tool: the implementation counts `if`s,
multi-arm matches and guards with a return adjustment, and has **no nesting
weighting** - the defining feature of the Campbell metric is simply absent.
Treat it as a second cyclomatic cap, or skip it and lean on `excessive_nesting`
plus `too_many_lines`, which clippy's docs name as the honest replacements.

**Prefer `#[expect(...)]` over `#[allow(...)]`** for per-item suppressions of
these lints (stable since Rust 1.81). `expect` fires
`unfulfilled_lint_expectations` once the suppression stops being needed, which
is the difference between a ratchet and permanent debt. Enforce it with
`allow_attributes = "warn"` (restriction tier, so nothing enables it for you),
which flags every `#[allow]`; `allow_attributes_without_reason` is a separate
lint for the `reason = ".."` half.

Migrating an existing codebase to `expect`:

1. Rewrite every `#[allow(..)]` / `#![allow(..)]` to `expect`.
2. Build each target set with `--message-format=json` and collect the
   `unfulfilled_lint_expectations` hits; those suppressions are stale.
3. Delete the stale ones.
4. For an item only tests use (`dead_code` fires in the lib build, not the test
   build), write `#[cfg_attr(not(test), expect(dead_code))]`.

Two gotchas in step 2. Cargo's JSON `target.test` is the target's test flag, not
"this message came from a test build", so it cannot split the hits. Derive
test-build hits as the count in an `--all-targets` run minus the count in a
`--lib --bins` run. And `cfg_attr(not(test), ..)` on an item that is itself
`#[cfg(test)]` is inert: the item never exists when `not(test)` holds, so put a
plain `expect` there.

Rust has no duplication lint, and the crates that claim the job are advisory at
best - see `references/complexity.md` (Duplication).

## Common pedantic allows

When enabling `clippy::pedantic`, these lints are typically too noisy. Allow them at workspace level and document why so projects don't re-derive the set. See `references/rust-workspace-lints.toml` for a drop-in config.

| Lint | When to allow | Why |
|---|---|---|
| `cast_possible_truncation` | Numeric/embedded/emulator code | Intentional width casts are the norm |
| `cast_lossless` | Same | Would flag every `u8 as u16` |
| `cast_precision_loss` | Float/audio/timing code | `f64 as f32` is intentional |
| `cast_sign_loss` | Bitwise/register code | `i32 as u32` is intentional |
| `module_name_repetitions` | Always | Idiomatic Rust (`error::Error`) |
| `must_use_candidate` | Always | Too many suggestions, low signal |
| `missing_errors_doc` | Non-library crates | Only useful for published APIs |
| `missing_panics_doc` | Non-library crates | Same |
| `similar_names` | Domain code with similar identifiers | Register names, coordinate pairs |
| `unreadable_literal` | Code with hex addresses/constants | `0x3CD70` shouldn't need `0x0003_CD70` |
| `wildcard_imports` | Test modules, enum re-exports | Common Rust pattern |
| `struct_excessive_bools` | State/config structs | Game state, feature flags |

## Workspace lint wiring

Requires Rust 1.74+. Define lints once in root `Cargo.toml`, inherit in each crate. Cargo forbids combining `[lints] workspace = true` with `[lints.clippy]` in the same manifest: for an FFI/sys crate, keep inheritance and add `#![expect(clippy::missing_safety_doc, reason = "...")]` in the crate root, or drop `workspace = true` and declare that crate's lints explicitly. See `references/rust-workspace-lints.toml` for a complete template.

```toml
# Root Cargo.toml
[workspace.lints.clippy]
pedantic = { level = "warn", priority = -1 }
# ... project-specific allows ...

[workspace.lints.rust]
unsafe_code = "warn"
```

```toml
# Standard member crate Cargo.toml (cannot be combined with [lints.clippy])
[lints]
workspace = true
```

```toml
# Standalone FFI crate Cargo.toml (replaces workspace = true; restate needed lints)
[lints.clippy]
pedantic = { level = "warn", priority = -1 }
missing_safety_doc = "allow"
```

## Supply chain (cargo-deny)

[cargo-deny](https://github.com/EmbarkStudios/cargo-deny) enforces dependency policy. See `references/cargo-deny.toml` for a template `deny.toml`. Licence/advisory/ban gates stay here; broader dependency posture (age gates, lockfile pinning, osv-scanner, exceptions) is the supply-chain-hardening skill's domain.

| Concern | Config section | What it catches | Notes |
|---|---|---|---|
| Known vulnerabilities | `[advisories]` | CVEs in transitive deps via RustSec DB | All vulnerability advisories error by default in cargo-deny 0.20+; add `ignore` entries with a `reason` for exceptions. |
| Licence compliance | `[licenses]` with allowlist | Unapproved or missing SPDX licences | Use `[[licenses.clarify]]` for deps with missing metadata. |
| Banned crates | `[bans]` | Specific crates (e.g. `openssl` → use `rustls`) or duplicate versions | `multiple-versions = "warn"` catches dep tree bloat. |
| Registry restriction | `[sources]` | Deps from unknown registries or git repos | `unknown-registry = "deny"`, `unknown-git = "warn"`. |

## Unused dependencies (cargo-machete)

clippy and cargo-deny don't flag dependencies declared in `Cargo.toml` but never
used. [cargo-machete](https://github.com/bnjbvr/cargo-machete) does - a fast,
text-level scan that gates on a non-zero exit (`cargo machete`) and removes them
with `--fix`. Fewer deps means a smaller build and attack surface.

| Rule | Encode with | Prevents | Notes |
|---|---|---|---|
| No unused deps | `cargo machete` (tier-4 hygiene) | Dead dependencies bloating the build and attack surface | False positives for deps used only via proc-macros / build scripts - suppress narrowly with `[package.metadata.cargo-machete] ignored`. |
| Exhaustive variant | `cargo udeps` on demand | Missed unused deps from machete's text-level scan | More precise but needs nightly + a full compile; too slow for a default hook, so keep it on-demand. |

## Boundaries

There is no import-linter equivalent - the pattern is structural. Make layers
separate workspace crates so the compiler enforces the DAG (the domain crate
simply has no path to infra). Back it with cargo-deny `[bans]` `wrappers`
("only app/api may depend on infra" - see `references/cargo-deny.toml`),
`cargo modules dependencies --acyclic` in CI where layering matters, and clippy
`disallowed-types` / `disallowed-methods` for coarse in-crate bans (see
`references/clippy-thresholds.toml`). cargo-pup (declarative architecture
lints; nightly-only) is a watch.

`wrappers` applies to workspace path crates, not only registry ones (verified
on cargo-deny 0.20.2: a planted engine → emulator edge fails
`cargo deny check bans`). One `deny` entry per internal crate turns the layer
diagram into a gate.

**Purity bans belong in a crate-level `clippy.toml`.** A `clippy.toml` next to
the pure crate's `Cargo.toml` bans `std::fs`, `std::env`, `std::process`,
`std::net`, `std::thread`, `std::time::{Instant, SystemTime}`,
`HashMap`/`HashSet` (iteration order) and `println!`/`eprintln!` there
(`disallowed-methods`, `-types`, `-macros`), while the shell crates keep them.
Clippy has no allow-in-tests key for these lints, so test modules that touch
fixtures carry an `#[expect(..)]`.

**A crate `clippy.toml` replaces the root file; clippy does not merge them.**
Every root key missing from the crate file silently reverts to its default in
that crate. Repeat every root key in the crate file, and add a sync check that
fails when a root key is absent or differs. To test this, pick a value the
default does not already cover: `foo`, `baz` and `quux` are clippy's default
`disallowed-names`, so they fire either way and prove nothing; `bar` is not.

**Feature-gated test harnesses leak through feature unification.** A
`harness` feature on the engine, enabled by the CLI crate, is on for every
member in a workspace build, so a workspace clippy run never compiles the
production crates without it. Add a second run,
`cargo clippy -p <prod crates> --lib`, to check the no-feature build. Guard
against a production crate enabling the feature with
`cargo tree -e features -e normal -i <engine> -p <prod crate>`, failing on a
`feature "harness"` line. Make that check fail closed: when the inverted crate
is an optional dependency the build does not resolve, `cargo tree` prints only
"nothing to print" and exits 0, which reads as clean. Require the crate's own
line in the output, and pass the features (and `--target`) that resolve it.

The cross-stack boundary philosophy lives in
`references/architecture-boundaries.md`.
