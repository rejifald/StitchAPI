// Bundle-size budget gate for the `stitchapi` core entry.
//
// "Pay only for what you import" is a stated principle; this makes it an enforced
// gate. We measure the TREE-SHAKEN cost of importing from `stitchapi` — what a
// downstream bundler actually emits — minified + gzipped, and fail if any scenario
// exceeds its budget.
//
// Why re-bundle instead of `ls lib/index.mjs`? tsup code-splits shared engine code
// into chunks that several subpath entries import, so the raw entry file is only
// part of the cost and those chunks carry bytes other entries use. Re-bundling each
// scenario with esbuild + tree-shaking reproduces what a consumer's bundler ships —
// the same method bundlephobia uses. The numbers quoted in the READMEs and docs come
// from here; keep them in sync (see memory: core-zero-deps-bundle-size).
//
// What the root scenarios count is what a CODE-SPLITTING bundler (Vite, Rollup, webpack,
// esbuild `--splitting`) ships up front. The library reaches two modules through a lazy
// `import()` — the cache engine (`import('./cache')`, only for a stitch with a `cache`
// block) and the OTLP exporter (`import('./otlp')`, only when `STITCH_EXPORT=otlp` is set) —
// and a splitting bundler emits each as an async chunk that downloads on first use. This
// script re-bundles WITHOUT splitting, and esbuild then inlines every `import()` it can
// resolve, so left alone the gate would charge every consumer for code most never load
// (#709: ~3 KB gzip of cache engine in both root scenarios). Each root scenario therefore
// names those chunks in `defer`, they stay external to it, and each chunk is gated as its
// own scenario. The deferral is checked, not assumed: see `assertDeferred`.
//
// Budgets are a deliberate ceiling. Raising one is a conscious act: edit the number
// below and justify it in the PR. Prefer trimming the entry, or moving a new
// capability behind its own subpath import, over bumping the budget.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, gzipSync } from 'node:zlib';

// esbuild ships as CommonJS; load it through createRequire so this stays robust
// regardless of ESM/CJS interop.
const require = createRequire(import.meta.url);
const esbuild = require('esbuild');

const libDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'lib');

const KB = 1024;

