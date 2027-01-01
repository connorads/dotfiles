---
name: test-coverage
description: >
  Systematically audit, improve, and enforce test coverage, and gate test quality in
  CI - across any ecosystem (TypeScript, Python, Go, Rust). Use to raise coverage, set
  thresholds, audit gaps, manage exclusions, merge reports, wire coverage into CI/hooks,
  or add mutation testing and fuzzing as quality gates. Composes with the hk skill for
  pre-commit enforcement. For how to design and write good tests - property-based,
  snapshot/approval, differential, contract, flaky-test handling - use the testing skill.
---

# Test Coverage

Audit gaps, write targeted tests, enforce thresholds - across any ecosystem.

## Mental Model

The testing pyramid encodes an economic truth: each tier tests what only it can test.

| Tier | Tests | Cost to write | Cost to run |
|------|-------|---------------|-------------|
| **Unit** | Pure functions, domain logic, validation, parsing | Low | Milliseconds |
| **Integration** | Database queries, API boundaries, access control, service interactions | Medium | Seconds |
| **Component** | Rendered UI in a real browser, user interactions, visual states | Medium | Seconds |
| **E2E** | Full user flows across the entire stack | High | Minutes |

**Coverage is a regression gate**, not a quality metric. High coverage with bad tests is worse than moderate coverage with good tests. The goal is: new code cannot silently skip tests. Keep every configured floor and never widen exclusions to turn a failure into a pass. Coverage cannot prove that every declared test ran or that assertions catch faults; pair it with a test-wiring gate (`mechanical-enforcement` → Test wiring) and planted-fault checks (see [Which technique, when](#which-technique-when)).

**Exclusions are architecture**, not exceptions. Every exclusion documents a deliberate decision about where code is tested. An exclusion at one tier should have coverage at another.

## Decision Tree

Start here. Follow the branch that matches the current state.

```text
Is there any coverage tooling configured?
├── No → Bootstrap (below)
└── Yes
    ├── Coverage below target? → Audit & Improve (below)
    ├── Coverage adequate but not enforced? → Enforce (below)
    ├── Coverage enforced, writing new code? → Write Tests for New Code (below)
    └── Coverage high but tests feel weak / want to raise quality? → Test Quality: Beyond Coverage (below)
```

## Bootstrap: Setting Up Coverage from Scratch

### 1. Detect the ecosystem

Check for project markers: `package.json`, `go.mod`, `Cargo.toml`, `pyproject.toml`, `setup.py`, `*.csproj`. See [ecosystem patterns](references/ecosystem-patterns.md) for tool recommendations per language. The examples below are TypeScript/Python-flavoured; for Go or Rust follow [ecosystem-go.md](references/ecosystem-go.md) / [ecosystem-rust.md](references/ecosystem-rust.md) instead ([ecosystem-python.md](references/ecosystem-python.md) has the full Python setup).

### 2. Create tiered configs

Each test tier gets its own configuration file with targeted include/exclude patterns. This prevents slow integration tests from blocking fast unit test feedback.

**Key principles:**

- Each tier has a separate `include` pattern matching only its source files
- Each tier has a separate coverage output directory (avoids conflicts)
- CI vs local reporter selection: text-summary locally, full HTML/JSON/LCOV in CI

**TypeScript/Vitest example structure:**

```text
vitest.unit.config.mts    → tests/unit/**/*.unit.spec.ts    → coverage/unit/
vitest.int.config.mts     → tests/int/**/*.int.spec.ts      → coverage/int/
vitest.browser.config.mts → tests/components/**/*.spec.tsx   → coverage/components/
```

**Python example:**

```bash
pytest -m unit --cov --cov-report=html:coverage/unit
pytest -m integration --cov --cov-report=html:coverage/int
```

### 3. Set initial thresholds

Run coverage once, note the baseline. Set thresholds at the current level - this prevents regression while you improve.

```text
# Example: start where you are
thresholds: { lines: 72 }  # measured baseline
```

Then ratchet up as you add tests. Never ratchet down. See [enforcement](references/enforcement.md) for the full ratcheting strategy.

### 4. Add coverage scripts

Create per-tier scripts in your project manifest:

```json
{
  "test:unit": "vitest run --config ./vitest.unit.config.mts",
  "test:unit:coverage": "vitest run --coverage --config ./vitest.unit.config.mts",
  "test:int": "vitest run --config ./vitest.int.config.mts",
  "test:int:coverage": "vitest run --coverage --config ./vitest.int.config.mts",
  "test:components": "vitest run --coverage --config ./vitest.browser.config.mts",
  "test:e2e": "playwright test",
  "test": "pnpm test:unit && pnpm test:int && pnpm test:components && pnpm test:e2e"
}
```

## Audit & Improve: Closing Coverage Gaps

### Phase 1: Audit

Run coverage for each tier and examine the output.

```bash
# Run with coverage, examine the HTML report or text output
<runner> --coverage
```

Identify three categories:

- **Untested files** - no coverage at all (highest priority)
- **Untested branches** - code paths never exercised
- **Untested functions** - declared but never called in tests

### Phase 2: Classify each gap

For every uncovered file or function, ask:

| Question | If yes | If no |
|----------|--------|-------|
| Business logic or domain rules? | Unit tests (highest priority) | Continue |
| Access control or authorisation? | Integration tests | Continue |
| Data validation or parsing? | Unit tests | Continue |
| API endpoint or mutation? | Integration tests | Continue |
| UI component with logic? | Follow `testing` → Choosing the Layer (extract app logic; component tests only when the component is the product or a11y contract) | Continue |
| Full user flow? | E2E tests | Continue |
| Can it run in the test environment? | Write tests | Document exclusion |
| Auto-generated code? | Exclude with comment | Write tests |
| Thin wrapper around tested library? | Consider excluding | Write tests |

### Phase 3: Prioritise

Triage order (highest value first):

1. Domain logic and business rules (unit)
2. Access control and authorisation (integration)
3. Data validation and input parsing (unit)
4. API endpoints and mutations (integration)
5. Design-system or accessibility component contracts (component; app logic belongs in hooks/modules tested at unit or integration layers)
6. Async/server-rendered components (E2E)
7. Configuration and wiring (tested implicitly by higher tiers)

### Phase 4: Write tests

For each gap, follow the appropriate tier's patterns. Test expected behaviour through the public API, not implementation details.

**Unit tests:** Pure input → output. No database, no network, no filesystem.

```typescript
describe('slugify', () => {
  it('converts spaces to hyphens', () => {
    expect(slugify('hello world')).toBe('hello-world')
  })
  it('handles empty string', () => {
    expect(slugify('')).toBe('')
  })
})
```

**Integration tests:** Real database, real service boundaries, no mocks for things you own.

```typescript
it('enforces access control on draft posts', async () => {
  const result = await payload.find({
    collection: 'posts',
    where: { _status: { equals: 'draft' } },
    overrideAccess: false,
    user: anonymousUser,
  })
  expect(result.docs).toHaveLength(0)
})
```

**Component tests:** Real browser via Vitest Browser Mode, accessible locators, exact web-first assertions (use only when the component is the product or a11y contract).

```tsx
import { expect, it } from 'vitest'
import { render } from 'vitest-browser-react'

it('renders film title and year', async () => {
  const screen = await render(<FilmCard film={testFilm} />)
  await expect.element(screen.getByRole('heading', { name: 'Film Title' })).toBeVisible()
  await expect.element(screen.getByText('2024', { exact: true })).toBeVisible()
})
```

**E2E tests:** Full user flows, real navigation, real network.

```typescript
test('user can submit a form', async ({ page }) => {
  await page.goto('/submit')
  await page.fill('[name="title"]', 'My Film')
  await page.click('button[type="submit"]')
  await expect(page).toHaveURL(/\/confirmation/)
})
```

See [ecosystem patterns](references/ecosystem-patterns.md) for language-specific runner syntax and config examples.

## Enforce: Wiring Coverage into Hooks and CI

### Pre-commit (composes with hk)

If using the hk skill, add coverage test steps to `hk.pkl`:

```pkl
["test-unit"] {
  check = "pnpm test:unit:coverage"
}
["test-int"] {
  check = "pnpm test:int:coverage"
  depends = List("test-unit")
}
```

**Key principles:**

- Coverage thresholds live in the test config, not in hook config
- E2E tests are too slow for pre-commit - run in CI or manually
- Order tiers by speed: unit first (fastest fail), then integration, then components
- Quieting is wrapper-level: run the hook with `hk run <hook> -q` (hk ≥ 1.51.0, owned by the hk skill), so passing tests produce no output

### CI

Run all tiers with coverage in CI. Upload per-tier reports separately for visibility.

```yaml
- name: Unit tests
  run: pnpm test:unit:coverage
- name: Integration tests
  run: pnpm test:int:coverage
- name: Component tests
  run: pnpm test:components
- name: E2E tests
  run: pnpm test:e2e
```

### Ratcheting

For projects not yet at target:

1. Measure current coverage
2. Set threshold at current level
3. After each improvement, bump the threshold
4. Never lower it

When a floor fails, add a test that fails on a fault planted in the uncovered lines. A test that merely executes those lines or mocks the code it claims to cover does not count.

Keep the goal and the floor as two separate numbers. The goal is a direction,
written down where people read it and read by no gate. The floor is per file,
may hold or rise, and is the only number a gate checks. That split is why
"100%" can make sense as a direction and still be a smell as a mandate (see
Test Quality below).

See [enforcement](references/enforcement.md) for detailed CI patterns, PR checks, and ratcheting workflow.

## Write Tests for New Code

When adding features to a codebase with established coverage:

1. **Identify the tier**: What kind of code are you writing? Match to the classification table above
2. **Write tests first (TDD)**: Test the expected behaviour before implementing
3. **Run coverage locally**: `--coverage` for the relevant tier
4. **Handle exclusions**: If code genuinely cannot be tested at this tier, document why and ensure coverage exists at another tier
5. **Verify thresholds pass**: Pre-commit hooks catch regressions, but check early

### Cross-tier exclusion pattern

Every exclusion at one tier names the tier that provides coverage:

```typescript
// Unit config excludes:
// Cross-tier: Service layer - requires database runtime - tested via integration tests
"src/domain/**/service.ts",

// Integration config excludes:
// Cross-tier: React components - requires browser context - tested via component + E2E tests
"src/components/**",
```

See [coverage exclusions](references/coverage-exclusions.md) for the full exclusion taxonomy and documentation format.

## Test Quality: Beyond Coverage

Coverage is **necessary but not sufficient**. It tells you which lines *ran*, never whether a test would *fail* when the code is wrong. A suite can hit 100% and assert nothing. This section is what to reach for once coverage is high and you need evidence the tests actually catch bugs.

### Why a coverage number is not a quality target

- **Coverage is weakly correlated with effectiveness.** Controlling for test-suite size, coverage is a poor predictor of fault-detection ability (Inozemtseva & Holmes, *Coverage Is Not Strongly Correlated With Test Suite Effectiveness*, [ICSE 2014](https://dl.acm.org/doi/10.1145/2568225.2568271)). High coverage is consistent with a near-useless suite.
- **Goodhart's law.** "When a measure becomes a target, it ceases to be a good measure." Mandating a coverage percentage incentivises assertion-free tests, deleted edge cases, and excluded hard files - activity that raises the number while lowering quality. (See [Seemann, *Code coverage is a useless target measure*](https://blog.ploeh.dk/2015/11/16/code-coverage-is-a-useless-target-measure/).)
- **100% is a smell, not a goal.** Use coverage to *find untested code*, not as a KPI. Well-tested code tends to land in the 80-90s naturally; a hard 100% mandate signals gaming (Fowler, [*TestCoverage*](https://martinfowler.com/bliki/TestCoverage.html)).

**Practical stance for this skill:** keep coverage as the *regression gate* (the Enforce section), and use the techniques below to measure and raise *quality*. The single most useful quality signal is the **oracle gap** - high coverage paired with low mutation score flags files where weak tests execute important code (see mutation testing).

### Which technique, when

This skill owns the techniques you **measure and gate in CI** (the left two columns below). The *test-design* techniques (when/how to write a good test) live in the **`testing`** skill - load it for those; this skill only points at them.

| Situation | Reach for | Home |
|-----------|-----------|------|
| Coverage high but unsure tests *assert* enough | **Mutation testing** | [mutation-testing.md](references/mutation-testing.md) - here |
| No usable mutation tool for the stack, or checking one specific fault | **Planted faults** | `verification` → `references/independent-verification.md` (Verifying the verifier) |
| Test files exist that no CI command selects or executes | **Test-wiring gate** | `mechanical-enforcement` → `references/architecture-boundaries.md` (Test wiring) |
| Code ingests untrusted/byte input; want crash-finding | **Coverage-guided fuzzing** | [fuzzing.md](references/fuzzing.md) - here |
| Function has a statable invariant / round-trip / model | **Property-based testing** | `testing` skill |
| No reliable oracle (compilers, ML, numeric, renderers) | **Differential / metamorphic** | `testing` skill |
| Verifying serialised output / rendered UI | **Snapshot / approval** (carefully) | `testing` skill |
| Service boundary between teams/repos | **Contract testing** | `testing` skill |
| Tests pass but assert nothing | **Assertion-density check** | `testing` skill |
| Tests fail intermittently | **Flaky-test detection & quarantine** | `testing` skill |

The two quality *metrics* you can gate on each have a dedicated reference here with per-ecosystem tooling and CI/diff enforcement: **[mutation testing](references/mutation-testing.md)** (does the suite *detect* changes - the strongest quality signal, and the rigorous version of "do my assertions matter") and **[fuzzing](references/fuzzing.md)** (coverage-guided crash-finding). The oracle gap above is computed from mutation score.

For the design side - **property-based testing** (invariants over generated inputs, shrinking, stateful/model-based), **snapshot/approval pitfalls**, **differential & metamorphic testing**, **assertion density**, and **flaky-test management** - see the **`testing`** skill ([../testing/SKILL.md](../testing/SKILL.md)). That's where "how to write the test" lives; this skill is where "how to measure and enforce it" lives.

### Enforcing quality techniques in CI/hooks

These are slower than unit tests - keep them **fast and actionable** the same way coverage stays fast:

- **Diff-scoped:** mutate/fuzz only changed code (mutation `--in-diff`/`--incremental`/`--git-diff-lines`; see refs).
- **Time-boxed:** fuzzing runs a fixed budget (e.g. 5 min smoke test), never open-ended in PR CI.
- **Capped & separated:** cap mutants per file; run mutation/fuzz as a **dedicated CI job after the suite passes**, not in the fast pre-commit path. PBT runs *inside* the unit tier with a bounded example count.
- **Thresholds live in the tool**, per the Enforce-section boundary - `break` (Stryker), `--min-msi` (go-mutesting), exit-code 2 (cargo-mutants), `numRuns` (fast-check). hk/CI just runs the command and checks the exit code.

## Test Organisation Patterns

### Directory structure

```text
tests/
  unit/          *.unit.spec.ts       Pure functions, domain logic
  int/           *.int.spec.ts        Database, API, access control
  components/    *.browser.spec.tsx   Rendered UI in real browser
  e2e/           *.e2e.spec.ts        Full user flows
  fixtures/      index.ts             Shared test data factories
  setup/         Per-tier setup files (DB init, browser cleanup)
```

### Naming conventions

Suffix encodes the tier - config `include` patterns use these suffixes for zero-ambiguity matching:

| Tier | Suffix | Example |
|------|--------|---------|
| Unit | `.unit.spec.ts` | `slugify.unit.spec.ts` |
| Integration | `.int.spec.ts` | `films.int.spec.ts` |
| Component | `.browser.spec.tsx` | `FilmCard.browser.spec.tsx` |
| E2E | `.e2e.spec.ts` | `auth.e2e.spec.ts` |

### Test data factories

Use factory functions with auto-incrementing counters for unique identifiers:

```typescript
let counter = 0
function createTestUser(overrides = {}) {
  counter++
  return {
    email: `test-${counter}@example.com`,
    name: `Test User ${counter}`,
    ...overrides,
  }
}
```

Counter-based (not random) for deterministic debugging. Reset between test runs if needed.

### Mock boundaries

- **Do mock**: External APIs, third-party SDKs, environment-specific runtimes
- **Do not mock**: Code you own - test through the public API
- **Database**: Use a real local database for integration tests (SQLite, test containers)
- **Browser**: Use a real browser for component tests (Playwright, Vitest browser mode)
- **Server-side imports**: Stub server-only modules when testing in browser context

## Coverage Providers: Quick Reference

| Provider | Environment | When to use | Limitations |
|----------|-------------|-------------|-------------|
| **v8** | Node.js | Unit, integration tests | Not supported in browser mode |
| **Istanbul** | Browser | Component tests | Ignore comments may not survive bundling |
| **c8** | Node.js CLI | Standalone v8 wrapper | Alternative to built-in coverage |
| **coverage.py** | Python | All tiers via pytest-cov | Requires source mapping for packages |
| **go cover** | Go | Built-in, all tiers | Per-package profiles need merging |
| **tarpaulin** | Rust | Cargo integration | May miss some async code paths |
| **llvm-cov** | Rust | Higher accuracy | Requires nightly or specific toolchain |
| **lcov** | Any | Merging multi-tier reports | Format standard, not a provider |

## Gotchas

| Issue | Fix |
|-------|-----|
| v8 undercounts arrow functions | Compare the report against a known executed function; fix instrumentation or restructure code rather than lowering thresholds |
| Istanbul ignore comments stripped by bundler | Fix the bundler transform rather than widening exclusions |
| Concurrent DB writes in integration tests | Disable parallelism, use single worker |
| Coverage directories conflict across tiers | Separate `reportsDirectory` per tier config |
| E2E tests too slow for pre-commit | Run in CI only; document in project README |
| Ignore comment used without justification | Always add a reason after the ignore directive |
| Coverage passes but tests are meaningless | Review test quality, not just the metric |
| A function missing from the coverage report scored as 0% | Unknown coverage is not zero. Scoring it as zero drives CRAP to its ceiling and can put functions that are in fact covered at the top of a hotspot list. Treat a missing entry as a stale report and regenerate it |
| New file added with no tests | Threshold regression catches it at commit time |
| Browser tests import server-only code | Create stub modules, alias in browser config |
| Flaky tests in pre-commit hooks | Investigate root cause; do not retry or skip |

## References

- [Ecosystem Patterns](references/ecosystem-patterns.md) - Index of per-language references:
  - [TypeScript/JS](references/ecosystem-typescript.md) | [Python](references/ecosystem-python.md) | [Go](references/ecosystem-go.md) | [Rust](references/ecosystem-rust.md) | [Merging](references/ecosystem-merging.md)
- [Coverage Exclusions](references/coverage-exclusions.md) - How to document and justify every exclusion
- [Enforcement](references/enforcement.md) - Wiring coverage into hk hooks, CI pipelines, and PR checks
- Test quality you measure & gate (beyond line/branch coverage):
  - [Mutation Testing](references/mutation-testing.md) - Does the suite *detect* changes? Per-ecosystem tools, the oracle gap, diff-based CI
  - [Fuzzing](references/fuzzing.md) - Coverage-guided crash-finding (Go native, cargo-fuzz, Atheris, Jazzer, OSS-Fuzz), time-boxed CI
- For test *design* quality - property-based, snapshot/approval, differential/metamorphic, contract, assertion density, flaky-test management - see the **`testing`** skill ([../testing/SKILL.md](../testing/SKILL.md))
