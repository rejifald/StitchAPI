# Releasing StitchAPI

How to cut and publish a StitchAPI release. This is the standing, repeatable
runbook; for the one-time **v1.0 Launch** milestone tracker see
[`RELEASE.md`](RELEASE.md).

Every step that can be checked mechanically is checked by
[`scripts/check-release.mjs`](../scripts/check-release.mjs) (`pnpm check:release`) —
so this document explains the _why_ and the manual steps, and the script is the
enforcement.

## What gets published

`pnpm -r publish` pushes every **non-private** workspace package, in **lockstep**
at a single version — **33 packages** at the time of writing: `stitchapi` (the
core library, unscoped) plus the `@stitchapi/*` companions (framework and host
integrations, stores, fingerprint vendor adapters, the shell surface, tooling
like `@stitchapi/openapi` and `@stitchapi/docs-mcp`). The authoritative list is
the manifest set itself — every `packages/*/package.json` without
`"private": true` — which is exactly what `check:release` walks, so a package
added tomorrow is covered without editing this page.

**Never published** (`"private": true`): `@stitchapi/completions-plugin`,
`@stitchapi/sandbox-sim`, `@stitchapi/eval-harness`, `@stitchapi/docs`, and
`@stitchapi/download`, which stays out of the 1.0 cut until it has had a
prerelease of its own ([#843](https://github.com/rejifald/StitchAPI/issues/843)).

## Versioning

- **Semantic Versioning.** At/after `1.0.0`: breaking → **major**, features →
  **minor**, fixes → **patch**. (While pre-`1.0`, breaking changes bumped the
  _minor_.)
- **Prereleases** use a dotted identifier: `X.Y.Z-rc.N` (also `-beta.N`,
  `-alpha.N`). Precedence: `alpha` < `beta` < `rc` < the final release.
- **The npm dist-tag is derived from the version**, never passed by hand:
  `-rc.*`→`rc`, `-beta.*`→`beta`, `-alpha.*`→`alpha`, a numeric-only prerelease →
  `next`, and a stable version → `latest`. **A prerelease therefore never takes
  `latest`** — `npm install stitchapi` keeps resolving the last stable release.
- **Lockstep + peer ranges.** All publishable packages share the version. Each
  companion declares `"stitchapi": "^<version>"`. A caret range like
  `^1.0.0-rc.1` admits the entire `1.x` line (so `rc.2`, `1.0.0`, `1.4.0` all
  satisfy it) — **only a major bump (e.g. `1.x` → `2.0.0`) needs the companion
  peer ranges widened.**

> [!IMPORTANT]
>
> A prerelease does **not** satisfy an ordinary range. `1.0.0-rc.1` does _not_
> satisfy `>=0.8.0` — a prerelease only satisfies a comparator that shares its
> `x.y.z` _and_ carries a prerelease tag. That is why companion peer ranges are
> `^<version>` and why `check:release` verifies satisfaction with `semver`.

## The guardrail — `pnpm check:release`

[`scripts/check-release.mjs`](../scripts/check-release.mjs) validates a release and
runs in three places, so a bad release is caught at PR time, locally, and in CI:

| Where                                        | Invocation                                            |
| -------------------------------------------- | ----------------------------------------------------- |
| `verify.yml` (every PR / push)               | `pnpm check:release` — static invariants only         |
| each package's `prepublishOnly`              | `check-release.mjs --changelog` — defense in depth    |
| `npm-publish.yml` (before `pnpm -r publish`) | `--changelog --tag <derived> --release-tag <git tag>` |

It checks: **(1)** version lockstep across publishable packages, **(2)**
prerelease-aware peer-range satisfaction for in-repo deps, **(3)** scoped
packages declare `publishConfig.access: public`, **(4)** dist-tag safety (a
prerelease may not land on `latest`), **(5)** a `CHANGELOG.md` entry exists for
the version (`--changelog`), and **(6)** the git/release tag equals the version
(`--release-tag`). The heading match is exact: `## [1.0.0-rc.8]` does not count
as the `1.0.0` entry. `pnpm check:release` also runs
[`check-release-selftest.mjs`](../scripts/check-release-selftest.mjs), which
proves that against fixtures.

Flags: `--print-tag` (print the derived dist-tag and exit), `--changelog`,
`--tag <dist-tag>`, `--release-tag <ref>`.

## Cut a release — checklist

1. [ ] Branch off `main` (a fresh worktree, per [`CLAUDE.md`](../CLAUDE.md)).
2. [ ] Set the new `version` in **every** publishable `packages/*/package.json`
       (lockstep — 33 packages at the time of writing; `check:release` fails if
       one is missed). For a **major** bump, also widen each companion's
       `stitchapi` peer range to `^<new-major>.0.0`. A companion that uses a core or
       `query-core` export that is new since the last release gets that peer floor
       raised to the version being released, since `check:release` can't detect it.
3. [ ] Update [`CHANGELOG.md`](../CHANGELOG.md): rename `## [Unreleased]` to
       `## [X.Y.Z] — <YYYY-MM-DD>`, add a fresh empty `## [Unreleased]` above it,
       and update the compare links at the bottom.
4. [ ] Run `pnpm install` to refresh the lockfile if any dependency changed.
5. [ ] Run `pnpm check:release` — it must pass. It fails loudly if a package was
       missed, a peer range is stale, scoped access is absent, or the CHANGELOG
       lacks the entry.
6. [ ] Run the full gate (the same checks CI runs):
       `pnpm check:format && pnpm check:lint && pnpm check:types && pnpm test && pnpm check:exports && pnpm api:check`.
       `api:check` holds the committed API reports (`packages/*/api/*.api.md`) to the built
       declarations; a report diff since the last release is the list of surface changes this
       release ships, and every loss on a stable surface in it should have a **BREAKING CHANGE**
       entry (CONTRIBUTING.md § API reports).
7. [ ] _(optional)_ Dry-run the publish — builds, packs, and resolves the tag
       without uploading:
       `pnpm -r publish --dry-run --no-git-checks --tag "$(node scripts/check-release.mjs --print-tag)"`.
8. [ ] Open a PR to `main`; merge once green.
9. [ ] Tag the merged commit and push it:
       `git tag vX.Y.Z && git push origin vX.Y.Z`.
10. [ ] Create a GitHub **release** from the tag — mark it **pre-release** for an
        `rc`/`beta`/`alpha` (drop `--prerelease` for a stable one):
        `gh release create vX.Y.Z --title vX.Y.Z --notes "See CHANGELOG.md" --prerelease`.
        This fires [`npm-publish.yml`](../.github/workflows/npm-publish.yml), which
        re-runs the verify + e2e gates and then publishes every package over OIDC
        (`pnpm pack` → `npm publish <tarball> --provenance`). New packages must be
        bootstrapped first — see _Bootstrapping a new package's first publish_ below.
11. [ ] Confirm on npm: `npm view stitchapi dist-tags` and
        `npm view stitchapi@<derived-tag> version`. A freshly published package
        can show its old dist-tag for a few minutes; trust the publish run's
        summary and check again.
12. [ ] Bump the exact pins in
        [`examples/stackblitz/*/package.json`](../examples/stackblitz) to the new
        version in a follow-up PR. They install from npm rather than the
        workspace, so they can only move once the release is published, and
        nothing else updates them.

## Promote a prerelease to stable

### The soak exit criterion

A release candidate becomes the stable release only when **all** of these hold.
The point of the soak is that `1.0.0` freezes a shape people have already
installed, not one that exists only on `main`.

1. **The freeze list is empty.** No open issue carries the `v1.0 release` label
   (tracker [#839](https://github.com/rejifald/StitchAPI/issues/839)).
2. **The candidate is on npm.** Every publishable package is installable at the
   candidate version under the `rc` dist-tag, and its `npm-publish.yml` run
   finished with no failed package.
3. **14 quiet days.** For 14 days after the candidate was published there was no
   `type!:` commit to a published package and no new `v1.0 release` issue. Either
   one restarts the clock, and the fix ships as the next rc.
4. **A real consumer.** At least one project outside this repository has
   upgraded to the candidate and runs it in its own CI or production, with no
   unreported break.
5. **Promote what soaked.** `1.0.0` is the candidate's tree with only the
   version, CHANGELOG and README banner changed. A non-breaking fix found during
   the soak ships as a new rc. The 14-day clock keeps running, but the new rc
   needs at least 7 days on npm itself before it is promoted.

### Cutting the stable release

When the soak is clean, release the final version (e.g. `1.0.0-rc.2` → `1.0.0`)
by repeating the checklist — the derived tag becomes `latest` automatically and
the `@stitchapi/*` companions move with it. To re-point an _already-published_
build instead of cutting a new one:

```sh
npm dist-tag add stitchapi@1.0.0 latest
```

## CI & authentication (OIDC trusted publishing)

- `npm-publish.yml` triggers on `release: created`. A fast **`preflight`** job runs
  first and gates everything else: it rejects in seconds a release whose tag does not
  match the version in the commit it points at (the classic "tagged `main` before the
  bump PR merged" mistake), or whose tagged commit is not on `main`, so the long gates
  never run on a doomed release. Then the
  full verify gate (`check:format` → `lint` → `types` → `test:coverage` → `exports` →
  `check:release`) + the browser e2e gate run, and finally it publishes — the publish
  job re-runs `check-release --release-tag` as the authoritative final guard. Node
  version comes from [`.nvmrc`](../.nvmrc).
- **No npm token.** The publish job authenticates with **OIDC trusted publishing**:
  it requests an `id-token: write` permission, mints a short-lived token, and npm
  exchanges it for publish rights — nothing to store, rotate, or leak. It then runs
  `pnpm pack` (which rewrites the `workspace:` protocol and builds via `prepack`) and
  `npm publish <tarball> --provenance`, so every release also carries a signed
  build-provenance attestation. `publishConfig.access: public` (set on every
  companion) makes the scoped publishes public.
- **Each package needs a Trusted Publisher** configured once on npmjs.com: the
  package's _Settings → Trusted Publisher_ → GitHub Actions, repo `rejifald/StitchAPI`,
  workflow `npm-publish.yml`, environment `npm-publish`. Without it that package's
  publish step fails to authenticate.
- **The workflow uses an exact npm version** (`npm install -g npm@<version>` in the
  publish job). The comment above that line says how to update it.

### One-time repository setup

The owner does this once, in this order:

1. [ ] GitHub → _Settings → Environments_: create **`npm-publish`** with a **required
       reviewer**, and limit its deployment branches and tags to **tags matching `v*`**.
       (With one maintainer, leave _Prevent self-review_ off.)
2. [ ] GitHub → _Settings → Rules → Rulesets_: add a **tag ruleset** for `v*` that
       restricts who can create, move and delete those tags.
3. [ ] npmjs.com: set the environment name **`npm-publish`** in **each** package's
       Trusted Publisher.

The checks in the workflow are not enough alone: a release runs the workflow file of
the tagged commit, so that commit supplies its own checks. The environment, the ruleset
and the npm setting are outside the commit. Until step 1 is done, GitHub creates the
environment empty on first use, and an empty environment protects nothing.

After the setup, each release waits for the reviewer to approve the publish job.

## Bootstrapping a new package's first publish

OIDC can only publish a package that **already exists** on npm (a Trusted Publisher is
attached to an existing package — there is no way to OIDC-publish a brand-new name). A
new package's **first** version is therefore published once outside the workflow, after
which it rides `npm-publish.yml` for every release:

1. [ ] `npm login` — completes **interactive 2FA**. This works even under the strict
       "require two-factor authentication and disallow tokens" package/org policy,
       because interactive 2FA is not a token.
2. [ ] Build, then publish locally — `pnpm -r publish --tag <derived>` bootstraps the
       whole set at once (enter the OTP when prompted), or per package from its dir:
       `pnpm pack` then `npm publish <tarball> --tag <derived>`.
3. [ ] On npmjs.com, add the **Trusted Publisher** to each now-existing package, with
       the environment name `npm-publish`.
4. [ ] Subsequent releases publish automatically over OIDC — no further local steps.

## Rollback

You cannot overwrite a published version. To retract a bad prerelease, move the
tag off it (`npm dist-tag rm stitchapi rc`, then re-point if needed) and/or
`npm deprecate stitchapi@<version> "<reason>"`. Unpublishing is only possible
within 72 hours of publish and only when nothing depends on the version.