// Each scenario is a real import a consumer writes. `budget` is the min+gzip ceiling.
//
// Budgets raised for 1.0.0-rc.1 (21.5→22.0 / 17.5→17.75 KB): the engine gained
// resource-safety code that lives on the core path and cannot move to a subpath —
// the caller's AbortSignal now interrupts retry/reconnect backoff and throttle waits
// (instead of sleeping out the full delay), the in-memory store opportunistically
// sweeps expired keys, and the throttle reclaims idle per-key/host state. The growth
// (~0.3 KB gzip) buys leak-freedom under long uptime and prompt cancellation; the
// headroom (~0.4 / ~0.3 KB) is deliberately kept tight so the gate stays meaningful.
//
// Budgets raised for 1.0.0-rc.2 (22.0→22.25 / 17.75→18.0 KB): the shape-only,
// BigInt-safe drift snapshot baselines and the secret-query-key registry (now exported
// for custom trace sinks) both sit on the core path; they push the entry to ~22.04 /
// ~17.78 KB gzip. The +0.25 KB step restores the same tight headroom (~0.2 KB) the
// gate is meant to keep.
//
// Budgets raised for `.inspect()` — ADR 0016 (22.25→22.65 / 18.0→18.30 KB): the
// never-throwing raw-body + drift-findings probe is baked into the core path by design
// (ADR 0016 Decision 6 — it reuses 0015's diff/findings, so it ships always, opt-in by
// call, and cannot move to a subpath). The retainRaw/bypassCache run flags, the
// `Inspection` wrapper consumer, and the contract-violation raw-pinning add ~0.19 / ~0.12
// KB gzip (entry ~22.44 / stitch ~18.12). The step restores the same tight ~0.2 KB
// headroom the gate is meant to hold.
//
// Budgets raised for adapter capabilities + the upload-progress teaching note — ADR 0005
// Decision 9 addendum (22.65→22.95 / 18.30→18.55 KB): the built-in adapters now declare a
// `capabilities` descriptor (a positive `supports` list) and the engine emits one `info`
// event when a call asks for upload progress a transport whose `supports` omits it can't
// give (turning a silent dead bar into a teaching note). Both sit on the core path — the
// check is in `execute` and the default `fetch` adapter carries the descriptor — so neither
// can move to a subpath. They add ~0.10 / ~0.04 KB gzip (entry ~22.74 / stitch ~18.34). The
// step restores the same tight ~0.2 KB headroom the gate is meant to hold.
//
// Budgets raised for core composition primitives + the API meta-contract sweep
// (22.95→23.35 / 18.55→18.80 KB): two waves of intentional, already-merged work
// landed on the core path since #362. (1) Composition gained parallel all/any/race
// with auto-cancellation (#368), linked() replacing pipe() as a run scope
// (#369/#370), and variadic argument lists (#371) — core-entry surface, so it lifts
// the whole entry more than `import { stitch }`, which tree-shakes it away. (2) The
// meta-contract sweep (#352, P3–P20) renamed/de-suffixed public fields and co-emits
// the old names as @deprecated runtime aliases (key→keyOf;
// value→data on result envelopes; *Ms duration de-suffixing) — shared code on
// stitch's own path. Together they reach ~23.13 / ~18.61 KB gzip (+~0.39 / +~0.27
// since #362). Neither wave can move to a subpath — composition and the renamed
// result/throttle/circuit surfaces are the core API. The step restores the same
// tight ~0.2 KB headroom the gate is meant to hold.
//
// Budgets raised for the idempotency-misuse nudges + the OTLP-name alignment (23.35→23.55 /
// 18.80→19.0 KB; measured 23.32 / 18.80). Stacking on the wave above, two more things land on the core
// path and can't move to a subpath: (1) two construction-time `idempotency` nudges in
// `makeStitch` — on a read (the key is write-only, so it's silently dropped — almost always a
// missing `method: 'POST'`) and on a random key with no `retry` (it only dedupes the call's own
// retries), both silenced by `idempotency.warn = false`; and (2) the run-identity rename to the
// OTel span names (`runId`→`spanId`, `parentId`→`parentSpanId`, CONTRACT.md P22), whose longer
// public property names are emitted verbatim on every `start` event / trace ctx and can't be
// minified. The step restores the same tight ~0.2 KB headroom the gate is meant to hold.
//
// Budgets raised for the `.inspect()` redaction option + the enhanced result object (23.55→23.95 /
// 19.0→19.45 KB; measured 23.77 / 19.25). Two more ADR-0016 deferrals land on the core path and
// can't move to a subpath — both attach to the core Stitch surface: (1) ADR 0018 adds an opt-in
// `redact` to `.inspect()` (a `redactSecretsDeep` deep-clone scrubber reusing the shared secret-key
// denylist, wired at the `.inspect()` assembly site); and (2) ADR 0019 adds `.report()` returning
// `RunReport<T>` — the `source` discriminator on `Inspection`, plus `attempts`/`timing`/`config`/
// `cache` diagnostics drained off the existing event spine (no new engine events). `.report()` is a
// method on every stitch, so it lifts `import { stitch }` as much as the whole entry — it can't
// tree-shake away. The step restores the same tight ~0.2 KB headroom the gate is meant to hold.
//
// Budgets raised for array drift summarization — ADR 0017 (23.95→24.20 / 19.45→19.70 KB; measured
// 23.99 / 19.48). `classifyDiff` swaps its first-wins `change|path` dedup for group-then-summarize:
// array groups are kept and branched on `detail` homogeneity (homogeneous → one `all N elements: …`
// summary with a concrete-index `sample`; heterogeneous → one finding per distinct detail variant).
// This fixes a real correctness gap — first-wins silently dropped a second, genuinely-different drift
// at the same collapsed `[]` path — so it isn't optional and sits in the shared drift/classify layer
// that feeds both the `drift` event and `Inspection.findings`; it can't move to a subpath. It adds
// ~0.04 / ~0.03 KB gzip. The step restores the same tight ~0.2 KB headroom the gate is meant to hold.
//
// Budgets raised for the cross-origin-redirect credential-leak fix (24.20→24.80 / 19.70→20.00 KB;
// measured 24.60 / 19.80). SECURITY (HIGH): auth strategies put credentials in CUSTOM request
// headers (`apiKey` → `x-api-key`; `awsSigV4` → `authorization` + `x-amz-*`). undici (and axios's
// follow-redirects) strip `authorization`/`cookie` on a cross-origin redirect but NOT custom
// headers, so those keys leaked to a redirect target on another origin (open-redirect / compromised
// endpoint) — a "capability, not a credential" break. The fix makes `fetchAdapter` follow redirects
// itself (`redirect: 'manual'` + a bounded manual-follow loop) and, on a cross-origin hop, drop
// every non-CORS-safelisted request header (auth/cookie/custom); `axiosAdapter` does the same via a
// `beforeRedirect` hook. Both share one tiny origin-check + header-strip helper. This sits on the
// hot request path (fetchAdapter is the default transport, so it lifts `import { stitch }` as much
// as the whole entry) and is browser-safe (no node:*), so it cannot move to a subpath. It adds ~0.43
// / ~0.28 KB gzip. The step restores the same tight ~0.2 KB headroom the gate is meant to hold. The
// cost buys closing a HIGH credential-exfiltration hole — a deliberate trade the maintainer signs off
// on by merging (see PR body for the exact before/after/Δ).
// Budgets raised for the P0 `__config` redaction (24.80→24.90 / 20.00→20.10 KB; measured 24.83 /
// 20.02). CONTRACT.md P0 says the public `__config` is plain JSON data, and it was not: endpoint
// thunks, `transform`, `hooks`, the `paginate`/`retry`/`throttle`/`idempotency`/`cache` derivation
// fns and a live `TraceSink` all rode onto it. That is an exfil-at-rest hole (ADR 0002 §4/§6 — a
// public config view carrying live author closures) and a silent serialisation bug (a function
// vanishes on `JSON.stringify`, corrupting every trace / report / `mcp` view of the stitch), so the
// `stripFns` + `omit` pass is not optional. It sits in `redactConfig`, which every `makeStitch` call
// runs, so it lifts `import { stitch }` as much as the whole entry and cannot move to a subpath.
// The redaction itself is ~0.03 / ~0.02 KB over the OLD ceiling — the branch had been measuring
// against a merge base from six days earlier and `main` had grown underneath it; the `trace` slot
// added last costs 0.00 KB gzip. This is a MINIMUM step (0.07 / 0.08 KB headroom), not the ~0.2 KB
// this gate usually restores: the overflow is small and the maintainer chose the smallest deliberate
// bump that clears it (see PR #477 for the measured before/after).
// Budgets raised for the config-surface shorthands (24.90→25.10 / 20.10→20.25 KB; measured 24.99 /
// 20.14). CONTRACT.md P7/P12/P13/P15 buy authoring ergonomics with hot-path bytes: `circuit:[f,c]`,
// the single-fragment `extends`, the `cache.methods`/`vary` list widening and the `inspect(i,true)`
// probe boolean all normalise in `compose`/`makeStitch`, which every stitch runs — there is no
// subpath to move them behind, and the alternative is not "smaller" but "the shorthand does not
// exist". Measured against a `main` that had grown to 24.81 / 20.01 underneath this branch: the
// slice is +0.15 / +0.11, of which the `cache` list widening is +0.03 / +0.02 (it was declared in
// the types but never performed — `methods: 'POST'` threw). Headroom lands at 0.11 / 0.11, the same
// tight step #477 took, not a restoration of the ~0.2 KB the gate usually holds (see PR #524 for
// the measured before/after at each ref).
// Whole entry 25.10→25.15 KB for the atomic `auth` extends slot. The overflow is literally ONE byte
// (25703 vs a 25702 B ceiling): #485's apiKey cookie arm landed at 25.08 KB, leaving 0.02 KB, and
// this fix spends it. It cannot move behind a subpath — it is a merge rule in `compose`, which every
// stitch runs — and it is not optional: without it `deepMerge` splices a child strategy's `apply`
// onto an inherited strategy's `refresh`/`scheme`, so a child `bearer` answered a 401 by running an
// inherited oauth2's token request. This is a MINIMUM step (0.05 KB / ~49 B headroom), deliberately
// NOT the ~0.2 KB the gate usually restores: ADR 0021 moves the whole auth surface behind
// `stitchapi/auth`, which drops this entry to ~22.7 KB and takes the budget down with it. Until that
// lands the entry is full, and this tight ceiling is the intended signal.
// Whole entry 25.15→22.90 KB — a DROP, not a raise. ADR 0021 moved the auth surface (the five
// strategy factories + the four secret resolvers) off the root barrel onto `stitchapi/auth`, so
// `export *` no longer reaches oauth2's token cache or cookieSession's login state machine:
// measured 22.69 KB, down 2.41 from 25.10. `import { stitch }` is unchanged at 20.17 (the barrel
// was already tree-shaken there — the split makes that a module-graph fact rather than a
// tree-shaking outcome, and buys back the headroom the two PRs above spent). The advertised figure
// moves ~25 → ~23 kB. The new third scenario budgets the subpath itself: pay for the whole auth
// surface only if you `export *` from it; a real call site imports one strategy (`bearer` + `env`
// is 0.39 KB gzip, `oauth2` + `env` 3.22 KB).
// `import { stitch }` 20.25→20.30 KB for the shared urlencoded walker. Measured 20.27 against a
// `main` at 20.23 — the slice is +0.04, and `main` had only 0.02 KB of headroom left, so this
// overflows by 0.02. The bytes are ADR 0005 Decision 6 finally applied to the `form` arm: the query
// string and a `wire.body: 'form'` body now share ONE flattener (`flattenParams`), where the form
// arm previously did its own top-level `String(v)` pass and turned a nested object into
// `[object Object]` on the wire. It cannot move behind a subpath — `buildQuery` runs on every
// request the engine assembles, and the nested `wire.multipart` fold runs in `compose`, which every
// stitch runs. The alternative is not "smaller" but "a form body silently corrupts nested data".
// `buildQuery` was rewritten to concatenate instead of map+join to pay part of it back (−0.02 KB
// minified, 0.00 gzip). Whole entry is unchanged at 22.86 (0.04 left) and needs no bump. This is a
// MINIMUM step (0.03 KB headroom), matching #477/#524's tight ceilings rather than restoring the
// ~0.2 KB this gate usually holds.
// Budgets raised for ADR 0022 — response classification becomes one decision (22.90→23.30 /
// 20.30→20.70 KB; measured 23.14 / 20.55 against a `main` at 22.85 / 20.27, so the whole ADR is
// +0.29 / +0.28). The engine used to decide what a response WAS in two places at two times: a status
// check inside the attempt loop that could retry or throw but never saw the body, and a surface's
// `interpret` that saw the body but ran after the loop had finished. Neither could see what the
// other saw, and `httpSurface` — the surface almost every stitch uses — had no interpretation of its
// own at all, which is why its policy had nowhere to live and became a flat root `acceptStatus`.
//
// What the bytes buy, all of it on the core path and none of it movable behind a subpath (the
// attempt loop runs on every request):
//   • `httpFailure` / `httpInterpret` / `interpretOf` — the verdict as named, composable functions
//     instead of two unnamed engine branches, with an omitted `kind` resolving to `httpSurface` so
//     the engine holds no default of its own;
//   • `interpret` moved INSIDE the attempt loop, plus the routing that keeps `circuit` tracking
//     transport health rather than the surface's verdict;
//   • the `SurfaceOutcome` retry arm (#529) — a surface that read the body can ask for another
//     attempt, sharing the `retry.attempts` budget;
//   • `verdict.flag` — its three-state read and the `info` drift finding an inert flag emits.
//
// The split between `httpFailure` (the verdict) and `httpInterpret` (that, then the http surface's
// own "body is the value") is load-bearing, not cosmetic: a shared function that also asserted
// `data: res.body` would impose a response format on `download` (`{ blob, filename }`) and `llm`
// (the provider's parsed completion), forcing every composing surface to build a success value and
// immediately discard it. Headroom lands at 0.16 / 0.15 — the tight step #477/#524 took, not the
// ~0.2 KB this gate usually restores.
//
// Budgets raised for the store-backed throttle's cold-start burst fix — ADR 0023 Decision 2
// (23.30→23.50 / 20.70→20.90 KB; measured 23.31 / 20.72 against a `main` at 23.28 / 20.69, so the
// fix itself is +0.03 / +0.03). The distributed limiter granted every already-elapsed slot the
// moment it was claimed, so a process joining mid-window drained the window's unclaimed slots in
// one tick — a burst that scaled with the window length rather than the declared rate ('120/m'
// granted five concurrent calls at one instant where '2/s', the same 500ms spacing, granted two).
// The bytes are one `Math.max` over a per-key `nextGrantAt` cursor and its assignment, making each
// grant `max(now, cursor, slot)`.
//
// It cannot move behind a subpath: `createStoreThrottle` is reached from `stitch()` whenever a
// `store` is configured, so it is on the core path by construction — the same reason the rc.1
// raise above cites for the throttle's idle-state reclamation.
//
// Headroom lands at 0.19 / 0.18 — the ~0.2 KB this gate usually restores, not the tight step
// #477/#524 took. `main` had run down to 0.02 / 0.007, which is why a +0.03 KB fix tripped the gate
// at all; the step is sized to the headroom the gate is meant to hold rather than to this change,
// so the next small core-path fix is not gated on a budget PR of its own.
// Budgets raised for ADR 0024 — the fleet-wide GCRA cell (23.50→23.70 / 20.90→21.10 KB; measured
// 23.52 / 20.95, so the capability is +0.24 / +0.26 against a `main` at 23.28 / 20.69). ADR 0023
// closed the cold-start burst with a PER-PROCESS pacing cursor and recorded what that could not
// buy: a stale slot paces nobody, so N workers sharing a store still emit at N× the declared rate
// until the slots catch up. This is the primitive that closes it — `StitchStore.reserve`, one
// atomic read-compute-write over a shared cursor, implemented by `memoryStore`, `@stitchapi/redis`
// (Lua) and `@stitchapi/deno-kv` (compare-and-set).
//
// What the bytes buy, on the core path because `memoryStore` is the DEFAULT store:
//   • `memoryStore.reserve` — the reference cell, and the one every in-process test paces on;
//   • the second pacing path in `createStoreThrottle`, selected when the backend has the verb;
//   • `vaultView` forwarding it only when the backend really has it, so a seam's namespaced view
//     reports the backend's true capability instead of making every store look GCRA-capable.
//
// It cannot move behind a subpath: this is the throttle, which `stitch()` reaches whenever a
// `store` is configured, and the fallback has to stay reachable from the same call site for a
// backend that cannot offer a cell (Cloudflare KV is eventually consistent — no atomic
// read-compute-write to build one from). Nor can the two pacing paths share their wait/sleep
// tail: factoring it into one async helper MEASURED WORSE (+0.06 KB, the closure and its extra
// promise costing more than the duplicated four lines), so the repetition stays on purpose.
//
// The conventional 0.2 KB step rather than a minimum one — this is a new capability with a new
// store verb behind it, not a fix squeezing past a ceiling, and #620 had just restored the same
// step. Headroom lands at 0.17 / 0.15.
//
// The ADVERTISED figure moves with it: the whole entry crosses a rounding boundary at 23.53 KB, so
// every site quoting it goes ~23 → ~24 kB (`import { stitch }` stays ~21). Eight sites, propagated
// under the `bundle-advertised-size` drift tether — both READMEs, the installation and principles
// pages, the home-page metrics component, and the docs' own source blurb. Recorded here because
// this is the number the project advertises, and a budget raise that quietly left the docs
// claiming the old one would be the exact drift that tether exists to catch.
// Budgets raised for ADR 0025 — fleet-wide `concurrency` by lease (23.70→24.10 / 21.10→21.50 KB;
// measured 23.91 / 21.32, so the capability is +0.38 / +0.37 against a `main` at 23.53 / 20.95).
// ADR 0024 made the RATE fleet-wide and left the concurrency cap per-process, so `concurrency: 10`
// across eight workers was a fleet cap of eighty. Closing it needs leases rather than a counter: a
// slot is held for an unknown interval by a specific holder, and a holder that crashes never
// decrements, so a shared counter decays toward zero instead of failing safe.
//
// What the bytes buy, all on the core path because `memoryStore` is the DEFAULT store:
//   • `memoryStore.lease` / `release` — the reference semaphore, and what every in-process test
//     runs against;
//   • the lease-acquire loop in `createStoreThrottle` (poll with full jitter — there is no
//     cross-process handoff to park on) plus per-key token tracking so `release` frees a slot the
//     caller actually holds;
//   • `vaultView` forwarding the pair only when the backend has both.
//
// Trimming came first and got some of it back: holding the semaphore in its own `Map<string,
// Map<string, number>>` rather than serialising a token→expiry record through the shared `data`
// keyspace removed a helper and two `Object.fromEntries` round-trips, worth 0.07 KB measured
// (0.29 → 0.22 over). It cannot move behind a subpath — this is the throttle, reached from
// `stitch()` whenever a `store` is configured, and the per-process fallback has to stay reachable
// from the same call site for a backend that cannot lease atomically.
//
// The conventional ~0.2 KB step, sized so headroom lands at 0.19 / 0.18. The advertised rounded kB
// are UNCHANGED at 24 / 21 this time — 23.91 still rounds to 24 — so no README or docs figure
// moves; verified against the `bundle-advertised-size` tether rather than assumed, which is the
// mistake the ADR 0024 raise made.
//
// `import { stitch }` raised for the coalescer's unhandled-rejection guard — #670 (21.50→21.55 KB;
// measured 21.51 = 22026 B against a `main` at 22015 B, so the fix is +11 B). A cached stitch whose
// vendor fails, with no concurrent follower, rejected the coalescer's shared promise with nobody
// attached to it: a handled failure (`.safe()` returning `ok: false`) killed the process under
// Node's default `--unhandled-rejections=throw`. The bytes are one terminal `.catch`, attached
// where that promise is created.
//
// It cannot move behind a subpath: the coalescer is reached from `stitch()` whenever `cache` is
// configured, and it is the fix for a crash, not a capability that could be opted into. There is no
// cheaper spelling — resolving a sentinel instead of rejecting would be smaller and would remove
// the hazard outright, but it would throw away the rejection channel #653 wants to hand to
// followers. Dropping the leader claim's unread `promise` field was measured too: 3 B, which pays
// for none of this and is a public type change on `stitchapi/cache`, so it is not taken here.
//
// A MINIMUM step, not the ~0.2 KB this gate usually restores — matching #477/#524/#485: this is a
// fix squeezing past a full ceiling, not a new capability, and `main` had run down to 1 byte.
// Headroom lands at 41 B here and 14 B on the whole entry (unchanged at 24.10), so the next
// core-path byte trips this gate again; sizing that step is the maintainer's call, not a bug fix's.
//
// The ADVERTISED figure moves, and NOT because of this change: 21.5 KB is both the budget and a
// rounding boundary (22016 B), and `main` measured 22015 B — one byte below both. Any core-path
// byte at all takes `import { stitch }` from ~21 → ~22 kB. Nine figures across the six sites under
// the `bundle-advertised-size` tether — both READMEs, the installation and principles pages, the
// home-page metrics component, and the docs' source blurb — propagated by hand and verified with
// the tether. (The core README's "~21 kB brotli" moves with them and is more accurate for it: the
// whole entry's brotli is 21.6 KB, which rounds to 22, not 21.)
// `stitchapi — whole entry` raised for the abort-reason fix — #674 (24.10→24.15 KB; measured
// 24.10 = 24681 B against a `main` at 24677 B, so the fix is +4 B). A caller's `abort(reason)`
// came back as a minted `Error('aborted')` whenever the abort landed in a retry-backoff sleep,
// and a mid-flight abort still emitted a `retry` progress event (and fired onRetry) before dying
// there — a phantom retry for a deliberately cancelled call. The bytes are the attempt-loop
// guard that rethrows on an aborted caller signal instead of entering the retry path.
//
// The reason-preserving rejection itself is minified-SMALLER (−102 B on the entry, −98 B on
// `import { stitch }`): `sleep`, the engine's abort paths and `withTimeout`'s link now share one
// `abortReason` where each carried a private copy. gzip still charges for the dedup (+14 B on
// `import { stitch }`) — the deleted copies were near-free backreferences — but collapsing three
// hand-copies, one of which had already drifted, IS the fix, so the dedup stays.
//
// It cannot move behind a subpath: this is `sleep` and the attempt loop — the resilience chain
// `stitch()` IS — on the core path by construction.
//
// A MINIMUM step again, the #676 shape (matching #477/#524/#485): a fix squeezing past a ceiling
// `main` had run down to 1.4 B of, not a new capability. Headroom lands at 49 B. `import
// { stitch }` is NOT raised — it measures 22053 B against its 22067 B budget and still fits, with
// 14 B to spare, so the next core-path byte trips that one and sizing its step stays the
// maintainer's call. The advertised rounded kB are UNCHANGED (24 / 22, and the entry's 21.64 KB
// brotli still rounds to the ~22 the core README quotes), verified with the
// `bundle-advertised-size` tether rather than assumed.
// Budgets raised for the first-class QUERY method — issue #462 part 1 (24.15→24.25 /
// 21.55→21.70 KB; measured 24720 / 22115 B against a `main` at 24681 / 22053 B, so the whole
// change is +39 / +62 BYTES). After #674 `main` held 49 B on the entry and 14 B on
// `import { stitch }`, so both ceilings were full in the literal sense and the next core-path
// change of any size was going to pay for the raise. This is that change.
//
// What the bytes buy: one named `isSafeMethod` predicate (RFC 9110 §9.2.1's safe set plus QUERY)
// replacing the inline `=== 'GET' || === 'HEAD'` in `applyIdempotency` and in the construction
// nudge that mirrors it, so a QUERY — a READ that carries a request body — stops being stamped
// with an `Idempotency-Key`; plus the QUERY exemption from the 301/302 downgrade-to-GET, which
// draft-ietf-httpbis-safe-method-w-body requires by name. None of it can move behind a subpath:
// `applyIdempotency` is in `buildRequest`, the nudge is in `makeStitch`, and `fetchAdapter` is the
// default transport, so all three run for every stitch.
//
// A MINIMUM step — ~0.11 KB of headroom each (112 B / 106 B), not the ~0.2 KB this gate usually
// restores for a capability. The change is 62 bytes and both ceilings were full; keeping them
// tight keeps the signal, exactly as #477/#524/#485 did. The entry is raised despite not being
// over (it measured 9.6 B under 24.15): a ceiling with ten bytes of room is a tripwire rather than
// a gate, and this restores it to one meaningful step of room.
//
// The ADVERTISED figures do NOT move: 22115 B is 21.60 KB and 24720 B is 24.14 KB, so the rounded
// pair stays 22 / 24. `import { stitch }` crossed its ~21 → ~22 boundary earlier, with #676, and
// this change lands on the far side of it — the eight-site propagation the first revision of this
// PR proposed had already happened by the time it landed. Verified with the
// `bundle-advertised-size` tether, not assumed.
// Budgets raised for the token grammars' encode direction (24.25→24.80 / 21.70→22.00 KB; measured
// 24.59 / 21.82 against a `main` at 24.18 / 21.62, so the capability is +0.41 / +0.20). The three
// house grammars became `parse`/`format` namespace pairs (`duration`, `size`, `rate`, replacing
// `parseDuration`/`parseBytes`/`parseRate` — CONTRACT.md §6). Making them public gave them callers
// who need to WRITE a token, not only read one, and every such caller would otherwise hand-roll an
// encoder — the drift the export exists to prevent, running backwards.
//
// The bytes are the encoder itself: `formatScaled` (the shared largest-exact-and-readable unit
// walk), `decimals`, and the three `format` bodies with their unit tables. It cannot move behind a
// subpath without splitting a pair that only makes sense together — `duration.parse` on the root
// and `duration.format` on a subpath is the API this change exists to stop being.
//
// Two thirds of the naive cost was recovered rather than budgeted for, both measured, not assumed:
//   • the internals call the plain `parseDuration`/`parseBytes`/`parseRate` functions and the
//     public `duration`/`size`/`rate` objects are a thin facade over them, so a consumer's bundle
//     is not routed through the namespace and the encoder can shake out (auth 5.44→5.22, back to
//     ITS baseline and inside the unchanged 5.35 ceiling; `import { stitch }` 21.94→21.82);
//   • each `format`'s unit table lives INSIDE the function. At module scope the minifier merges
//     adjacent tables into one `var` statement, where the parse-side lookup being live pinned the
//     encoder's table for every consumer of `stitch`. Deriving one table from the other with
//     `Object.fromEntries` measured worse still, for the same reason.
//
// What is left on the `import { stitch }` path is ~0.1 KB: `formatDuration` is referenced by the
// `duration` facade object, whose other half (`parse`) is live on that path, and esbuild will not
// split an object literal to drop the dead half. Shaking it would mean not shipping the pair as an
// object, which is the shape of the API. Recorded because it is a real cost of the namespace form,
// not an oversight — a consumer who never formats a duration still carries the formatter.
//
// The ADVERTISED whole-entry figure MOVES: 25183 B is 24.59 KB, which rounds to 25 where `main`'s
// 24.18 rounded to 24, so every site quoting it goes ~24 → ~25 kB. Six sites under the
// `bundle-advertised-size` tether — both READMEs, the installation and principles pages, the
// home-page metrics component, and the docs' own source blurb. `import { stitch }` is unchanged at
// 22 (21.82 rounds the same way 21.62 did). Verified against the tether rather than assumed.
//
// The conventional ~0.2 KB step, not a minimum one: this is a new capability on the public
// surface, not a fix squeezing past a ceiling. Headroom lands at 0.21 / 0.18.
// Whole entry 24.80→21.45 / `import { stitch }` 22.00→18.65 KB — a DROP, not a raise, and a change
// to what the two root scenarios COUNT (#871/#872 and #709; measured 20.93 / 18.14 against a `main`
// at 24.62 / 21.83). The OTLP pipeline was rewritten into the ADR 0017 D6 span tree: +0.63 KB on
// both scenarios, which put them 0.45 / 0.46 KB over. It moved to `stitchapi/otlp` instead of the
// budget moving: the root barrel no longer exports `otlp`, and the only edge from the core path is
// the lazy `import('./otlp')` behind `STITCH_EXPORT=otlp` (stitch.ts), which tsup's esm splitting
// keeps in its own chunk.
//
// Both root scenarios take `defer: ['otlp', 'cache']` for the reason in the header: this gate
// re-bundles WITHOUT code splitting, and esbuild then INLINES every `import()` it can resolve. The
// OTLP edge on its own left the root scenarios at 25.51 / 22.80 KB, worse than before the move (the
// chunk's bytes plus the loader), and the cache edge (`import('./cache')` in the engine's
// `ensureCache`, and in `seam.invalidate()`) had always been inlined the same way — ~3 KB gzip of
// cache engine in a figure whose tsup config says `import { stitch }` never pulls it (#709). Both
// are reached only by a stitch with a `cache` block (or a call to `seam.invalidate()`) and by the
// `STITCH_EXPORT=otlp` toggle, so a splitting bundler (Vite, Rollup, webpack, esbuild
// `--splitting`) ships each as an async file that downloads on first use, and that is what the
// deferred scenarios measure. Neither chunk is hidden: each is its own scenario below with its own
// ceiling. Measured without any deferral the same build is ~26 / ~23 KB, which is what a
// bundler that does NOT split dynamic imports ships (everything, eagerly).
//
// The ADVERTISED figures move: 20.93 rounds to 21 and 18.14 to 18, so every site quoting them goes
// ~25 → ~21 and ~22 → ~18 kB — the six sites under the `bundle-advertised-size` tether. They state
// what `import { stitch }` ships UP FRONT; cache and OTLP load lazily on first use.
//
// The measured figures include what review of this PR added to the core path: the process-wide
// registries that make the CJS entries agree (#898: `processWide`, a shape-checked `Set`/`Map` slot
// per registry, about +0.1 KB) and the bounded, warn-once `STITCH_EXPORT=otlp` loader in stitch.ts
// (about +0.1 KB). Neither can move to a subpath: the first is read by every scrubber and the
// engine, the second IS the lazy edge. `stitchapi/auth` carries `processWide` too (it registers
// `apiKey` query names) and is the one scenario held to `main`'s ceiling, 5.35 KB, with 18 B left:
// every registry reads through a function, never a module-level call, so an entry that merely
// imports a module (`auth` imports `resilience` for two helpers) does not carry the registry.
//
// Headroom is 0.52 / 0.51 KB on purpose, not the ~0.2 KB this gate usually restores. The reset
// frees ~3 KB of room, and the PRs queued behind this one each need a few bytes of core path:
// #891 ~+0.12, #892 ~+0.10, #895 ~+0.04, #897 ~+0.03 (~0.29 KB together). Sizing the ceiling at
// the measured value + 0.5 KB lets all four land without a budget PR of their own and still leaves
// ~0.2 KB, the headroom the gate is meant to hold, once they have. Both ceilings sit below
// `main`'s (24.80 / 22.00): nothing here is a raise.
// Budgets raised for cancelling and waiting (21.45→21.50 / 18.65→18.70 / auth 5.35→5.40 KB;
// measured 21.50 / 18.69 / 5.39 against 21.34 / 18.56 / 5.32). Three things on the core path: the
// lease poll ends with its call and a rejected acquire holds nothing (#693), a finished `sleep`
// takes its abort listener with it, and a delay past `setTimeout`'s ceiling is waited out in steps
// instead of firing at once. The last two live in `util`, which `stitchapi/auth` reaches too.
// A MINIMUM step (under 10 B each), trimmed first.
// Raised again for `Retry-After` (#689; 21.50→21.70 / 18.70→18.85 / auth 5.40→5.55 KB; measured
// 21.66 / 18.83 / 5.53). The parser is core path and `auth` bundles it: only the three HTTP-date
// spellings reach `Date.parse`, asctime is read as UTC and an RFC 850 year is resolved against the
// clock. Trimmed first; the step is the measured value rounded up to the next 0.05 KB.
//
// The ADVERTISED whole-entry figure MOVES with these two: 22170 B is 21.65 KB, which rounds to 22
// where 21.34 rounded to 21, so every site quoting it goes ~21 → ~22 kB. `import { stitch }` stays
// at 19. Verified with the `bundle-advertised-size` tether.
//
// Budgets raised for a wait on auth or on the store that ends with its call (21.70→21.80 /
// 18.85→18.95 KB; measured 21.69 / 18.87 against 21.65 / 18.83). The throttle's race against the
// caller's signal and `timeout.total` is now one helper, `within`, that `auth.apply`, `auth.refresh`,
// the breaker's phase and the cache lookup go through too, so the step is mostly the call sites.
// Trimmed first (it began at 21.72 / 18.90). The step leaves about 0.1 KB on purpose: a change that
// lands beside this one adds about 0.02 KB to both. The advertised figures stay at ~22 / ~19 kB.
//
// Budgets raised for one redaction rule in every output (21.80→23.65 / 18.95→20.70 / auth 5.55→5.80
// / otlp 3.30→3.80 KB; measured 23.53 / 20.58 / 5.73 / 3.69 against 21.73 / 18.92 / 5.53 / 3.23). All
// of it runs on the core path: the engine scrubs a message where it builds the event, and
// `import { stitch }` holds the console and JSONL sinks. By ablation on that import, in gzip bytes:
// the pass that takes the request's own secret values out of an error message (headers, URL, params,
// body, in each spelling) is ~540, the rule and the types a drift finding names ~310,
// userinfo with an apostrophe in it ~70, JSON and form text inside a
// payload ~60, one-line output ~45, a numeric secret ~35, a URL encoded inside a URL ~35, a secret
// path param ~35 and its copy in `input.params` ~20; the rest is the longer name list and the call
// sites. Trimmed first: the fixed header list folded into the name rule,
// one walker serves the sinks and `__config`, and nested URLs are decoded where they were matched in
// every encoded spelling. `auth` and `otlp` bundle `scrubUrl` and the name rule, and
// `otlp` refuses a redirect. About 0.1 KB of
// headroom each.
//
// The ADVERTISED figures MOVE with these: the whole entry rounds to 24 and `import { stitch }` to 21,
// so every site quoting ~22 / ~19 kB follows.
// `advertised: true` means the READMEs/docs quote this scenario's rounded gzip kB — see the
// `--json` note below for why that flag, not the row's presence, drives the drift tether.
// `defer` names lazy subpath chunks the scenario treats as deferred (an async chunk in a
// code-splitting bundler) rather than inlined — see the note above.
const SCENARIOS = [
    {
        name: 'stitchapi — whole entry',
        code: `export * from './index.mjs';`,
        budget: 23.65 * KB,
        advertised: true,
        defer: ['otlp', 'cache'],
    },
    {
        name: 'import { stitch }',
        code: `export { stitch } from './index.mjs';`,
        budget: 20.7 * KB,
        advertised: true,
        defer: ['otlp', 'cache'],
    },
    {
        name: 'stitchapi/auth — whole surface',
        code: `export * from './auth.mjs';`,
        budget: 5.8 * KB,
    },
    // The lazy chunks the root scenarios defer. Each is gated as the whole subpath, which is what
    // you pay if you `export *` from it; the root scenarios above are what you pay before either loads.
    //
    // `otlp`: the whole sink + serializer + exporter, paid only if you import it (or set
    // `STITCH_EXPORT=otlp`). Measured 3.17 KB as a new scenario (it had no `main`
    // ceiling to stay under; the span details frozen for GA — method set, status description,
    // `OTEL_INSTRUMENTATION_HTTP_KNOWN_METHODS`, the warn-once export — are most of its growth).
    {
        name: 'stitchapi/otlp — whole surface',
        code: `export * from './otlp.mjs';`,
        budget: 3.8 * KB,
    },
    // `cache`: the whole cache engine (key derivation, the in-flight coalescer, the controller), paid only by a
    // stitch with a `cache` block, `seam.invalidate()`, or an explicit `stitchapi/cache` import. This is the
    // row #709 asked for: the cost the root scenarios used to carry inlined, now visible and
    // ceilinged instead of absorbed. Measured 3.44 KB (the fingerprinter registry is process-wide
    // now, #898), 0.2 KB of headroom.
    //
    // Raised for aborting a shared call (#705; 3.65→3.90 KB; measured 3.87 against 3.46). The run now
    // outlives the caller that started it: it has a signal of its own, and finishes, caches and
    // settles for the callers still waiting. The mechanism sits here to keep it off the root
    // scenarios, which stay at 21.65 / 18.83 KB. A MINIMUM step: 0.03 KB of headroom.
    {
        name: 'stitchapi/cache — whole surface',
        code: `export * from './cache.mjs';`,
        budget: 3.9 * KB,
    },
];

