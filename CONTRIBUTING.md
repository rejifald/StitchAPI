# Contributing to StitchAPI

Thanks for contributing! This repository is a [pnpm](https://pnpm.io) workspace.
The published library is [`stitchapi`](packages/core) (in `packages/core`); the
framework adapters and other companions live alongside it under `packages/*`. See
the package table in the [root README](README.md) for the full map.

## Reporting bugs and requesting features

> **Found a security vulnerability?** Don't open an issue. Report it privately —
> see [`SECURITY.md`](SECURITY.md) for the two channels and what to expect.

Everything else belongs in the [issue tracker](https://github.com/rejifald/StitchAPI/issues).
Pick the matching template and it will ask for what we need:

- **Bug report** — what you expected, what happened instead, and a **minimal
  reproduction**: the smallest `stitch` definition that shows the problem. Also
  tell us the `stitchapi` version and the runtime (Node, browser, Deno, Bun,
  Cloudflare Workers, React Native…), because a good share of bugs are
  runtime-specific.
- **Feature request** — the problem you're trying to solve, before the API you
  have in mind. Which package it belongs in matters too: core carries an
  [enforced bundle-size budget](#bundle-size-budget), so a capability that
  doesn't need to live in `stitchapi` is usually better as a companion package
  or a subpath import.

Search the tracker first — an open issue you can add a reproduction to is worth
more than a duplicate.

## Prerequisites

- **Node** — the version is pinned in [`.nvmrc`](.nvmrc) (currently `24`). With
  `nvm`/`fnm` run `nvm use` in the repo root to pick it up.
- **pnpm** — pinned via Corepack (the `packageManager` field in
  [`package.json`](package.json)). Run `corepack enable` once and you'll get the
  exact pnpm the repo expects; no global install to keep in sync.

## Local setup and dev loop

```sh
corepack enable          # use the pinned pnpm
pnpm install             # install the whole workspace
pnpm build               # build every package
pnpm test                # run the test suites
pnpm check:format        # prettier across the repo
```

`pnpm format` rewrites in place (prettier `--write`); `pnpm check:format` is the
read-only check the gate runs.

## Scoping work to one package

The workspace scripts (`pnpm build`, `pnpm test`, …) fan out across every package
with `pnpm -r`. While iterating on one package, scope the command with a
`--filter` and the package's name:

```sh
pnpm --filter stitchapi test          # just the core library's tests
pnpm --filter @stitchapi/react build  # just the React bindings
```

The names are the package names from the [README table](README.md) (e.g.
`stitchapi`, `@stitchapi/react`), not the directory paths.

## Bundle-size budget

The core library advertises a zero-dependency, tree-shaken bundle size, and that
claim is an enforced gate — not an aspiration:

```sh
pnpm --filter stitchapi size
```

This builds the core entry and measures the **tree-shaken, min+gzip** cost a
downstream bundler would actually ship, then checks it against the per-scenario
ceilings in [`packages/core/scripts/bundle-size.mjs`](packages/core/scripts/bundle-size.mjs).
It is the same gate CI enforces (the `size` job in
[`.github/workflows/verify.yml`](.github/workflows/verify.yml)).

The two root scenarios (`stitchapi` whole entry, `import { stitch }`) count what a
**code-splitting bundler** ships up front. The cache engine and the OTLP exporter are
reached through a lazy `import()`, so a splitting bundler emits them as async chunks
that load on first use; the gate keeps them out of the root scenarios (`defer`) and
budgets each as its own scenario (`stitchapi/cache`, `stitchapi/otlp`). A new lazy
chunk gets the same treatment, and the gate fails if a `defer` no longer matches a
lazy import in the build.

A change that grows the bundle past its ceiling **fails** the gate. The budget is
a deliberate ceiling: prefer trimming the entry, or moving a new capability behind
its own subpath import, over raising it. If growth is genuinely necessary, raise
the number in `bundle-size.mjs` **in the same PR** and say why — bumping it must
be a conscious act.

## How we work: worktrees and git hooks

Development happens in a **fresh git worktree branched off `origin/main`**, not in
your primary checkout. This keeps concurrent branches isolated and every change
starting from the repository's default branch. (This is also the working
agreement automated agents follow — see [`CLAUDE.md`](CLAUDE.md).)

A fresh worktree has no `node_modules` (it's gitignored), so populate it with a
frozen install:

```sh
pnpm install --frozen-lockfile --prefer-offline
```

The global pnpm store is shared across checkouts, so this is fully offline and
fast — it just creates the per-package `node_modules` the workspace needs. Don't
symlink `node_modules` from another checkout; a real install is the correct fix.

`pnpm install` also runs `lefthook install` (via the `prepare` script), wiring up
the repo's git hooks ([`lefthook.yml`](lefthook.yml)). They run the **same gates
as CI**, cheap → expensive:

- **pre-commit** — formats staged files, lints, type-checks, and keeps generated
  artifacts (playground completions, the README metrics block, advertised bundle
  sizes) from drifting.
- **pre-push** — the full verify sequence (`check:format`, `check:lint`,
  `check:types`, `test`, `check:exports`, docs build) so a push never lands
  something CI rejects.

You can run any of these by hand — `pnpm check:format`, `pnpm check:lint`,
`pnpm check:types`, `pnpm test` — to reproduce a gate locally.

## Linting

One ESLint config at the repo root ([`eslint.config.ts`](eslint.config.ts)) covers
the whole workspace. `pnpm check:lint` runs
[`scripts/check-lint.mjs`](scripts/check-lint.mjs), which lints the `src/` and
`test/` of **every** `packages/*` directory it finds on disk — enumerating the
filesystem, not the packages that happen to declare a script, so a new package is
covered the moment it exists. Scope it while iterating:

```sh
node scripts/check-lint.mjs redis    # just @stitchapi/redis
node scripts/check-lint.mjs --list   # what would run
```

The rules are type-aware, so the runner spawns one ESLint per package (a single
whole-workspace pass exhausts Node's default heap). That also gives each package
its own baseline file.

**Pre-existing violations are baselined, not disabled.** Each package may carry an
`eslint-suppressions.json` — ESLint's [bulk-suppressions](https://eslint.org/docs/latest/use/suppressions)
ratchet. Existing violations are recorded there; **new** ones fail the gate. Adding
to a baseline is not the way to land a change — fix the violation, or (rarely) keep
an inline `eslint-disable-next-line` with a `--` justification. When you fix one,
drop it from the baseline:

```sh
node scripts/check-lint.mjs --prune-suppressions
```

## Tests come with the change

**New functionality lands with tests for it, and a bug fix lands with a test that
fails without the fix.** This is the project's standing policy, not a
case-by-case judgement call — the suites are the only thing that keeps a
zero-dependency runtime honest across every runtime it claims to support.

Tests live next to what they cover (`packages/*/test/**` and `*.spec.ts`) and run
under [Vitest](https://vitest.dev). Core also declares coverage thresholds in
[`packages/core/vitest.config.ts`](packages/core/vitest.config.ts), enforced by
the `coverage` job in CI — a change that drops coverage below them fails the
build, so untested new code tends to fail the gate on its own.

Exercise the behaviour through the public API rather than reaching into
internals: a test that pins an implementation detail blocks the next refactor
without protecting a user.

## API reports

Every published entry point has a committed report of its public types: every key of every
publishable package's `exports` map, written to `packages/<dir>/api/<entry>.api.md` (`index` for
`.`, the subpath otherwise). The script that writes them, [`scripts/api-report.mjs`](scripts/api-report.mjs),
reads the built `.d.mts` and keeps each export's declaration plus every unexported declaration the
exports reach. It drops comments except a `@deprecated` or `@experimental` marker, and keeps the
declaration emit's own layout, so a report diff reads as a shape diff.

```sh
pnpm api:report   # rebuild what is stale, rewrite every report
pnpm api:check    # what CI (verify-api) and pre-push run
```

**When a report changes.** Any change to a published type changes a report, and `api:check` fails
until the new report is committed. Run `pnpm api:report`, read the diff, and commit it with the
change. The diff is what the reviewer reads to judge compatibility.

**When a `!:` is required.** A change that breaks a consumer needs a `type!:` commit subject (or a
`BREAKING CHANGE:` footer) **and** a `**BREAKING CHANGE**` entry under `[Unreleased]` in
`CHANGELOG.md`. A break is:

- removing an export, or a member a consumer reads or implements (`StitchStore`, `Adapter`,
  `TraceSink`, `AuthStrategy`, `Surface`, `SchemaFingerprinter` and the like);
- narrowing what a consumer may pass in: a union member, a parameter type or an optional member
  that becomes required;
- widening what a consumer reads back: a new union member in a return, field or event type;
- adding a required member to an interface a consumer implements.

`api:check` enforces the first two kinds. It compares each stable report with the one at the
merge-base. When a report has lost an export, a member, a union constituent or part of a declaration,
the branch must carry both markers above. The last two kinds are additions, so the check cannot see
them; the report diff is the review signal for those. A loss that is not a break (an input union
widened, a member re-typed to something wider, an output field that is now always present) is
declared instead with a commit trailer, which the check prints and the reviewer reads:

```text
API-Compatible: <why no consumer breaks>
```

**Experimental surfaces are exempt.** A report for a surface in the
[P26 member table](docs/CONTRACT.md#p26--an-experimental-tier-sits-outside-the-freeze) says
`Stability: **experimental**`. A declaration tagged `@experimental` is exempt too. Such a change
still updates the report, and still needs its one-line CHANGELOG migration under P26.

**Serialized outputs** a consumer parses as text have byte-exact goldens under `test/__golden__/`:
the `__config` JSON, `StitchError` and `RunReport` JSON, the JSONL trace record, the OTLP/JSON body,
the MCP `tools/list` and `describe_stitch` payloads (core), and the SSE output of each HTTP host
(elysia, express, fastify, hono, nest, next). Update one with
`pnpm --filter <pkg> exec vitest run <spec> -u` and treat its diff like a report diff: a removed or
renamed field needs the same `!:` and CHANGELOG entry.

## Opening a pull request

- **Target `main`.** It's the default branch and the base every worktree branches
  from.
- **Include the tests.** See [above](#tests-come-with-the-change) — new
  functionality without them will be sent back.
- **Write conventional-commit-style messages** — `type(scope): summary`, e.g.
  `fix(core): …`, `test(react): …`, `refactor: …`. Browse `git log` for the
  house style.
- **Keep the gate green.** The [Verify workflow](.github/workflows/verify.yml)
  re-runs the same checks as the local hooks and must pass before merge.
- The README's `METRICS:BADGES` block is generated (`pnpm gen:readme`, refreshed
  by `pnpm metrics`) — don't hand-edit it; the `check:readme` guard will flag
  drift.
