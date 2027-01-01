# Enforcing Coverage: Hooks, CI, and PR Checks

## Contents

- Pre-commit Hooks (hk)
  - Coverage steps in hk.pkl
  - Key principles
  - Stash-aware testing
  - Python equivalent
  - Go equivalent
- CI Pipeline
  - GitHub Actions: TypeScript/JavaScript
  - GitHub Actions: Python
  - GitHub Actions: Go
  - GitHub Actions: Rust
- PR Coverage Checks
  - Codecov configuration
  - Manual enforcement (no third-party service)
- Ratcheting Strategy
  - The ratcheting workflow
  - Ratcheting rules
  - Automated ratcheting (advanced)
- Composition: test-coverage + hk Skills

Two enforcement points prevent coverage regression: pre-commit hooks (fast feedback) and CI (comprehensive checks).

## Pre-commit Hooks (hk)

If using the [hk skill](../../hk/SKILL.md), coverage tests are added as hk steps.

### Coverage steps in hk.pkl

```pkl
steps {
  ["format"] = new Group {
    steps {
      // Linting and formatting steps first (auto-fix, re-stage)
    }
  }
  ["validate"] = new Group {
    steps {
      ["typecheck"] {
        check = "pnpm tsc --noEmit"
      }
      ["test-unit"] {
        check = "pnpm test:unit:coverage"
      }
      ["test-int"] {
        check = "pnpm test:int:coverage"
        depends = List("test-unit")  // no point running slow tests if fast ones fail
      }
      ["test-components"] {
        check = "pnpm test:components"
        depends = List("test-unit")
      }
    }
  }
}
```

### Key principles

**Thresholds live in test configs, not hk.pkl.** hk runs the command and checks the exit code. The test runner's own threshold config determines pass/fail. This keeps the single source of truth in the test config.

**E2E tests are excluded from pre-commit.** They are too slow (minutes vs seconds). Document this clearly:

```markdown
<!-- In project README or CLAUDE.md -->
**Run manually before PR:**

- `pnpm test:e2e` — E2E tests (not in pre-commit)
- `pnpm build` — catches static generation errors
```

**Order tiers by speed.** Unit tests run first (fastest feedback). Integration and component tests depend on unit tests passing - no point running expensive tests if cheap ones fail.

**Quiet on success is wrapper-level.** Run the hook with `hk run <hook> -q` (hk ≥ 1.51.0, owned by the hk skill): passing tests produce no output, only failures are visible.

### Stash-aware testing

hk with `stash = "git"` stashes unstaged changes before running hooks:

- Coverage is measured against **staged changes only**
- Partial staging works correctly (only committed code is tested)
- Unstaged new files do not inflate or deflate coverage
- After hooks complete, unstaged changes are restored

This means coverage thresholds apply to what you're actually committing, not your entire working tree.

### Python equivalent

```pkl
// Replace 85 with each tier's measured baseline and ratchet upward (never chase an arbitrary 100%).
["test-unit"] {
  check = "pytest -m unit --cov --cov-fail-under=85"
}
["test-int"] {
  check = "pytest -m integration --cov --cov-fail-under=85"
  depends = List("test-unit")
}
```

### Go equivalent

```pkl
["test-unit"] {
  check = "scripts/check-coverage.sh 95"
}
```

Where `scripts/check-coverage.sh` runs `go test -coverprofile` and checks the threshold.

---

## CI Pipeline

CI runs all tiers including E2E. This is the comprehensive check gate before merge. In real workflows, pin third-party actions by commit SHA (for example `actions/checkout@<sha> # v4`) per `mechanical-enforcement` (`arbitre unpinned-uses`) and `supply-chain-hardening`; short tags below are readability placeholders only.

### GitHub Actions: TypeScript/JavaScript