// A deferral is a claim about the build, so check it rather than trust a name. `*/<name>.mjs` is a
// glob over import specifiers, and it fails in two silent directions:
//   • a deferred name nothing imports lazily any more (the chunk was renamed, or the lazy edge
//     went static or was removed) leaves a `defer` that defers nothing, and the scenario quietly
//     measures the inlined build again;
//   • a STATIC import of a deferred module (`import { x } from './cache.mjs'`) is left as an import
//     statement, so its bytes drop out of the measurement instead of being counted — the one way a
//     deferral can make the gate report a number LOWER than a consumer ships.
// So every external the output keeps must be a builtin or a `dynamic-import` of exactly
// `./<name>.mjs` for a name in `defer`, and every name in `defer` must appear at least once.
function assertDeferred(metafile, defer, scenario) {
    const deferred = new Map(defer.map((name) => [`./${name}.mjs`, 0]));
    for (const output of Object.values(metafile.outputs)) {
        for (const edge of output.imports) {
            if (!edge.external) continue;
            if (deferred.has(edge.path)) {
                if (edge.kind !== 'dynamic-import') {
                    throw new Error(
                        `${scenario}: "${edge.path}" is deferred but imported as ${edge.kind}. A static ` +
                            `edge cannot be deferred; its bytes would be dropped from the measurement.`,
                    );
                }
                deferred.set(edge.path, deferred.get(edge.path) + 1);
            } else if (/\.mjs$/.test(edge.path)) {
                throw new Error(
                    `${scenario}: "${edge.path}" stayed external but is not in \`defer\`; the \`*/<name>.mjs\` ` +
                        `glob matched more than the chunk it was written for.`,
                );
            }
        }
    }
    for (const [path, count] of deferred) {
        if (count === 0) {
            throw new Error(
                `${scenario}: \`defer\` names "${path}" but the build has no lazy import of it; ` +
                    `remove it, or the gate is measuring an inlined build while claiming a deferred one.`,
            );
        }
    }
}

function measure(code, defer = [], scenario = 'scenario') {
    const result = esbuild.buildSync({
        stdin: {
            contents: code,
            resolveDir: libDir,
            sourcefile: 'entry.mjs',
            loader: 'js',
        },
        bundle: true,
        minify: true,
        format: 'esm',
        treeShaking: true,
        platform: 'neutral',
        // Node builtins, in BOTH spellings — the package has zero deps, so builtins are
        // the only thing that is ever external and the root entry stays browser-safe.
        //
        // The bare forms are not belt-and-braces: they are the ones that actually match.
        // The source writes the prefix (`src/registry.ts` imports `node:fs`/`node:path`/
        // `node:url`) but tsup STRIPS it, so `lib/` emits `from"fs"`, `require("path")`.
        // Across the shipped files the only surviving `node:` string is inside
        // `process?.getBuiltinModule?.("node:fs")` — a runtime lookup no bundler resolves.
        // `node:*` alone therefore matched NOTHING here: measuring a builtin-using entry
        // (`stitchapi/registry`) failed outright with `Could not resolve "fs"`, and a bare
        // `fs` left non-external can be shadowed by a stray `node_modules/fs` and silently
        // inlined into the measurement. The prefixed forms are kept so this keeps working
        // if the build is ever changed to preserve `node:` (the better fix for shadowing).
        //
        // A builtin the list misses fails loudly rather than measuring something wrong —
        // extend it when the artifacts start reaching for a new one.
        //
        // A scenario's `defer` chunks are external too: `*/<name>.mjs` matches the lazy
        // `import('./<name>.mjs')` inside the build, which this no-splitting bundle would otherwise
        // inline. See the `defer` note on SCENARIOS.
        external: [
            'node:*',
            'fs',
            'fs/promises',
            'path',
            'url',
            'http',
            ...defer.map((name) => `*/${name}.mjs`),
        ],
        write: false,
        logLevel: 'silent',
        metafile: true,
    });
    assertDeferred(result.metafile, defer, scenario);
    const out = result.outputFiles[0].contents;
    return {
        min: out.length,
        gzip: gzipSync(out, { level: 9 }).length,
        brotli: brotliCompressSync(out).length,
    };
}