```yaml
name: Test Coverage
on: [pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: jdx/mise-action@v4

      - name: Install dependencies
        run: pnpm install --frozen-lockfile

      - name: Type check
        run: pnpm tsc --noEmit

      - name: Unit tests with coverage
        run: pnpm test:unit:coverage

      - name: Integration tests with coverage
        run: pnpm test:int:coverage

      - name: Component tests with coverage
        run: pnpm test:components

      - name: E2E tests
        run: pnpm test:e2e

      - name: Upload unit coverage
        if: always()
        uses: codecov/codecov-action@v4
        with:
          files: coverage/unit/lcov.info
          flags: unit
          disable_search: true
          fail_ci_if_error: false

      - name: Upload integration coverage
        if: always()
        uses: codecov/codecov-action@v4
        with:
          files: coverage/int/lcov.info
          flags: integration
          disable_search: true
          fail_ci_if_error: false

      - name: Upload component coverage
        if: always()
        uses: codecov/codecov-action@v4
        with:
          files: coverage/components/lcov.info
          flags: components
          disable_search: true
          fail_ci_if_error: false
```

### GitHub Actions: Python

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: jdx/mise-action@v4

      - name: Install dependencies
        run: pip install -e ".[test]"

      - name: Unit tests
        run: pytest -m unit --cov --cov-report=xml:coverage/unit.xml --cov-fail-under=85

      - name: Integration tests
        run: pytest -m integration --cov --cov-report=xml:coverage/int.xml --cov-fail-under=85

      - name: Upload coverage
        uses: codecov/codecov-action@v4
        with:
          files: coverage/unit.xml,coverage/int.xml
```

### GitHub Actions: Go

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-go@v5
        with:
          go-version-file: go.mod

      - name: Unit tests
        run: |
          mkdir -p coverage
          go test -coverprofile=coverage/unit.out ./...

      - name: Integration tests
        run: |
          mkdir -p coverage
          go test -tags=integration -coverprofile=coverage/int.out ./...

      - name: Check coverage thresholds
        shell: bash
        run: |
          set -euo pipefail
          check_profile() {
            local profile="$1" floor="$2"
            local total
            total=$(go tool cover -func="$profile" | awk '/^total:/ {gsub(/%/, "", $3); print $3}')
            if [[ ! "$total" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
              echo "::error::Could not parse total coverage from $profile"
              exit 1
            fi
            echo "${profile}: ${total}%"
            if ! awk -v cov="$total" -v min="$floor" 'BEGIN { exit !(cov + 0 >= min + 0) }'; then
              echo "::error::${profile} coverage ${total}% below ${floor}% threshold"
              exit 1
            fi
          }
          check_profile coverage/unit.out 90
          check_profile coverage/int.out 90
```

### GitHub Actions: Rust

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: dtolnay/rust-toolchain@stable

      - name: Install tarpaulin
        run: cargo install cargo-tarpaulin

      - name: Tests with coverage
        run: cargo tarpaulin --out xml --fail-under 90

      - name: Upload coverage
        uses: codecov/codecov-action@v4
        with:
          files: cobertura.xml
```

---

## PR Coverage Checks

### Codecov configuration

```yaml
# codecov.yml
coverage:
  status:
    project:
      default:
        target: auto    # Don't let coverage drop from current level
        threshold: 1%   # Allow 1% variance for measurement noise
    patch:
      default:
        target: 90%     # New code in the PR must be 90%+ covered

flags:
  unit:
    paths:
      - src/utilities/
      - src/domain/
    carryforward: true
  integration:
    paths:
      - src/
    carryforward: true
  components:
    paths:
      - src/components/
    carryforward: true
```

### Manual enforcement (no third-party service)

For teams that prefer not to use Codecov/Coveralls:
Generate `coverage-summary.json` with the `json-summary` reporter. The `json`
reporter produces a different file. This check needs `jq`.

```bash
#!/usr/bin/env bash
# scripts/check-coverage-threshold.sh
# Usage: ./scripts/check-coverage-threshold.sh coverage/unit/coverage-summary.json 85
set -euo pipefail

SUMMARY_FILE="$1"
THRESHOLD="${2:-85}"

if ! jq -es --argjson floor "$THRESHOLD" '
  length == 1
  and ($floor | type) == "number" and $floor >= 0 and $floor <= 100
  and (.[0].total.lines.pct | type) == "number"
  and .[0].total.lines.pct >= $floor and .[0].total.lines.pct <= 100