const kb = (bytes) => `${(bytes / KB).toFixed(2)} KB`;

if (!existsSync(resolve(libDir, 'index.mjs'))) {
    console.error(
        '✗ lib/index.mjs not found — run `pnpm build` first (or use `pnpm size`).',
    );
    process.exit(1);
}

const rows = SCENARIOS.map((s) => {
    const m = measure(s.code, s.defer, s.name);
    return { ...s, ...m, over: m.gzip > s.budget };
});

const failed = rows.some((r) => r.over);

if (process.argv.includes('--json')) {
    console.log(
        JSON.stringify(
            // `kb` is the *advertised* figure: the rounded gzip kB the READMEs/docs
            // quote (`~NN kB`). Emitting it here lets the yakir `bundle-advertised-size`
            // tether read the measured set straight from this output (it greps `"kb"`),
            // instead of re-deriving the rounding. See yakir.json.
            //
            // ONLY the scenarios the docs actually quote carry `kb` — the tether greps every `"kb"`
            // in this output and compares the set against the doc sites, so emitting one for a
            // scenario no README mentions (the `stitchapi/auth` subpath) would inject a number the
            // doc sites can never match and fail the tether. Budget it here, advertise it nowhere.
            rows.map(
                ({ name, min, gzip, brotli, budget, over, advertised }) => ({
                    name,
                    min,
                    gzip,
                    brotli,
                    ...(advertised ? { kb: Math.round(gzip / KB) } : {}),
                    budget,
                    over,
                }),
            ),
            null,
            2,
        ),
    );
} else {
    const col = (s, w) => String(s).padStart(w);
    console.log('\n  Core bundle budget — tree-shaken, min+gzip\n');
    console.log(
        '  ' +
            'scenario'.padEnd(32) +
            col('minified', 11) +
            col('gzip', 11) +
            col('brotli', 11) +
            col('budget', 11) +
            '   status',
    );
    console.log('  ' + '─'.repeat(89));
    for (const r of rows) {
        const headroom = r.over
            ? `OVER by ${kb(r.gzip - r.budget)}`
            : `${kb(r.budget - r.gzip)} left`;
        console.log(
            '  ' +
                r.name.padEnd(32) +
                col(kb(r.min), 11) +
                col(kb(r.gzip), 11) +
                col(kb(r.brotli), 11) +
                col(kb(r.budget), 11) +
                `   ${r.over ? '✗' : '✓'} ${headroom}`,
        );
    }
    console.log('');
}

if (failed) {
    console.error(
        '✗ Bundle budget exceeded.\n' +
            '  Trim the entry, or move the new capability behind its own subpath import\n' +
            '  (like cache / graphql / sse). If the growth is genuinely necessary, raise\n' +
            '  the budget in packages/core/scripts/bundle-size.mjs and say why in the PR —\n' +
            '  the budget is the gate, so bumping it must be deliberate.\n',
    );
    process.exit(1);
}

// Keep --json output pure (it is consumed by yakir's `bundle-advertised-size`
// tether); the human-readable confirmation is only for the table view.
if (!process.argv.includes('--json')) {
    console.log('✓ Core entry within budget.\n');
}