' "$SUMMARY_FILE" >/dev/null; then
  echo "Coverage check failed: invalid or missing report, or below threshold" >&2
  exit 1
fi

echo "Coverage meets threshold ${THRESHOLD}%"
```

Add to CI:

```yaml
- name: Check unit coverage threshold
  run: ./scripts/check-coverage-threshold.sh coverage/unit/coverage-summary.json 85
```

---

## Ratcheting Strategy

For projects not yet at their target threshold.

### The ratcheting workflow

1. **Measure current coverage**: Run coverage, note the baseline

2. **Set threshold at current level**: This prevents regression immediately

   ```typescript
   thresholds: {
     lines: 72,  // baseline measured 2024-03-01
   }
   ```

3. **Improve incrementally**: Add tests as you touch code (boy scout rule)

4. **Bump threshold after each improvement**:

   ```typescript
   thresholds: {
     lines: 78,  // ratcheted 2024-03-15: added auth + validation tests
   }
   ```

5. **Never lower the threshold**: If a commit lowers coverage, add tests for the new code (or review genuine architectural exclusions under [Coverage exclusions](coverage-exclusions.md))

### Ratcheting rules

- **Let the raise ride along in the PR that earned it.** With the runner's built-in auto-raise (below), the bumped floor lands in that PR's own diff - reviewed with the tests that justify it. Only when ratcheting by hand, do it as a deliberate step (never let a red PR lower the floor); an auto-raise that only ever raises is safe to run locally.
- **Document each ratchet.** The comment on the threshold line should include the date and what was added.
- **Set a realistic milestone.** "90% on core modules by end of Q2" gives the team a concrete target without turning 100% into a vanity goal.
- **Protect against gaming.** Deleting tested code raises the percentage but doesn't improve quality. Review PRs that significantly change coverage.

### Automated ratcheting (prefer the runner's built-in)

Reach for the runner's own auto-raise before hand-rolling a script - Vitest's
`coverage.thresholds.autoUpdate: true` (flat `thresholdAutoUpdate` pre-1.0)
rewrites the threshold values in the config file whenever measured coverage
beats them. It **only ever raises**, so it's safe to run locally: the bumped
floor lands in the diff of the PR that earned the coverage, and rides along in
that PR - no separate job.

```ts
// vitest.config.ts
coverage: {
  thresholds: {
    lines: 60,          // floor; autoUpdate rewrites this upward, never down
    autoUpdate: true,
  },
}
```

This replaces the older pattern of a custom `sed`-the-config script run on a
`push: [main]` job that recomputes the suite just to self-commit a baseline
bump. That pattern needs write-to-`main` permissions, adds a main-only job, and
keeps the number in a **separate baseline file that silently drifts** from
reality (a real case: a stale baseline claimed 34% while the suite actually
measured 65%, so the "protective" floor governed nothing). Keeping the floor in
the test config - the single source of truth the suite re-measures every run -
removes the drift and the extra job.

Only fall back to a custom script (`jq` the summary + rewrite the config) when
the runner has no auto-update option; run it locally so the raise is committed
in the PR, never in an ephemeral CI job that can't persist the edit.

---

## Composition: test-coverage + hk Skills

When both skills are loaded:

| Concern | Owner | Location |
|---------|-------|----------|
| What to test | test-coverage | Test files, fixture factories |
| Coverage thresholds | test-coverage | Test runner config files |
| Hook wiring | hk | `hk.pkl` |
| Step ordering | hk | `depends` in `hk.pkl` |
| Output formatting | hk | wrapper-level `hk run <hook> -q` |
| CI pipeline | test-coverage | `.github/workflows/` |
| Exclusion docs | test-coverage | Config file comments |

**Boundary rule:** test-coverage never edits `hk.pkl`. hk never edits test runner configs. Each skill owns its domain.

When setting up a new project:

1. Use test-coverage to establish the test architecture (tiers, configs, thresholds)
2. Use hk to wire the coverage commands into pre-commit hooks
3. Use test-coverage to set up CI coverage reporting
4. Quieting is hk's wrapper-level `-q` - the hk skill owns it, test-coverage just assumes clean success output
