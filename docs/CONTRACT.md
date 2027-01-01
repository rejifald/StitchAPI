# StitchAPI API Meta-Contract

> **Status:** Living normative document. Adopted 2026-06-29.
> **Scope:** every consumer-facing contract in the published surface — `stitchapi`
> core + its subpaths (`/serve`, `/mcp`, `/registry`, `/testing`, `/fingerprint`, `/http-error`)
> and every `@stitchapi/*` package.
> **Relationship to ADRs:** this governs **field- and shape-level** conventions
> (naming, typing, shorthand, envelopes). It **complements** and does not supersede
> [ADR 0012](adr/0012-integration-symbol-naming.md), which governs cross-package
> **symbol** naming; ADR 0012 rules are referenced, not restated. Enforced by
> [`scripts/check-contract.mjs`](../scripts/check-contract.mjs) (a ratchet, see
> [§7](#7-enforcement)).

This contract exists so the public API reads as **one coherent thing**: a consumer
who has learned one corner of StitchAPI can predict the rest. It turns patterns that
already exist locally in the core (`retry: 3`, `timeout: '5s'`, `cache: '1m'`) into
global law, and pins the cross-cutting vocabulary so the same word never means two
things.

The rules are **normative** (MUST / SHOULD / MUST NOT). The migration they mandated
is **done**: the 2026-07-08 hard-break sweep
([§6](#6-migration-record-2026-07-08-hard-break-sweep)) applied every rename and
cleared the enforcement baseline, including the one pre-existing match the
same-day P24 addition found and initially baselined rather than fixed — now
converted too (§6, §7). Rule sections keep their worked examples as _Resolved_
history so the reasoning survives the renames.

---

## 0. Resolved decisions

Five forks were decided by the maintainer; the rules below assume them.

| #   | Decision                   | Resolution                                                                                                                                                                                                                                                                                                                                                                                                                        | Drives                                                        |
| --- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| D1  | Success-payload field name | **`data`** (align with axios / React Query / SWR / RTK Query, which every hook package wraps; `SafeResult` already uses it). Stream increments keep **`chunk`**; the Standard-Schema validation layer keeps spec-mandated **`value`/`issues`**.                                                                                                                                                                                   | [P5](#p5--one-success-field-one-failure-field)                |
| D2  | Cap-word convention        | **Bare nouns, no `max-` prefix**, for **count** caps (`attempts`, `entries`, `pages`, `failures`, `concurrency`). `max-` is retained only where it bounds a continuous **magnitude** and a bare noun would be ambiguous (a delay ceiling).                                                                                                                                                                                        | [P4](#p4--one-cap-vocabulary)                                 |
| D3  | Duration style             | **ms is the one house unit; drop the `Ms` suffix _everywhere_** (input and emitted; the unit lives in JSDoc). Consumer-authored durations additionally accept **`number \| string`** (`'5s'` or raw ms) via one `duration.parse`.                                                                                                                                                                                                 | [P17](#p17--one-canonical-duration-form)                      |
| D4  | Home of the contract       | **This `CONTRACT.md` (living doc) + an enforcement lint** in the verify gate.                                                                                                                                                                                                                                                                                                                                                     | [§7](#7-enforcement)                                          |
| D5  | Pre-GA break policy        | **Alias-free hard breaks are maintainer-sanctioned before 1.0 GA** (exercised once — the 2026-07-08 sweep, few adopters, every prior `@deprecated` shim deleted). From 1.0 GA, every rename/narrowing/removal requires a deprecation cycle and lands in a major, except on a surface listed in the member table of [P26](#p26--an-experimental-tier-sits-outside-the-freeze), which changes in a minor with no deprecation cycle. | [P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel) |

---

## 1. The serialization gate (the load-bearing invariant)

**P0 · `__config` round-trips as JSON; sugar is the only non-serializable layer.**

This is the existing contract that everything else hangs off
([`types.ts` `RedactedStitchConfig`](../packages/core/src/types.ts), ADR 0005
Decision 11). It is restated first because every shorthand and envelope rule below
must preserve it.

- The public, redacted `__config` a stitch/seam exposes — read by `diagram`, `mcp`,
  `cli`, `config-summary`, and `export --openapi` — **MUST be plain JSON-serializable
  data**: no functions, no live handles, no sugar forms.
- Every scalar/boolean/string **shorthand MUST be normalized** to its canonical
  envelope field by `compose()` **before it reaches `__config`** (a `retry: 3` is
  `{ attempts: 3 }` on `__config`, never `3`).
- Every **function-valued field is sugar** and lives **off** `__config` (on the
  non-enumerable `__rawConfig`), exactly as `auth` / `store` / `adapter` / the live
  `Surface` already do. This explicitly includes the key-derivation functions
  ([`keyOf`](#p6--key-is-a-string-keyof-is-a-function)) — they are sugar, not a
  blessed `__config` exception.
- Literal **secret values** are scrubbed on the way to `__config` as well, because every reader
  above echoes it as safe to show: a string `url` / `baseUrl` / `path` — absolute, relative,
  protocol-relative or templated — loses its userinfo and secret query values (RFC 6570
  `{param}` slots preserved: the scrub is textual, never a `new URL` round-trip), and a secret
  header value in `headers` reads `[REDACTED]` (#873). The data stays plain JSON; the engine
  sends the real values from `__rawConfig`, and so does any reader that needs the real thing
  rather than a display (`seam.invalidate`'s cache id). `__config` is a snapshot taken when the
  stitch is built: `secrets.register` applies to it only if called before.
- **One exemption, and only one:** the schema slots `input` / `output` hold Standard
  Schema validators, whose `validate` sits at depth 2. They are **not** sugar —
  `export --openapi` reads them off `__config` to build its parameter and response
  shapes, and unlike a `retry` envelope a schema is not reconstructible from a
  function-stripped husk. They are therefore kept whole, and a `__config` carrying
  them does **not** survive `JSON.stringify` unchanged; every other slot does. The
  exemption is a named fact (`carriesSchema` in
  [`config-anatomy.ts`](../packages/core/src/config-anatomy.ts)), not a gap, and
  [`contract-p0.spec.ts`](../packages/core/test/contract-p0.spec.ts) pins it in both
  directions: the validators survive, and nothing else does. Widening it means marking
  another slot `carriesSchema` — a deliberate edit, reviewed as a contract change.

> **Why first:** the program of adding shorthands (P12–P15) is safe **only** because
> normalization keeps `__config` stable. A shorthand that leaked its scalar form onto
> `__config` would break introspection. P0 is the budget the rest of the contract
> spends.

---

## 2. Naming — short, one word, one meaning

### P1 · One word, one concept, one value-space

A public field or symbol **MUST** be the shortest unambiguous token for its concept
(prefer one word), and that token **MUST** denote exactly one concept and one
value-space across the entire surface.

_Resolved (2026-07 sweep):_ the key-derivation functions in `IdempotencyOptions` /
`CacheOptions` are **`keyOf`** ([P6](#p6--key-is-a-string-keyof-is-a-function)), so
`key` is a string everywhere; the GraphQL document string moved off `query` to
**`document`**, leaving `query` to mean URL params only; `retry.on` and `throttle.on`
share one shape and one meaning — the statuses that trigger that envelope's capability
(`StatusMatch`, [P7](#p7--status-classification-parity)); `bodyKind` is gone — the
2026-08-01 sweep renamed the last holdout, on the CLI-internal `from-curl` parser type
(`ParsedRequest`), so `bodyType` is the one spelling everywhere, published or internal.

### P2 · Don't reuse one word for genuinely different concepts — rename one

When two fields legitimately mean **different** things, they **MUST NOT** share a
name even if each is individually defensible; rename one so a reader never has to know
they differ.

_Canonical case (applied in the 2026-07 sweep):_ `scope` was a **pool** axis
(`'stitch'|'host'`) in `ThrottleOptions` and a **tenancy** axis in the cache and auth
envelopes. Three concepts now carry three words: **`throttle.pool`** (where the
limiter's counter is pooled), **`cache.scope`** (`'principal'|'app'` — whose responses
a cached entry may be served to), and **`tenancy`** on
`OAuth2Options`/`CookieSessionOptions` (whose credential a token/session is). (Renames,
**not** an assertion that they were one concept.)

_Second case:_ `backoff` was a **curve policy** (`'expo'|'expo-jitter'|'fixed'`) in
`RetryOptions` and a flat **duration** (`number | string`) in `ReconnectOptions` — one token,
two value-spaces, and both accept strings, so `backoff: 'expo'` and `backoff: '1s'` were
indistinguishable by shape. → **`reconnect.backoff` is renamed to `delay`**, leaving `backoff`
to mean "the curve policy" everywhere.

### P3 · One suffix system

A type's role **MUST** be predictable from its suffix:

| Role                        | Suffix            | MUST NOT use                              |
| --------------------------- | ----------------- | ----------------------------------------- |
| Consumer-input envelope     | `*Options`        | `*Config`, `*Opts`, `*Info`, `*Params`    |
| Produced / read-back shape  | `*Result`         | `*Return`, `*Response`, `*State`, `*Info` |
| Duck-typed foreign contract | `*Like` (or none) | —                                         |

`*Options` **MUST NOT** appear on a returned value.
_Resolved (2026-07 sweep):_ `CacheConfig`→`CacheOptions`, `OAuth2Opts`→`OAuth2Options`,
`CookieSessionOpts`→`CookieSessionOptions`, `McpServerInfo`→`McpServerOptions`,
`LlmConfig`→`LlmOptions`, `SignV4Params`→`SignV4Options`,
`AuthFailureInfo`→`AuthFailureResult`, `StitchQueryState`→`StitchQueryResult`,
`UseStitchReturn`→`UseStitchResult`.
_Carve-outs:_ `StitchConfig`/`ResolvedStitchConfig`/`RedactedStitchConfig`/`SeamConfig`
keep `*Config` as the one well-known top-level authoring type family — the thing you
literally call `stitch(config)` with, plus the **resolved** view the engine hands a seam and
the **redacted** view a trace sink sees; the ban targets the **sibling capability bags**.
(`ResolvedStitchConfig` was missing from this list until 2026-09, while its twin
`RedactedStitchConfig` was named. The exemption was real and the lint held it all along; it
was the citation here that was short one symbol.) `OpenApiInfo`
mirrors the OpenAPI spec's `InfoObject` (P18). **`StitchQueryOptions`** keeps its name
**and** its flat `queryKey`/`queryFn` fields as a deliberate
[P22](#p22--a-standards-interop-contract-uses-the-standards-field-names)-style mirror
of TanStack's own `queryOptions()` vocabulary — it is the object you hand `useQuery`,
so it speaks TanStack, not house (hoisted into `query-core`, re-exported by all five
bindings).

### P4 · One cap vocabulary

Per **D2**, a **count** upper-bound is a **bare plural noun** — `attempts`, `entries`,
`pages`, `failures`, `concurrency` — never `max`-prefixed, never `*Threshold`, never a
bare `max`. A **magnitude** ceiling (a delay) MAY keep `max` when a bare noun would be
ambiguous. Plural **`attempts`** = a running total; singular **`attempt`** = the
current index.

_Resolved (2026-07 sweep):_ the caps this rule called out are bare plural nouns —
`ReconnectOptions.maxAttempts`→`attempts`, `CacheOptions.maxEntries`→`entries`,
`CircuitOptions.failureThreshold`→`failures` (landed with the P17 `CircuitOptions`
overhaul), `paginate.max`→`pages`, `deno-kv maxIncrRetries`→`retry.attempts`
(see [§6](#6-migration-record-2026-07-08-hard-break-sweep)).

The 2026-07-31 audit found one more the sweep had missed and it is now fixed too:
`LlmOptions.maxTokens` / `LlmRequest.maxTokens` (the `stitchapi/llm` subpath)
→ **`tokens`**. It was **not** sheltered by
[P22](#p22--a-standards-interop-contract-uses-the-standards-field-names), which is where
the first reading of it went wrong: `LlmRequest` is the house-**normalised** shape, and
each provider's `buildBody` emits the vendor's `max_tokens` separately, at the wire. A
standard's field name is owed to the standard's own message, not to the house type that
feeds it.

A `max*` spelling survives legitimately only on **resolved internals** — the reconnect
policy in `engine.ts`, the local `maxEntries` in `cache.ts`, the `failureThreshold` local
in `resilience.ts` — which name a computed value, never a field a consumer writes. That
split is the rule's boundary: P4 governs the **authoring** surface.

Enforced by lint **R10** (§7), and that same split is what makes the check high-precision
without type info: it scans the consumer-input envelope family only (`*Options` plus the
blessed `*Config` types — R6's filter), so the blessed resolved internals sit outside it **by
name** rather than on a hand-kept skip list. `*Threshold` is flagged outright, having no
carve-out to check against. A `max` cap — bare or prefixed, since the sweep record above fixed
both — is flagged unless it is on the rule's allow-list of **verified magnitude ceilings**,
which is three entries today: `BackoffOptions.max` (a delay), `ServeBodyOptions.max` and
`ShellBufferOptions.max` (byte caps). Each carries its one-line reason, so a new `max` forces a
written magnitude-or-count judgement rather than passing by resemblance to those three.

Note what the allow-list does **not** contain: the `chars` caps. A count of UTF-16 code units
is a **count**, so `trace.body.chars` and `stream.buffer.chars` are bare nouns and never a
`max` — the same reading that makes them the marked, string-free side of
[P25](#p25--one-canonical-size-form). Only the **byte** caps are magnitudes.

---

## 3. Typing — predictable and consistent

### P5 · One success field, one failure field

Per **D1**, every StitchAPI **runtime** result/event envelope **MUST** expose its
success payload as **`data`** and its failure payload as **`error`**.

- Streaming increments keep **`chunk`** (`StitchEvent.delta.chunk`) — `data` is the
  terminal/aggregated payload, `chunk` is an increment.
- The **Standard-Schema validation layer** (`ValidationResult` / `StandardResult`)
  keeps **`value`** / **`issues`** — that is the external Standard-Schema spec, not
  ours to rename.
- `value` **MUST NOT** be overloaded for non-payload tokens (this is why
  `SchemaFingerprint.value` became `token`).

_Resolved (2026-07 sweep):_ success is `data` on every runtime envelope that had
drifted to `value` — `Inspection`, `StitchEvent.result`, `SurfaceOutcome`, `CacheHit`;
`SchemaFingerprint.value`→`token`. _(2026-08-01:)_ `ApiKeyOptions.value`→**`secret`** —
the credential field rode the reserved word too (the shape is inlined into `apiKey`'s
emitted `.d.ts`, so it is published surface; OpenAPI's `apiKey` scheme carries no
credential field, so no mirror was owed).

### P6 · `key` is a string; `keyOf` is a function

A field named **`key` MUST be a string** identifier/namespace. A key-**derivation**
function **MUST** be named **`keyOf`** (a `(input) => string`) and **MUST NOT** be
called `key`.

_Resolved (2026-07 sweep):_ the two derivation functions are `keyOf` —
`IdempotencyOptions.keyOf` and `CacheOptions.keyOf`, both `(input) => string`. The only
surviving `key` on the surface is `CircuitOptions.key?: string` (a store namespace), which
is what this rule mandates; `StitchStore.get/set/increment(key)` are likewise correct.

### P7 · Status-classification parity

Any field that answers "does this HTTP status match?" **MUST** share one shape — the
exported **`StatusMatch`** (`number | number[] | ((status: number) => boolean)`). Any
list-shaped field whose single-value case is common **MUST** accept **`T | T[]`** and
normalize internally.

_Resolved (2026-07 sweep):_ `verdict.accept`, `retry.on`, `throttle.on`, and auth
`refreshOn` all take `StatusMatch` (so `verdict: { accept: 404 }` is legal); `DriftOptions.ignore`
and `cache.vary` accept `string | string[]`, matching `DriftOptions.severity`'s
existing `'warn' ≡ ['warn']` widening.

### P8 · Same concept → same default across packages

A field reused across packages **MUST** carry the same default, or the divergence
**MUST** be reconciled deliberately and documented — never left as a silent inversion.

_Documented divergences (deliberate, per this rule's own clause):_ `lifecycle`
defaults **`true`** in `@stitchapi/pino` (log lines are cheap and level-filtered) but
**`false`** in `@stitchapi/sentry` (breadcrumbs/events cost quota); `tenancy` defaults
**`'app'`** in `OAuth2Options` (a client-credentials token belongs to the application)
but **`'principal'`** in `CookieSessionOptions` (sessions are per-user; fails closed);
`keyPrefix` defaults **`'stitch:'`** in `@stitchapi/react-native` (AsyncStorage is
app-shared, the prefix namespaces it) but empty in the dedicated-namespace KV stores.
Each divergence is stated in the field's JSDoc with a cross-link to its counterpart.

### P9 · Unique-by-shape exported types

An exported type identifier **MUST** denote one structural contract across all
packages. A genuinely per-framework shape **MUST** be framework-qualified
(`SolidStitchStore` vs `SvelteStitchStore`, ADR 0012 rule 6); a shared shape **MUST**
be hoisted into `query-core`/`core` and re-exported.

_Resolved (2026-07 sweep):_ the per-framework query stores are framework-qualified
(`SolidStitchStore` nests `.state`, `SvelteStitchStore` is a `Readable` — genuinely
incompatible); the per-request host seam is ecosystem-qualified (`ExpressRequestSeam` /
`ElysiaRequestSeam` / `FastifyRequestSeam` / `NestRequestSeam`, extending hono's
`HonoRequestSeam`); the host adapters' error duck-type is `StitchErrorLike`
(`Error & { status? }`), one structural contract across all six hosts, so bare
`StitchError` is core's class only.

_Blessed tiers and identities (P9-clean by design):_ `StitchLike` is two deliberate,
**compatible** tiers, not a clash — the RICH canonical
`(input?) => StitchCallResult<T>` (awaitable + streamable) lives in
`@stitchapi/query-core` and is re-exported by the five TanStack-family bindings; the
stream-less adapters (swr / rtk-query / vercel-ai) use an intentional MINIMAL
await-only `(input?) => PromiseLike<T>` — they never call `.stream()`. A real stitch
satisfies both tiers. `StreamableStitchLike` is rtk-query's streaming tier of the same
family; swr's `QueryOutput`/`QueryInput` inference helpers are also surfaced by
vercel-ai. `StreamStitchSseOptions` / `StitchErrorOptions` are intentionally **identical** per host
adapter — and `StreamStitchSseOptions` is identical _by construction_: all six hosts now
derive it from core's one `SseEmitOptions` (five `extends` it, nest aliases it), rather
than each declaring a shape that merely happens to match. Nest was the exception until it
was folded in; its two extras (a frame `index` on `delta.data`, a function form of
`delta.event`) were lifted INTO the shared envelope so every host gained them;
`StitchEventSource` is core-owned and re-exported verbatim, and so are `StitchErrorOptions`
and `StitchErrorLike` (`stitchapi/http-error`).

### P10 · Error-class taxonomy parity

Every thrown error type (`StitchError`, `RateLimitError`, and per-package re-exports)
**MUST** guarantee the same field set (`status?`, `attempts`, `body?`, `url?`, and a
stable discriminator) so a consumer can branch on any thrown error uniformly.

Parity is achieved by **inheritance, not duplication**: `StitchError` is the root, and
every other thrown class **MUST** extend it rather than re-declare its fields. A new
class adds only what is genuinely its own (`RateLimitError` adds `retryAfter` and
`response`) and **MUST** keep `name` as its own discriminator — that is what a consumer
branches on once the instance is gone (rtk-query stores a plain object).

While the instance is alive, "is this a stitch failure?" is core's **`isStitchError(err)`**
(root export), never `err.name === 'StitchError'` (a subclass keeps its own `name`, so that
check misses `RateLimitError`) and never `instanceof` alone (a second copy of `stitchapi` — the
CJS build loaded beside the ESM one, or two installed versions — has its own class). Every
`@stitchapi/*` host's `stitchError.is` runs it. The guard reads the
**`Symbol.for('stitchapi.error')` brand** that `StitchError`'s constructor sets
(non-enumerable, so a spread or a JSON copy does not carry it). That key is a **frozen
cross-version contract key**: its spelling never changes and every future copy of the class
sets it, because an older copy's guard has to keep recognising a newer copy's errors. The core
guard stays strict (a lookalike that only borrows `name` is rejected); the hosts add a
fail-safe `name` check (`StitchError` / `RateLimitError`) on top, since for them a missed
error is a leaked message and over-recognising only redacts more.

The guaranteed field set is the _property_ view on the live instance. The **JSON** view —
what `JSON.stringify(err)` and a logger that serialises through it emit, via `toJSON` — is a
deliberate subset, a `StitchErrorResult` (a `RateLimitErrorResult` for the subclass; the
produced-shape suffix of [P3](#p3--one-suffix-system)): `{ name, message, status?, attempts,
url? }` with URL credentials scrubbed from `message` and `url`, and **no `body`** (nor the
subclass's `response`, nor `cause`) — those are unredacted upstream data, read off the
instance on purpose. Absent optional keys are absent from the JSON, not `undefined`.

Two consequences the surface **MUST** hold to:

- `SafeResult.error` is typed `StitchError`, so `.safe()` **MUST NOT** downgrade a
  subclass to the base. `await` and `.safe()` hand back the _same_ instance; no field is
  reachable only through `.cause`.
- Because the arms overlap, any `instanceof` chain — in this repo or in a doc example —
  **MUST** test the subclass first. `engine.ts`'s `errEvt` and the delegate-backoff docs
  are the reference spellings.

_History:_ `RateLimitError` was a sibling of `StitchError` until rc.8, with the field set
copied by hand. `.safe()` downgraded it (dropping `body`, burying the instance on
`.cause`) and every dispatch site carried a two-arm `instanceof` check; both went away
with the subclass.

### P11 · Async/sync signature parity

The same verb **MUST** keep the same sync/async shape across every surface and adapter.
A `close()` is `() => Promise<void>` everywhere; a verb is not sync in one driver and
async in another.

_Resolved (2026-07 sweep):_ `DenoKvLike.close` keeps Deno's synchronous spelling (it
is a P18 mirror); the house store `denoKvStore()` wraps it, so `StitchStore.close()`
is `() => Promise<void>` everywhere.

---

## 4. Shorthands & envelopes (the preferred authoring model)

> The maintainer's model: **every capability is a config object (an envelope), and an
> envelope with one dominant field also accepts that field's scalar as shorthand.** > `retry`/`timeout`/`cache` proved it; since the 2026-07 sweep the whole surface
> follows. Every shorthand normalizes to the canonical field per **P0**.

### P12 · Envelope + scalar shorthand

Every capability **MUST** be expressible as a config object. An envelope whose
meaningful surface is a **single dominant field MUST** also accept that field's scalar
at its `StitchConfig` slot. All slots below are shipped — the 2026-07 sweep added the
last four scalars and the `AtLeastOne<…>` object forms
([P20](#p20--no-empty-object-config-enable-with-defaults-is-a-scalar)):

| Slot         | Envelope           | Scalar accepted               | Shorthand              |
| ------------ | ------------------ | ----------------------------- | ---------------------- |
| `retry`      | `RetryOptions`     | `number` (attempts)           | `retry: 3`             |
| `timeout`    | `TimeoutOptions`   | `number \| string` (duration) | `timeout: '5s'`        |
| `cache`      | `CacheOptions`     | `number \| string` (ttl)      | `cache: '1m'`          |
| `stream`     | `StreamOptions`    | `StreamDecode`                | `stream: 'ndjson'`     |
| `multipart`  | `MultipartOptions` | `MultipartNesting`            | `multipart: 'dot'`     |
| `sse`        | `SseOptions`       | `boolean`                     | `sse: true`            |
| `.inspect()` | `InspectOptions`   | `boolean`                     | `inspect(input, true)` |

### P13 · Boolean toggle means enable-with-defaults

A capability whose primary act is an on-switch **MUST** accept **`boolean | Options`**,
where `true` = enable-with-documented-defaults; it **MUST NOT** require an object
literal merely to switch on.

_Applied:_ `idempotency?: boolean | AtLeastOne<IdempotencyOptions>` and
`inspect(input, true)`; `sse.reconnect: true` set the precedent. (Rate-limit
delegation is a `throttle` mode since the P14 fold, not its own toggle.)

### P14 · Multi-field envelopes are named, exported, and MAY shorthand their dominant field

A config sub-object with more than one field **MUST** be a named, exported `*Options`
interface (never an anonymous inline shape), so it can be imported, extended, and
referenced. A multi-field envelope **MAY** still offer a scalar shorthand for an
**unambiguously dominant** field (this is **not** the single-field collapse of P12).

_Resolved (2026-07 sweep):_ the anonymous `paginate` shape is the named, exported
`PaginateOptions`. The anonymous `rateLimit` — a near-synonym of `throttle` — was
**folded into the `throttle` envelope** (`delegate` / `on` are throttle modes) and the
top-level key removed, collapsing two keys into one and turning the buried "delegate
makes throttle inert" interaction into a within-envelope rule.
_Allowed example:_ `throttle?: string | AtLeastOne<ThrottleOptions>` where
`'2/s' ≡ { rate: '2/s' }` — `rate` dominates although `concurrency` also exists (so
this is a P14 dominant-field shorthand, not a P12 collapse).

### P15 · Required fields are deliberate and get a named/positional shorthand — not silent defaults

An `*Options` envelope **SHOULD** be `{}`-constructible (every field optional with a
documented default). Where a field is **required by design** because a silent default
is a footgun, it **MUST** stay required and the envelope **MUST** offer a scalar/
positional shorthand naming the required value(s).

**The test — does a correct default exist?** A field is required-by-design only when
**no** default can be correct for it. Where one value serves the common case, the field
**SHOULD** take that value as a documented default and stay optional: assisting the caller
who does not yet know what to set is the point of shipping a default, and a knob they must
fill before anything runs is friction charged to everyone to serve the few who wanted to
tune it. Where a default would be a **guess** — `paginate.next` (there is no universal way
to fetch the next page), `shell(command)`, `CacheOptions.ttl` (too long is a staleness bug
the consumer never sees) — the field stays required and gets its shorthand. Apply the test
to the field, not to the capability: an opt-in capability's _declaration_ is the decision a
reviewer must see, and the numbers tuning it usually are not. What P15 forbids throughout is
the **invisible** default — a value nobody can look up — never a printed one.

- `CacheOptions.ttl` **stays required** — its shorthand `cache: '1m'` already names it.
- ~~`CircuitOptions.failures`/`cooldown` **stay required**~~ — **re-decided 2026-09**, see
  below. Both are optional and carry documented house defaults; the positional shorthand
  `circuit: [5, '30s']` ≡ `circuit: { failures: 5, cooldown: '30s' }` is unchanged.

> This corrects the audit draft, which tried to defend `ttl`-required while attacking
> `circuit`-required. Required-with-a-named-shorthand is the **one** acceptable form of
> a non-`{}` envelope.

_Resolved — `circuit`, re-decided 2026-09 (maintainer decision, last window before the
stable tag)._ `createCircuit` used to throw when neither `failures` nor `cooldown` was set.
It now resolves them to house defaults — `failures` `5`, `cooldown` `'30s'` — kept as named
constants beside the resolution in `resilience.ts` and quoted in `CircuitOptions`' own JSDoc,
so the doc and the code have one place to disagree rather than four. Both fields stay
**optional**, the slot stays `Scalar | AtLeastOne<CircuitOptions>` (so `circuit: {}` is still
a compile error, [P20](#p20--no-empty-object-config-enable-with-defaults-is-a-scalar)), and
the tuple shorthand is untouched. **The general rule above is unchanged**; this is one slot
re-decided against it, recorded here rather than folded silently into the rule:

- What P15 actually forbids is the **invisible** default — a value nobody can find out.
  `5` / `'30s'` are stated on the field, in the reference docs, and as constants in the
  resolver. `retry.backoff.base` (100ms) has always been read the same way.
- `circuit` is **opt-in**, so the decision a reviewer must see is the **declaration** of a
  breaker, not the two numbers tuning it. The required-field mechanism was guarding the
  wrong half.
- Against that, the throw fired on a config that is complete and meaningful:
  `circuit: { key: 'shared' }` names the namespace and asks for house behaviour, and blew up
  at the **first call**, at runtime — on a resilience feature whose whole job is to not be
  the thing that fails. A breaker with industry-typical printed defaults is safer than one
  that throws before it can ever trip.
- `ttl` keeps the required treatment on the same reasoning read the other way: a cache TTL
  has **no** industry-typical value, and guessing too long is a staleness bug the consumer
  never sees.

---

## 5. Cross-cutting

### P16 · Cross-surface & cross-package parity

A concept **MUST** use the same field name, shorthand, and envelope on every surface
(`stitch` / `seam` / `pipe`) and every framework package, varying only the
framework-idiomatic verb (`use` / `create` / `inject` — and svelte's `stitchStore*`
family: `use:` is Svelte **directive syntax**, so a `useStitch` there would collide
with the language, not echo it). New config fields are added to `StitchConfig` and
**projected** (`SeamConfig = Omit<StitchConfig, …>` is the model), never re-declared
per surface. ADR 0012's `stitchQueryOptions` spelling applies to all five TanStack
adapters, not react only.

_Resolved (2026-07 sweep):_ the SSE helper is `streamStitchSse` on every host (was
also `sendStitchSse` / `stitchSse`); error-options is one `StitchErrorOptions` shape
(with `body`) everywhere (was `StitchErrorHandlerOptions` / `ToHttpExceptionOptions`);
the hook result is `UseStitchResult` (react) / `VueUseStitchResult` /
`InjectStitchResult` (angular) over query-core's shared `StitchQueryResult` — the vue one
is framework-qualified because wrapping each field in a `ComputedRef` makes it
unassignable to react's raw shape in either direction, the `SolidStitchStore` /
`SvelteStitchStore` case; `stitchQueryOptions` replaced the bare `queryOptions` in
vue/solid/svelte/angular.

_Where parity stops:_ a slot that mirrors a **framework hook** is named for that
framework, not unified across hosts — `errorHandler` on fastify (`setErrorHandler`) vs
`onError` on elysia (`.onError`). See
[P18](#p18--adapter-mirrors-keep-upstream-spelling-house-contracts-use-house-vocabulary).
Parity binds the **shape** behind such a slot, which is identical
(`boolean | AtLeastOne<StitchErrorOptions>`), not the word in front of it.

_Settled:_ the SSE frame options are **`delta`** and **`error`** on every SSE-capable
host (`express` / `fastify` / `hono` / `next` / `elysia`) — symmetric envelopes, each a
`{ data, event, … }` config that also accepts a **bare shaper function as shorthand for
`{ data }`** (`delta: (c) => c.text`, `error: (e) => e.message`). `delta` carries
`{ data, event, id }`; `error` carries `{ data, event, observe }` (`observe` sees the
real server-side failure while the client still gets the generic frame). A run ends with
`event: done` (opt out with `done: false`) or `event: stitch-error`, whose data is the
`{ status, message }` the failure reply gives; `retry` sets the reconnect delay (#868). The
name is not `error`, because an `EventSource` fires its own `error` on a lost connection.
Do **not** reintroduce the flat `data` / `event` / `id` / `errorData` / `onError`
spellings (nor the interim `payload` name).

### P17 · One canonical duration form

Per **D3**, **ms is the single house time unit** and **no duration field carries the
`Ms` suffix** — input or emitted. Every **consumer-authored** duration additionally
**MUST** accept **`number | string`** (raw ms or a token like `'5s'`/`'1m'`), parsed by
one shared `duration.parse`. Every **emitted** duration is a raw-ms `number`; its unit is
stated in its JSDoc, not its name.

**The test is the value, not the slot.** Read the widening forwards, as the one question
to ask of any position: **if it accepts a duration at all, it MUST also accept a
`string`.** A bare `number` is a violation wherever a consumer can choose the value —
there is no duration on the authoring surface that takes ms and _only_ ms.
"Consumer-authored" names **who supplies the value**, not what kind of position holds it,
so the rule reaches all four:

- a **field** on an `*Options` envelope (`timeout.total`, `cache.ttl`);
- a **positional/tuple element** of a P15 shorthand (`circuit: [5, '30s']`);
- a **parameter** of an exported function or a conformance kit's knob;
- a **value returned by a hook the consumer implements** on an extension seam
  ([P21](#p21--every-contract-has-an-extension-seam)) — a `Surface`'s `resumeRetry`, or the
  `after` on the `SurfaceOutcome` its `interpret` returns. The seam's _author_ is a consumer
  of core even though the shape is core's.

The complement pins the other half, and is just as normative: a duration **core
produces** — an emitted `StitchEvent` field, a read-back `*Result`, a resolved internal,
a value core passes _into_ a contract the consumer implements (`StitchStore.set`'s `ttl`)
— is a raw-ms `number` and **MUST NOT** grow a string arm. Nobody authors it, so a token
there would be a shape the reader must handle and the writer can never send.

**A widened type is only half the rule; the parse is the other half.** The value **MUST**
reach `duration.parse` before any arithmetic or sleep site. Widening a type without
widening its read site is _worse_ than not widening it: the token then arrives where a
number is assumed, and JS coerces rather than throws — `remaining <= '700ms'` is `false`
and `setTimeout('700ms')` fires immediately, so the wait silently collapses to ~0 with no
error anyone can see. That is the failure `SurfaceOutcome.after` shipped with until #609,
and the reason this clause names the parser rather than only the type.

**The parser is one half of a pair.** As of 2026-08-16 the grammar is exposed as a
`duration` namespace with `parse` and `format`, replacing the free `parseDuration` (the
`bytes` library's shape: one name per dimension, the direction named at the call site).
`format` is the **exact** inverse — `duration.parse(duration.format(ms)) === ms` for every
finite `ms`, never a rounded approximation — because a lossy encode could widen the value it
round-trips, and this rule's whole point is that a cap only ever moves where the author put
it. **The complement above is unchanged and `format` does not soften it:** an emitted
duration is still a raw-ms `number`. Rendering one for a CLI table, an error message, or a
config file a human will re-author is display; writing a formatted token into an emitted
field is the same violation it always was.

_Why:_ every JS-native time API (`Date.now()`, `setTimeout`, `performance.now()`) is
**already ms**, so ms is the unambiguous default and the suffix is redundant noise
everywhere. On inputs, accepting `'5s'` on top is pure ergonomic gain (and a `Ms` name
on a field that takes `'5s'` would be a lie). On outputs, one uniform de-suffixed
vocabulary beats a split convention; the JSDoc carries the unit.

_Resolved (2026-07 sweep, inputs — widened + de-suffixed):_ `RetryOptions.baseDelay`/
`maxDelay` (were `baseMs`/`maxMs`, since folded into `backoff.base`/`backoff.max` by the
P24 envelope), `CircuitOptions.cooldown` (its `halfOpenAfter` sibling was widened here
too, then **removed** in the 2026-08-04 P1 fix below — the two named one instant),
`ReconnectOptions.delay` (was `backoffMs`, de-suffixed to `backoff` and later renamed
under P2), `OAuth2Options.refreshSkew` (now `refresh.skew`), `CookieSessionOptions.ttl`,
and `conformance.store`'s `ttl` knob — all `number | string` via the one shared
`duration.parse`.
_Resolved (seam-authored, 2026-08):_ the two positions where a **`Surface`** supplies a
duration — `SurfaceOutcome.after` (#609) and `Surface.resumeRetry`'s return — take
`number | string` and are parsed at the engine's sleep site. Both were missed by the
2026-07 sweep because its checklist was end-user config, which is the scope error the
"test is the value, not the slot" clause above exists to close.
_Not widened, deliberately:_ `StitchStore.set`/`increment`'s `ttl` **parameter** stays a
raw-ms `number` — **core** calls those verbs with an already-resolved value, so it is the
complement case, not an oversight. The consumer-authored knob of the same name on
`conformance.store` is widened, which is the pair that shows the rule turns on who
supplies the value.
_Resolved (2026-07 sweep, emitted — de-suffixed):_ `StitchEvent` `waited`,
`retryAfter`, the `done` event's `elapsed` (was `ms`), `MockResponse.delay`;
`SseEvent.retry` stays (already bare; it mirrors the SSE `retry:` wire field).
_Enforced by lint **R9** (§7)_ — see [P25](#p25--one-canonical-size-form), which the same
rule and the same gate cover for the byte dimension. The naming half is **R2** (the `Ms`
suffix) and **R11** (every other unit welded onto a name), which is the pair that would
have caught the `ratePerSec` recorded below without a census.
_Unit hazard (the exception to "all JS time is ms"):_ a few fields are **seconds**
because they mirror a wire format — the HTTP `Retry-After` header (delta-seconds),
Cloudflare KV `expirationTtl`. Every StitchAPI-_authored_ duration stays ms; a field
that must speak a foreign unit converts at the adapter edge and is named with its true
unit (`MockResponse.retryAfterSeconds` — it sets the wire header) so the unit is never
silent.

_Resolved (2026-09-03, an emitted **rate** — de-suffixed):_
`BatchProgress.ratePerSec` → **`throughput`** (`@stitchapi/download`). The unit hazard
above licences a unit **in the name** only where a wire format imposes the unit; a
house-authored readout carries no such mandate, so `PerSec` was the `Ms` suffix in
another dimension — while its immediate sibling `eta` already states "in ms"
in its JSDoc rather than its name. The de-suffixed spelling could **not** be `rate`
([P2](#p2--dont-reuse-one-word-for-genuinely-different-concepts--rename-one)):
`throttle`'s `rate` is the `Rate` token grammar (`'2/s'`), a different value-space, so
this is the rename-one remedy and not a shared word. The package was still unreleased,
so it is not a [P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel) break.
_What let it through, and what now guards it:_ R9 reads the duration and size dimensions,
and a rate is neither, so no rule looked at the name — it surfaced in a by-hand census of
multi-word field names. **R11** (§7) closes that gap the same day: R2 guarded the `Ms`
spelling P17 names, and R11 guards every other unit welded onto a field name, so this
class no longer needs a census to find. The class is at zero tree-wide — the only
unit-suffixed names left are OTLP's `*Unix*` instants and the two wire-mandated seconds
fields named above, each carved out by name.

### P18 · Adapter mirrors keep upstream spelling; house contracts use house vocabulary

A duck-type that mirrors a foreign SDK **MUST** keep that SDK's spelling (so it
structurally matches). StitchAPI's **own normalized** contracts (`StitchStore`,
`RedisDriver`) **MUST** use one house vocabulary: `ttl` (ms — the house unit, no suffix
per P17; convert foreign units at the edge), **whole words — never a wire
abbreviation** (`delete` not `del`, `increment` not `incr`),
`close(): Promise<void>` (async, per P11), with one optionality per parameter (`ttl`
MUST NOT be optional on `set` but required on `increment`).

_Why whole words:_ the house verbs are the vocabulary a **consumer** implements against,
not the bytes a server parses. `DEL`/`INCR` are terse because they cross a socket
millions of times a second; a TypeScript method name is read, not transmitted. The rule
is all-or-nothing by construction — a contract that spells `delete` but keeps `incr`
teaches neither convention, and the reader has to memorize which verbs got the
abbreviation. The Redis **command** names stay verbatim wherever the code speaks Redis
(the Lua `INCR`, the `IoredisLike`/`NodeRedisLike`/`UpstashLike` mirrors' `del`) — that
is the first half of this rule doing its job, not an exception to the second.

_Extends to host-adapter hook slots._ A host adapter's option for a **framework hook**
takes **that framework's word for it**, so the option reads as the framework its user
already knows: `@stitchapi/fastify` registers via `setErrorHandler`, so its plugin option
is **`errorHandler`**; `@stitchapi/elysia` registers via `.onError`, so its option is
**`onError`**. One concept, two spellings, **deliberately** — this is the mirror clause,
not a [P16](#p16--cross-surface--cross-package-parity) parity break, and a sweep that
unifies them has removed information rather than added consistency. The _shape_ behind
both stays identical (`boolean | AtLeastOne<StitchErrorOptions>`), which is where parity
actually binds. Only these two hosts have the slot at all — express/hono/nest/next expose
standalone helpers with no options object.

_The mirror clause binds the **slot**, not the **export**._ This paragraph once added that
each of those helpers was "likewise named for its own framework" (`stitchErrorHandler` on
express/fastify, `stitchOnError` on hono/elysia). That was a description of the surface as it
stood, not a licence: the framework-hook argument covers a field a user authors _inside_ a
config object, where the surrounding option bag supplies the framework context. A named
import strips exactly that context (ADR 0012's whole premise), so it does not carry over —
and the family had drifted past any mirror reading anyway, with **four** spellings of one
mapper (`stitchError`, `stitchErrorResponse` twice, `toHttpException`), of which only
`toHttpException` even named a framework type. The exports are now one namespace,
**`stitchError`**, in all six adapters ([§6](#6-migration-record-2026-07-08-hard-break-sweep));
the `errorHandler` / `onError` **option slots** are untouched, which is this clause still
doing its job. `StitchExceptionFilter` stays a top-level class on nest — DI-registered, ADR
0012 rule 1.

### P19 · The alias obligation is scoped to the GA channel

The `@deprecated`-alias requirement binds the **general-availability** channel. On a
pre-release channel (`rc`, `beta`, `canary` — anything published under a prerelease tag),
a rename, narrowing, or removal mandated here **MAY** ship as a **hard break**: no alias,
declared under **BREAKING CHANGE** with a one-line migration in `CHANGELOG.md`. Once
**1.0 GA** ships, the obligation is in force — every such change **MUST** carry a
`@deprecated` re-export/field alias pinned by an identity test (extending ADR 0012's
precedent from symbols to fields), retired only on the next major. Widening
(`number → number | string`, P17) is non-breaking and needs no alias in either channel.

_Why the channel, not the change:_ a prerelease is the window the semver contract sets
aside for exactly this. Paying alias tax during it buys back-compat for a population that
has accepted breakage by installing an `rc`, and the aliases accumulate into a second
vocabulary the GA cut then has to delete — every one a field a reader must learn is dead.
The clean surface at 1.0 is worth more than continuity between two release candidates.

_Aliases already shipped stay._ Relaxing the rule forward does not retroactively demand
their removal — but the rule currently guards an empty set. The 2026-07 sweep
([§6](#6-migration-record-2026-07-08-hard-break-sweep)) applied every rename as a hard
break, so **no `@deprecated` member survives anywhere in `packages/*/src`**, and the only
`*Ms` names left on the surface are OTLP's `*UnixMs` instants, which P17 carves out as
timestamps rather than durations. (`keyOf` and `StatusMatch` are the canonical spellings,
not aliases.) The rule stands for the next alias that ships.

_Corollary — some contracts cannot alias at all._ Where the consumer **implements** an
interface and core **calls** it (`StitchStore`, `RedisDriver`, `Adapter`, `TraceSink`,
`AuthStrategy`), there is no `new ?? old` to read: an "alias" means typing **both**
spellings optional forever and dispatching on whichever is present, which erases the
contract the rename exists to state and lets an implementation satisfy the type while
providing neither. For these, a rename is a hard break in **any** channel — post-GA it is
a major-version change, not an aliasable one.

_Exemption — the experimental tier._ A surface in [P26](#p26--an-experimental-tier-sits-outside-the-freeze)'s
member table is outside this obligation: its renames, narrowings and removals ship as hard
breaks in a **minor** release, with a CHANGELOG line and no alias. P19 binds it from the
release that graduates it.

### P20 · No empty-object config; enable-with-defaults is a scalar

The empty object `{}` **MUST NOT** be a valid value at a config slot. Where `{}` would
carry meaning — "enable this capability with all defaults" — the capability **MUST**
express that case as a **scalar** (`true` for a toggle; the dominant field's value for a
single-field envelope, per P12) and **MUST** type its object form so the empty object is
a **compile error**: `boolean | AtLeastOne<Options>` (a toggle) or
`Scalar | AtLeastOne<Options>`. The object form is then reserved for real customization
(≥1 field); the all-defaults case is the scalar.

_Why:_ `idempotency: {}` reads as a no-op but silently **enables** idempotency with
defaults — a meaningful value hidden behind the most opaque possible spelling. `true`
says what `{}` means; rejecting `{}` removes the trap. This is the enforcement teeth for
[P13](#p13--boolean-toggle-means-enable-with-defaults) (which _offers_ `true`) — P20
also _forbids_ `{}`. It refines [P15](#p15--required-fields-are-deliberate-and-get-a-namedpositional-shorthand--not-silent-defaults):
an all-optional envelope is still internally `{}`-constructible, but at the **slot** the
all-defaults case is the scalar, not `{}`.

_Helper:_ `AtLeastOne<T>` = a value with at least one property of `T` set (`{}` matches
none of its per-key-required variants, so it is rejected).

_Resolved (2026-07 sweep):_ every capability slot is `Scalar | AtLeastOne<Options>`
(or `boolean | AtLeastOne<…>`): `stream`, `multipart`, `sse`, `throttle`,
`idempotency`, `hooks`, `input`, `retry`, `timeout`, and `circuit` (whose scalar is
the `[failures, cooldown]` tuple, P15). `{}` is a compile error at each of them; lint
**R6** keeps it that way.

### P21 · Every contract has an extension seam

No consumer-facing contract may be a closed dead end. Every capability **MUST** be
extensible **without forking core** — through a plugin interface (`Surface`, `Adapter`,
`StitchStore`, `TraceSink`, `AuthStrategy`, `Validator`/`SchemaLike`), config composition
(`extends` fragments), or a documented escape hatch. A new behaviour is added as a
**pluggable seam**, never a hard-coded branch a host cannot reach. When P20 tightens an
envelope, this rule guarantees the door stays open: there is always a way to extend.

_Why:_ strictness without an escape hatch paints consumers into a corner. The two rules
are a pair — P20 says "the envelope is exact," P21 says "but the system is open." A
capability that can only be configured the one way core shipped, with no seam to extend
it, is a contract bug.

_Existing seams (the bar a new capability must clear):_ surfaces are `Surface` plugins
(HTTP/GraphQL/SSE/shell/LLM are all the same seam); transport is a swappable `Adapter`;
state is a pluggable `StitchStore`; observability is any `TraceSink`; auth is any
`AuthStrategy`; validation is any Standard-Schema `Validator`; and every stitch composes
via `extends` fragments. A new capability that exposes none of these is the violation.

### P22 · A standards-interop contract uses the standard's field names

When one of StitchAPI's **own** contracts exists to interoperate with an external standard
— it round-trips to that standard's wire format or object model — its fields **MUST** use
that standard's names, not a house alias, even though [P18](#p18--adapter-mirrors-keep-upstream-spelling-house-contracts-use-house-vocabulary)
would otherwise let a normalized house contract pick its own vocabulary. P18's "house
vocabulary" exists for one consistent _internal_ language; it does **not** license renaming
a field whose entire job is to carry that standard's value. Match the standard's token
(house casing per our convention) so the export is an **identity mapping** with no
translation seam. As with P18, follow the standard that governs **each** layer and convert
at the edge — never blend two standards' vocabularies in one place.

**The test — is the mapping already an identity?** A contract is pinned by this rule only where
the export is field-for-field identical: rename the field and the boundary code would have to
start translating. Where the boundary **already** translates — a re-casing into the wire's own
`snake_case`, a value set that is ours rather than the standard's, members the standard does not
define — the contract in front of that translation is house vocabulary under P18, and spelling
its fields after the standard buys a resemblance no reader can rely on. `OAuth2Options` failed
this test ([P24](#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope) carve-out
(a)): `clientId`/`clientSecret` were RFC 6749's names re-cased at the form-body builder, so there
was never an identity mapping there to protect.

_Why:_ a private alias on an interop field is paid for twice — a translation step at the
boundary where it meets the standard, and a lookup for every reader who knows the standard
but not our word for it. P18 keeps duck-type mirrors **structurally** matching; P22 keeps
value-level interop contracts **nominally** matching, for the same reason.

_Canonical case:_ `RunContext` is StitchAPI's run identity, exported verbatim as
OpenTelemetry spans (ADR 0007). Its fields were `runId`/`parentId` (house aliases) →
renamed to **`spanId`/`parentSpanId`** (`traceId` already matched), so the `otlp.ts`
mapping is an identity and `parentId`'s collision with W3C's directional `parent-id` header
field is gone. The **wire** side still follows its own standard — W3C Trace Context
(`trace-id`/`parent-id`/`trace-flags`) — translated at the boundary, never blended. See
[ADR 0017 Decision 7](adr/0017-outbound-trace-context-propagation.md) and the
`concepts/run-identity` page.

_Also:_ `apiKey`'s options mirror OpenAPI's `apiKey` security scheme: the key is labelled with
**`name`** and located with **`in: 'header' | 'query' | 'cookie'`** — the same two fields in every
arm. So `stitch gen openapi` (import) and `stitch export --openapi` (export) are identity mappings
with no translation seam, and the three locations are symmetric
([P16](#p16--cross-surface--cross-package-parity)). The pre-GA sweep removed the header-only
`header` alias: **`name` is the only spelling — `apiKey({ header })` is forbidden.**

### P23 · One schema intake; foreign formats enter through one adapter

Every place that consumes a validation schema — a stitch's `input`/`output`, and the
standalone `validate`/`compile` — **MUST** accept the same `SchemaLike` union and yield the
same `ValidationResult` shape. Standalone validation is the check a stitch runs internally,
exposed — never a second, differently-shaped path (reaching into a schema's `['~standard']`
namespace is a protocol detail, not a consumer API). A format that is not already a Standard
Schema — a JSON Schema obtained at runtime — enters through **one** adapter that mints a
`SchemaLike` (`JsonSchema.adapt`); no consumer accepts a foreign format directly, and no
consumer grows a bespoke intake of its own.

_Why:_ [P21](#p21--every-contract-has-an-extension-seam) keeps the validation seam **open**
(any Standard Schema is accepted); P23 keeps it **uniform** — one intake type and one result
shape across every consumer, so what a stitch can validate and what you can validate standalone
are the same set, learned once. A per-consumer intake, or a raw foreign-format path bolted onto
a single consumer, splits that knowledge and re-introduces the casts the boundary exists to kill.
The lone adapter is the only ceremony the format genuinely needs — a JSON Schema requires a
validation engine and core ships none, so the engine is caller-supplied at `adapt` — so that step
stays visible while everything downstream of it is uniform.

_Canonical case:_ `stitch({ input, output })`, `validate(schema, value)`, and `compile(schema)`
all take `SchemaLike` and return `ValidationResult`; `JsonSchema.adapt(json, { ajv })` is the sole
bridge from JSON Schema, producing a `SchemaLike` those consumers treat identically. The standalone
`validate`/`compile` verbs replaced app-level `schema['~standard'].validate(…)`.

### P24 · A shared field-name prefix in a house contract is an envelope

**≥2 public flat fields sharing a leading-word prefix in a house-owned contract MUST** fold into
**one** envelope: a named, exported `*Options` interface (P14), typed so `{}` is a compile error
(P20), with a scalar shorthand for the dominant field where one field dominates (P12).

_Carve-outs:_

- **(a) Foreign mirrors keep the foreign shape.** A contract that exists to structurally or
  nominally match a foreign SDK, standard, or wire format (P18/P22) keeps **every** field of the
  pair — it is not house vocabulary to fold. This covers TanStack's `queryKey`/`queryFn`, the XHR
  `response*` pair on each duck-type that meets it (`responseType`/`response` on `XhrLike`,
  `responseType`/`responseText` on React Native's `RnStreamingXhr`), RTK Query's lifecycle names
  (`cacheDataLoaded`/`cacheEntryRemoved`), and Orama's own index-document schema
  (`IndexedDoc.pageUrl`/`pageTitle`, plus the `boost` and `properties` keys that address it) —
  all exempt.

    **The exemption binds the layer that meets the standard, not every layer above it**
    ([P22](#p22--a-standards-interop-contract-uses-the-standards-field-names): follow the standard
    that governs **each** layer, and convert at the edge). Where a mirror field also appears on an
    authoring surface, only the boundary contract is pinned; the authoring surface is house
    vocabulary and **MAY** fold, provided the engine converts before the value reaches the
    boundary.

    _Applied (2026-08-03), then **reversed** (2026-09-04):_ `AdapterRequest.responseType` was read
    as "the XHR/fetch-facing contract", to keep the XHR spelling permanently. That was wrong about
    which layer meets the standard, and the interface itself said so: `AdapterRequest` is
    StitchAPI's **own normalized** transport contract, the same category P18 names beside
    `StitchStore` and `RedisDriver`. The tell is in the values — `ResponseType` is
    `'json' | 'text' | 'arrayBuffer' | 'blob'`: camelCase `arrayBuffer` where XHR spells it
    `'arraybuffer'`, and no `'document'` arm. A genuine mirror would carry XHR's values. Every
    adapter already **converts at its own edge** (`xhr.responseType = 'arraybuffer'`, axios's
    `responseType: 'arraybuffer'`), which is exactly what the paragraph above asks for. So the
    field was normalized in its values, its member set and its authoring spelling — everything but
    its name. Renamed to **`AdapterRequest.response`**, matching `wire.response` (P1/P16). The
    XHR spelling survives where it belongs: on `XhrLike`/`RnStreamingXhr`, the duck-types that
    structurally meet XHR, and on `AxiosLikeConfig` for axios. The protected **pair** is whichever
    `response*` pair the duck-type actually declares — `responseType`/`response` on `XhrLike`,
    `responseType`/`responseText` on `RnStreamingXhr`. `AdapterRequest` declared neither sibling,
    so the fold the carve-out exists to prevent (`response: { type, text }`) was never live here
    either.

    _Corrected the same day — the exemption is per-field, not per-interface:_
    `AdapterRequest.arrayFormat` sat beside `responseType` and was read as sharing its shelter, on
    the strength of resemblance alone. Nothing takes an `arrayFormat`: the walker is ours
    (`util.ts`), and the values `'indices' | 'brackets' | 'repeat'` being `qs`'s vocabulary pins
    the **values**, never the field. With the authoring slot already renamed to `wire.array` by
    #591, one capability was spelled two ways across one edge for no reason a standard could
    supply → **`AdapterRequest.array`**. Chasing that one down is what exposed `responseType`
    above: the argument used to shelter `array` turned out not to hold for the field it borrowed
    it from. The lesson generalises twice over — a neighbour's carve-out is not contagious, and
    "an adapter assigns it straight through" describes a **conversion at the edge**, which is the
    thing this rule asks for, not evidence that the contract before the edge is a mirror.

    _Reversed (2026-09-14), the fourth instance of the same error — a mirror is an
    **identity mapping**, and this one was a translation:_
    `OAuth2Options.clientId`/`clientSecret`/`clientAuth` was exempted as "RFC 6749". Two things
    were wrong with that. `clientAuth` is not an RFC 6749 parameter at all — §2.3.1 describes the
    client authentication **methods** (`client_secret_post`/`client_secret_basic`) and defines no
    such request field; the nearest standardized one is RFC 7591's `token_endpoint_auth_method`.
    So the rationale covered two of the three members it claimed. More decisively, `OAuth2Options`
    is not a mirror in this document's sense: its sibling `OAuth2ClientCredentialsFlow` states the
    test in its own JSDoc — spelled "exactly as the spec spells it … so `stitch export --openapi`
    emits it as an identity mapping" — and `OAuth2Options` has none **for the members this
    carve-out covered**: `auth.ts` re-cases `clientId`/`clientSecret` into
    `client_id`/`client_secret` where it builds the token-request form body, and under
    `client.via: 'basic'` lifts them out of the body into an `Authorization` header entirely. The
    claim to check is about the **exempted group**, not the whole interface — `scope` and
    `audience` do reach the body under their own names, and
    `tokenUrl`/`headers`/`refresh`/`key`/`tenancy`/`adapter`/`params` never become body keys at
    all, but neither set was ever in front of this exemption. A
    contract that already re-cases the standard's own names is the translated house contract of
    [P18](#p18--adapter-mirrors-keep-upstream-spelling-house-contracts-use-house-vocabulary)'s
    second half, so the group was real. Folded to **`client: OAuth2ClientOptions`**
    (`{ id, secret, via }`); `tokenUrl` stays flat beside it — the endpoint is a different
    subject from the identity calling it (P1). No shorthand: `id` and `secret` are co-equal, so
    no field dominates (P12/P14), and the envelope is plain-required rather than `AtLeastOne<…>`
    because two required members already make `client: {}` a compile error — the
    [P15](#p15--required-fields-are-deliberate-and-get-a-namedpositional-shorthand--not-silent-defaults)
    reading `CacheOptions.ttl` gets. The third member landed as **`via`**, not `auth`: inside the
    envelope the obvious short spelling would have collided with `StitchConfig.auth`, which holds
    an `AuthStrategy` object — one token, two concepts, two value-spaces, and the two visibly
    nested in one call expression (`auth: oauth2({ client: { auth: 'basic' } })`).
    [P2](#p2--dont-reuse-one-word-for-genuinely-different-concepts--rename-one) forbids that
    regardless of how defensible each side is on its own, so the fold and the rename
    ship together rather than one repairing the other later.

    _Reversed (2026-09-14), the fifth instance of the same error — an IDL **parameter** name
    is not a wire contract:_
    `WindowChannelOptions.target`/`targetOrigin` was exempted on the grounds that `targetOrigin` is
    `window.postMessage()`'s own parameter name. It is — and that is not what this carve-out
    protects. The value is passed **positionally**:
    `resolveTarget().postMessage(message, opts.targetOrigin, transfer ?? [])`. No DOM code ever
    reads a property of that name off our object, so renaming the field puts a different expression
    in the same argument slot and adds **no** translation — there was never an identity mapping
    here to preserve. That is the P22 test above, failed. `XhrLike.responseType` is exempt because
    it is literally `xhr.responseType = …` **on a foreign object**; a parameter's spelling in an IDL
    is documentation, not a seam. The binding clause settles the rest: the exemption binds the layer
    that meets the standard, and `windowChannel` is the authoring surface above it, converting
    before the value reaches `postMessage`.

    The entry was also wrong about **where the group was**. It grouped by the shared prefix —
    which is what R8 mechanically detects — where this rule treats a shared prefix as a **signal**
    of an envelope, never as the envelope's boundary. The dimension is the channel's **origin
    policy**, and the entry's own rationale said so: "`targetOrigin` is also the default for
    `allowedOrigins`". One field being another's default is proof they are one decision; `target`,
    the transport handle, is a different kind of thing and stays flat. Folded to
    **`origins: Origin | OriginOptions`** (`{ to, from? }`, `from` defaulting to `[to]`), with the
    bare origin as the [P12](#p12--envelope--scalar-shorthand) shorthand for `{ to: X, from: [X] }`
    — the parent↔iframe case, where the frame you post to is the only frame you accept from.
    `ChannelOptions.allowedOrigins` became **`from`** — not `origins` — in lockstep
    ([P1](#p1--one-word-one-concept-one-value-space)/[P16](#p16--cross-surface--cross-package-parity)).
    Reusing
    `origins` for the raw-transport builder was the first cut and was wrong: it would put one token
    over two **incomparable** value-spaces (`Origin | Origin[]` against `Origin | OriginOptions`),
    so neither union contains the other, `origins: ['https://a', 'https://b']` would be valid on one
    builder and a compile error on the other, and the P12 scalar shorthand `origins: X` would mean
    `{ to: X, from: [X] }` here and `[X]` there. That is the collision an envelope exists to avoid,
    not to create — the same reasoning the **endpoint slot** under carve-out (b) below used to
    decline a `url` shorthand that "would mean two different things on the two surfaces". Named
    `from`, the inbound half has one meaning and one value-space everywhere it appears
    (`ChannelOptions.from` is identical in name and type to `OriginOptions.from`), and `origins`
    names only the surface where a second dimension exists. That the two sit at different **nesting
    levels** is not a P16 breach: the endpoint slot is precedent for members that "do not share a
    level". Recorded for honesty — the collision had **no silent failure mode**, since every
    divergence between the builders is a compile error; it is surface hygiene taken before the
    stable tag freezes the names, not a defect fixed. Both halves narrowed from `string` to
    `Origin`, which turns the silently-inert `allowedOrigins: '*'` into a compile error.

- **(b) A single-field group collapses per P12 instead of nesting.** When only **one** member of
  the pair is a genuine option and the other is a discriminator/tag describing it (not an
  independent knob), the pair **stays flat** — nesting would turn a scalar-plus-tag into a
  needless envelope for zero added configurability. **A flat pair kept under (b) MUST make the
  dead combinations unrepresentable**, via the mutual-exclusion shape R8 already recognises
  (`X?: never`, or a `ConfigError<…>` brand where a bare `never` would collapse the whole config
  and report every unrelated field). Staying flat is a licence to skip the envelope, never a
  licence to let a tag/option pairing typecheck when the option is inert.

    _Applied to a whole option (2026-09-04):_ the inertness clause is not only about pairs.
    `portChannel(port, { allowedOrigins })` carried the same option its two sibling builders
    take, "for symmetry" — but a `MessagePort` carries no origin at all, so the list could never
    change one decision. An option that cannot alter behaviour is worse than an asymmetry when it
    is **shaped like a security control**: a caller who writes `allowedOrigins: ['https://trusted']`
    has gated nothing. Not one test ever passed it. The parameter is **removed** rather than
    renamed or documented — a port is gated by who you hand it to. The builders whose transport
    does carry an origin keep it: `channel.over` takes `from` and `channel.window` takes the
    `origins` envelope, per the 2026-09-14 folds above. (All are reached through the one
    `channel` namespace since the same release — the port builder is `channel.port`.)

    _Its proof was restated (2026-09-15), and the conclusion widened._ This passage used to cite
    the gate's own source — "the origin gate reads `origin === '' || allowed.includes(origin)` and
    a `MessagePort` always delivers `''`" — as the reason the list was inert. That code is gone:
    `''` was an **in-band sentinel**, the byte stream asserting a property only the transport can
    know, and since `''` is `MessageEvent.origin`'s default it let a same-realm forged event past
    the allow-list entirely. A port now reports `origin: null` from code and is built with **no**
    allow-list rather than an empty one. The removal stands and is stronger for it: the exemption
    is now a **structural absence** at the builder, not a short-circuit inside the gate. That is
    also why the generic origin-less transport got its own builder, `channel.private(transport)`,
    instead of letting a `channel.over` transport exempt itself per-message — the latter would have
    relocated exactly this defect from the port builder to `from`, whose `[]` value is a
    deliberately fail-closed list a caller must be able to trust.

- **(c) Conventional prefixes are not groups:** `on*` handlers, `is*` guards, and a percentile
  family (`p50`/`p95`/`p99`) share a prefix by naming convention, not by being facets of one
  capability.

_Canonical case for (b) (2026-08-03):_ `WireOptions.body` + `multipart`. The three body encodings
are **not symmetric**, so no per-encoding sub-envelope is licensed inside `wire`: `json` has no
options at all, `multipart`'s `nesting` is genuinely private to it, and `form` has none of its own
— array serialisation is `wire.array`, **shared with the query string**, because both emit
`application/x-www-form-urlencoded` and run one walker. A three-arm union under `wire.body` would
therefore carry two empty arms and duplicate a query-string concern. The pair stays flat _within_
the envelope, and `MultipartOnlyOnMultipartBody` makes `wire.multipart` unsatisfiable unless
`wire.body` is `'multipart'` — so `wire: { body: 'json', multipart: 'dot' }` is a compile error
rather than silently inert config.

_Second case for (b) (2026-08-16):_ the **endpoint slot** — `url` vs `baseUrl` + `path`. It stays
flat because its members do not share a level (`SeamConfig` omits `url`/`path`, so `baseUrl` is
seam vocabulary and the other two are per-endpoint) and because a dominant-field shorthand would
mean two different things on the two surfaces, a P2 collision. `OneEndpointSpelling` supplies the
(b) obligation the slot was missing: `baseUrl`/`path` beside a `url` in the SAME literal is a
compile error, while across `extends` fragments the spellings stay a legal last-writer-wins
override. See the migration record for the silent case that motivated it.

_Scope of the (b) obligation — it binds the AUTHORING layer, not the transport contract below it
(2026-09-15):_ `AdapterRequest.body`/`bodyType` keeps being re-raised as an un-discharged (b)
obligation, because its JSDoc says `multipart` is "only read when `bodyType: 'multipart'`" — prose
sitting where a guard appears to belong. It is not one, and the rule is worth stating once so the
question stops re-opening. The obligation is about **authored config**: its stated harm is a
tag/option pairing that typechecks while the option is inert, and that harm needs a consumer who
supplied the inert half. On `AdapterRequest` nobody does. The engine DERIVES every member from the
authored `wire` envelope in `buildRequest`, and the surfaces that shape a request patch the `base`
the engine handed them (`{ ...base, bodyType: 'json' }`) rather than composing one from scratch —
so a consumer writing a custom adapter, surface or `AuthStrategy` READS these fields; the one
genuinely authored position, calling an `Adapter` directly with a literal, supplies a live
combination, never a dead one. This is the mirror image of the layering carve-out (a) already
states: there, the exemption binds the layer that meets the foreign standard and not every layer
above it; here, the obligation binds the layer a consumer authors and not every layer below it.
`MultipartOnlyOnMultipartBody` and `OneEndpointSpelling` discharge it where it lands — on `wire`
and on the endpoint slot — which is why nothing is missing underneath them.

Two facts make this a ruling rather than a preference. First, the pairing on `AdapterRequest` is
**not symmetric**: `array` carries the same "only read when `bodyType: 'form'`" prose but is not
dead config at all — it is SPENT config. The engine serialises the query string with it before the
body is built and then forwards it unconditionally, so `{ bodyType: 'json', array: 'repeat' }` is
the engine's own correct output for any stitch that sets `wire.array` with a JSON body, and the
authoring layer pins that as legal. A symmetric guard would outlaw the engine's own output.
Second, a guard here is **not additive**, which both discharged precedents were: the narrowest
R8-recognised mutual-exclusion shape over `bodyType`/`multipart` breaks `buildRequest` in the
engine and in two surfaces, because `{ ...base, bodyType: 'json' }` cannot prove `multipart` is
absent from a spread. It would tax the one consumer-authored position it exists to protect, and
force every surface author to write `multipart: undefined`. The prose stays; it documents a
transport READ, which is what it has always been.

Applied on every surface that authors a stitch (`stitch`, `graphql`, `Seam.stitch`,
`Seam.graphql` — both the inferring and the fallback overload, or a rejected config falls through
to the loose one and typechecks after all). **`seam()` itself is exempt and stays non-generic:**
capturing its argument type would suppress excess-property checking, which is the only thing
keeping `input`/`output` off a seam fragment (`SeamConfig` Omits both). That structural guarantee
outranks catching an inert `multipart` on the fragment, which every member surface still catches.

_Why `wire` is an envelope and `request`/`response` would not be_ ([P25](#p25--one-canonical-size-form)'s
"an envelope is licensed where it names an unambiguous subject"): `wire` groups by **category** —
every member is a wire-format choice — so the name is exhaustive over its contents. A phase
envelope would not be: `request` would hold two of the ~15 request-shaping slots while `headers`,
`method`, `body`, and `params` stayed outside, so the name would promise more than it holds.
Grouping by category also gives `wire.array` a truthful home, which no body-scoped container
could: it governs the query string and the form body alike.

_Canonical case (converted 2026-07-08):_ `OAuth2Options.refresh` and
`CookieSessionOptions.refresh` fold what were `refreshOn`+`refreshSkew` and `refreshOn`+
`refreshWhen` into `refresh?: StatusMatch | AtLeastOne<…RefreshOptions>` (a bare `StatusMatch` is
the P12 shorthand for `{ on: … }`); `SentrySinkOptions.capture` folds `captureErrors`+
`captureDrift` into `capture?: boolean | AtLeastOne<SentryCaptureOptions>`. All three landed as
hard breaks, no aliases (P19).

_Named exemptions verified against this rule_ (carve-out (a); named explicitly because each is the
literal shape this rule would otherwise flag): **`StitchQueryOptions.queryKey`/`queryFn`** (the
TanStack mirror, P3 — note this rule's own motivating example is itself exempt); **`IndexedDoc.pageUrl`/
`pageTitle`** in `@stitchapi/docs-mcp` (the persisted Orama index document schema — Orama boosts
and searches BY field name, so `FieldBoost.pageTitle` and the `properties` list key on them too).
(`OAuth2Options`' client credentials and `WindowChannelOptions.target`/`targetOrigin` were named
here too, until the 2026-09-14 reversals above.)

_Re-pointed (2026-09-09), the third instance of the same error:_ this exemption was written
against **`DocSearchHit`**, the type `searchDocs` RETURNS — one layer above the boundary, exactly
like `AdapterRequest.responseType` before it. The stored document is what meets Orama; the search
result is a house-owned produced shape, and the MCP server was already converting it to `title` /
`url` at its own edge, so nothing downstream ever wanted the index's spelling. `DocSearchHit` is
now `path` / `title` (`path`, not `url`: the value is site-relative and composes with `anchor`),
converted field-by-field at the one point the index is read. That conversion also retired an
`as unknown as Omit<DocSearchHit, 'score'>` cast which asserted the stored document and the
published hit were the same object — the coupling that let the names leak upward in the first
place, and one that would have kept typechecking after a schema change. **The pattern to watch
for: a mirror exemption is suspicious wherever a conversion to house vocabulary already exists
somewhere above it.** That conversion is the edge; everything above it is house.

Enforced by lint **R8** (§7); its allow-list carries the one-line rationale for every verified
exemption beyond this rule's named list — a discriminated-union pair (mutually exclusive by
`X?: never`), a derived/internal read-view that is not itself an authored config, or a
plugin-extension-hook bag, are all real shapes this rule does not reach.

### P25 · One canonical size form

**Bytes are the house size unit.** Every **consumer-authored** byte cap **MUST** accept
**`number | string`** — a raw byte count or a token like `'64kb'`/`'1mb'` — parsed by one
shared `size.parse`, whose units are **powers of 1024** (`'1mb'` = 1_048_576). Every
**emitted** size is a raw-byte `number`.

**Same test as [P17](#p17--one-canonical-duration-form), same four positions: if a
position accepts a size in bytes at all, it MUST also accept a `string`.** The two rules
are one rule over two dimensions, so read this section and P17's widening clause together
— the position may be a field, a tuple element, a parameter, or a seam hook's return; the
question is only whether a consumer can choose the value. The complement holds too: a
size **core produces** (`AdapterProgress.total`, a resolved internal like `execFile`'s
`maxBuffer`) is a raw-byte `number` and takes no string arm. And the widening is only
real once the value passes through `size.parse` — an unparsed `'1mb'` compared against a
byte count is the size analogue of P17's silently-collapsing sleep.

**The one place the two dimensions diverge is the counterpoint that proves the rule:** a
**`chars`** cap counts UTF-16 code units, not bytes, so it is **not** a size in this
rule's sense and **MUST NOT** accept a string — see the `max`/`chars` split below. "Takes
a duration or a byte size ⇒ takes a string" and "counts something ⇒ stays a bare
`number`" are the same distinction P4 draws between a magnitude and a count; `chars`,
`attempts`, `entries`, `pages`, and `tokens` all sit on the count side.

**A size cap never rides a flat, suffixed top-level field — it lives inside the envelope
that names its subject** (P12/P14/P24: `serve`'s `body`, trace's `body`, `stream`'s and
shell's `buffer`). Inside the envelope the subject is named once, so the ceiling field
carries only the **dimension**:

- a **byte** ceiling is the bare **`max`** — the unmarked default does the work (bytes are
  the house size unit, so an unsuffixed size ceiling **IS** bytes), `max` bounds a
  **magnitude** (the case [P4](#p4--one-cap-vocabulary) leaves it, the size analogue of
  `BackoffOptions.max`), and it accepts `number | string`;
- a **character-count** ceiling is **`chars`** — a bare plural count noun (P4's own
  `tokens` case: UTF-16 code units of decoded text are countable units) — and it **MUST
  NOT** accept a byte token, so its type is `number` with **no string arm**. A `'64kb'`
  on decoded text is a category error, and the grammar makes it a **compile** error.

The Bytes/Chars contrast is load-bearing per
[P1](#p1--one-word-one-concept-one-value-space) — a byte cap and a code-unit cap are
different value-spaces — and this rule carries it **twice**: in the inner field name
(`max` vs `chars`) and in the type (`number | string` vs `number`). Both marks survive
every fold; neither depends on a suffix a rename could shed.

_History:_ until 2026-08-01 this section mandated the opposite for top-level fields —
keep the `Bytes`/`Chars` suffix — defending the flat `ServeOptions.maxBodyBytes` /
`TraceOptions.maxBodyChars` pair on the grounds that the suffix was the only thing
telling the two dimensions apart. The amendment folded all three flat caps into
envelopes ([§6](#6-migration-record-2026-07-08-hard-break-sweep)): `serve`'s
`body: '2mb'` ≡ `{ max: '2mb' }`, trace's `body: 2048` ≡ `{ chars: 2048 }`, and
`stream`'s `buffer: 4_000_000` ≡ `{ chars: 4_000_000 }`. The contrast the old clause
protected did not dissolve — it moved into names and types, where the compiler holds it.

**Same pairing as [P17](#p17--one-canonical-duration-form).** The grammar is the `size`
namespace's `parse`/`format`, replacing the free `parseBytes`, and `format` is the exact
inverse across every finite byte count. Because 1024 is a power of two a byte count's `kb`
quotient is nearly always exact and nearly always unreadable, so the encoder uses a unit only
when the quotient is exact **and** short — `1536` is `'1.5kb'`, `1537` is `'1537b'`, never
`'1.5009765625kb'` and never a rounded `'2kb'`. The `Chars` carve-out is untouched and now
matters slightly more: `size` no longer spells `Bytes` in its name, so the one place the
category error was visible at the call site is gone and the JSDoc carries it alone.

_Why:_ every JS-native size API (`byteLength`, `Buffer.length`, `execFile`'s `maxBuffer`)
is already bytes, so a bare number needs no unit; and 1024-based `kb`/`mb` is what the
Node ecosystem's de-facto parser already means by those tokens
([P22](#p22--a-standards-interop-contract-uses-the-standards-field-names)), matching the
base the house defaults are written in (`10 * 1024 * 1024`). An unparseable token resolves
to `undefined` and lands on the field's default — a typo can never widen a cap to
"unbounded".

_Canonical case:_ the two **byte** envelopes — `serve`'s `body`
(`ServeBodyOptions.max`, shorthand `body: '2mb'`) and `@stitchapi/shell`'s `buffer`
(`ShellBufferOptions.max`, shorthand `buffer: '2mb'`) — each take `2 * 1024 * 1024` or
`'2mb'`; the two **chars** envelopes — trace's `body` (`TraceBodyOptions.chars`,
shorthand `body: 2048`) and `stream`'s `buffer` (`StreamBufferOptions.chars`, shorthand
`buffer: 4_000_000`) — take a bare count, never a token. `size` is exported from
`stitchapi` so a peer package parses the grammar instead of mirroring it.

Enforced by lint **R9** (§7), together with P17 — one rule, one gate, both directions: a
`max` that takes only `number` and a `chars` that took a `string` are the same finding
seen from either end. R9 pins the **type**; the other half of the rule — that the value
reaches `size.parse`/`duration.parse` before it is compared or slept on — is dataflow, and
is pinned by test instead.

### P26 · An experimental tier sits outside the freeze

Versions are lockstep: one `$TAG` publishes every package, so `1.0.0` puts all of them, and
every core entry point, under [P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel)'s
deprecation obligation at the same instant — including surfaces whose shape is not settled. A
surface listed in the **member table** below is **experimental**: it ships in that same
version and stays outside the freeze until it graduates.

**A surface is experimental only if all three hold:**

1. **It is listed** in the member table. The table is the single source of truth; a tag or a
   banner alone makes nothing experimental.
2. **Every symbol exported from it carries an `@experimental` JSDoc tag** — values and types,
   at every entry point the surface publishes (for a member package, every key of its `exports`
   map), through every `export *` chain, placed on the declaration. A function with overloads
   carries the tag on **every public overload signature**: TS hover and deprecation-style
   tooling resolve per signature, so a tag on the first leaves the others unmarked. The
   implementation signature is not public and is exempt.
3. **Its docs page opens with the experimental banner** — its README, where no page exists (for
   a core subpath, the section of `packages/core/README.md` that documents it). On the docs
   site the banner is a `<Callout type="warn" title="Experimental">`; in a README it is a
   blockquote opening **Experimental.** Either one names the surface, says it may change shape
   or behaviour in a minor release, and links the Stability page.

Holding two of the three leaves a surface experimental in one place and promised in another.

- **Stable surfaces never touch it.** Clause 1 stands: a symbol is experimental because its
  surface is listed, so a stable entry point **MUST NOT re-export or name an experimental
  symbol** — not in a re-export, a parameter, a return, a field, a constraint or a base type. A
  re-export would put an experimental shape on a stable surface, which freezes it by the back
  door; a stable signature that needs the shape takes a structural type of its own, or waits for
  the shape to graduate. The converse is free: a member MAY import stable code and other
  members. A type that only a member uses belongs in the member, not in a stable barrel.
- **Change policy.** An experimental surface ships in the lockstep version — `1.0.0`, not a
  `0.x` line and not a prerelease tag — and MAY change shape or behaviour in a **minor**
  release. Every such change is listed in `CHANGELOG.md` with a one-line migration. The
  surface is **exempt from [P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel)'s
  deprecation obligation** (no `@deprecated` alias is owed) and is exempt from the
  API-report break check (`pnpm api:check`, CONTRIBUTING.md § API reports): its report still
  changes with it, but a loss there needs no `!:`. **Every other rule in this contract still applies to it**:
  naming (P1–P4, P24), typing, shorthands and envelopes bind an experimental surface exactly as
  they bind a stable one, and the ratchet in [§7](#7-enforcement) gates it identically. The
  tier relaxes how a change ships, never what the surface may look like.
- **Patch releases.** A **patch** release MUST NOT change an experimental surface's shape or
  behaviour. A change to either — a bug fix that alters what a documented call returns
  included — ships in a minor. That is what makes a patch range (`~1.0.0`) a safe pin for a
  consumer who builds on a member. **One exception: a security fix.** A patch MAY change an
  experimental surface's behaviour — never its shape — to fix a security vulnerability; such a
  fix MUST be the minimal change that closes it, and is recorded under the release's `### Security`
  `CHANGELOG.md` heading with a one-line migration.
- **A member's CLI.** The CLI a member package ships (`stitch-openapi`: its flags, exit codes
  and output) is part of that package's experimental surface and changes under the same rules.
  R12 cannot tag a flag, so the package README's banner names the CLI.
- **Pages that teach a member.** A docs-site page whose code imports a member (or that documents
  a member's config) carries a short inline note near its first use: a
  `<Callout type="warn" title="Experimental">` that names the surface and links the Stability
  page. That is separate from the banner on the surface's own page, and a README or a banner
  elsewhere does not stand in for it. Blog posts are dated editorial, not the surface's docs,
  and are exempt.
- **Graduation** means removing the tag in a minor release, and it requires all three of:
    1. a **dedicated reference page** on the docs site exists for the surface — a README, an
       integration page that only mentions it, or an inline note on another page does not count;
    2. **no open issue proposes a change to the surface's public shape** — checked by searching
       the tracker for the surface's specifier and its exported names;
    3. **one minor release has shipped with no breaking `CHANGELOG.md` entry for the surface**,
       counted from the `Since` version in the member table. An entry is breaking if it is
       marked **BREAKING CHANGE** and names the surface or one of its exports.

    The graduating change deletes the member-table row, every `@experimental` tag, the banner and
    the inline notes, and records the graduation in `CHANGELOG.md`. From that release P19 binds
    the surface.

- **Demotion.** Moving a stable surface into the tier is a **major**: it withdraws a promise
  already made, which is a removal in P19's sense.

**Member table** (adopted 2026-10-01, #841). `Since` is the lockstep version in which the surface
entered the tier. The ratchet reads the first column of this table — one backticked specifier per
row — so a row is added or removed here and nowhere else:

<!-- R12 members: scripts/check-contract.mjs reads the backticked first column between these markers -->

| Surface                          | Since | Why it is in the tier                                                                                                                        |
| -------------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `stitchapi/llm`                  | 1.0.0 | P0 #699; the consumer-implemented `LlmProvider`/`LlmMessage` contract is unfinished; config the types accept and the runtime ignores (#849). |
| `stitchapi/postmessage`          | 1.0.0 | No docs page.                                                                                                                                |
| `stitchapi/pipe`                 | 1.0.0 | #643: the combinators broadcast one input to every member.                                                                                   |
| `@stitchapi/openapi`             | 1.0.0 | #885, #876.                                                                                                                                  |
| `@stitchapi/vercel-ai`           | 1.0.0 | #887.                                                                                                                                        |
| `@stitchapi/fingerprint-typebox` | 1.0.0 | Cannot dispatch TypeBox 0.34 schemas (#884).                                                                                                 |
| `@stitchapi/shell`               | 1.0.0 | No docs page; config its options type accepts and the runtime ignores (#849).                                                                |

<!-- /R12 members -->

_Why a tier and not a version split:_ keeping some packages at `0.x` or on an `rc` tag would
need changes to yakir's `release-version` tether (set to `block`), to `npm-publish.yml` (one
`$TAG` for every package) and to `check-release`. A documented tier costs a table row, a tag
per symbol and a banner, and it has an exit. _Why the tag, the banner and the table are all
required:_ each reaches a different reader — the tag the editor and the API report, the banner
the person reading the page, the table the maintainer deciding what to freeze — and a tier any
one of them could contradict is a tier nobody can trust. _What the tier is not:_ a parking lot
(membership has a written exit above), or a licence to ship defects. The tier removes the
**compatibility** obligation, not the correctness one; a P0 inside an experimental surface is
still a P0.

_Canonical case:_ the table above, and what is deliberately **not** in it. `toOpenApi` (the
OpenAPI **export** in `stitchapi/registry`) keeps the full promise, while `@stitchapi/openapi`,
the code generator, is a member: ejected code is user-owned, so changing what the generator
emits breaks nobody who already ejected. The OTLP span structure is not a member either (#871
settles it on its own terms), and `@stitchapi/download` is a separate decision (#843).

Enforced by lint **R12** (§7), which reads the member table and holds the tags to it in both
directions, holds the import graph to the tier's edge (the stable-surfaces clause), and is the one
rule that cannot be baselined: P26 has no exceptions to record. The banner, the inline notes on
pages that teach a member, and the CLI clause are review obligations: R12 reads declarations and
imports, not prose or flags.

### P27 · A union core emits is open for extension

A union is closed to **add** members only if a consumer can write an exhaustive `switch` over it
and have the build keep compiling. That promise is worth little for a union that core _hands to_
the consumer, and after 1.0 it would turn every new event, phase or finding kind into a major
release ([P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel)). So the rule splits by
direction.

**1. A union core emits to the consumer MAY gain members in a minor release.** That covers the
`type` discriminant of `StitchEvent`, `ProgressPhase`, `DriftChange`, `CacheOutcome`,
`Inspection.source`, `SecurityScheme`, `AuthFailureResult.category`, and the set of
`StitchError` subclasses: anything a consumer reads off a result, an event, a hook argument or a
caught error. Adding a member is not a breaking change and needs no deprecation cycle.

**2. A consumer MUST handle a value it does not know.** An exhaustive `switch` over an emitted
union carries a `default` branch that does something safe: ignore the value, log it, or fall back
to the generic case. For an error, `instanceof StitchError` is the stable test; a subclass added
later is still a `StitchError`.

**3. A union core accepts from the consumer stays under the existing rules.** A config input
(`DriftLevel`, `LogLevel`, `CachePolicy`, `BackoffCurve`, `ResponseType`, `BodyEncoding`, and the
rest of `StitchConfig`) is closed: widening what core accepts is additive and safe, but narrowing
it is breaking, and a field's spelling is governed by P1-P25.

**4. Removing or renaming a member is still breaking**, for an emitted union as much as any other.
A member that exists keeps its spelling and its meaning. Only the set may grow.

**5. Each emitted union says so where the consumer reads it.** The declaration carries a JSDoc
line, "Open for extension (CONTRACT.md P27)", and the line reaches the published `.d.ts`. Adding
the line to a new emitted union is part of introducing it.

_Why scope the rule to emitted unions:_ the two directions have opposite costs. A new member in
an input union is a capability the consumer opts into; a new member in an emitted union arrives
unasked, in code that was compiled before it existed. Only the second needs a rule the consumer
agrees to in advance. _Why not leave it to `default`-less exhaustiveness:_ a `never` check in a
consumer's `default` is a compile error after the union grows, and that is the consumer's choice
to make; the contract says it is theirs, and that the release is still a minor.

_Canonical case:_ the pending additions this rule unblocks, a queue `phase` (#695), a `nullable`
drift change (#654), an auth failure category (#684), a pagination stop reason (#644). Until now
the llm truncation finding reused `coerced` to avoid widening `DriftChange`.

Held by review and by the JSDoc line; no lint reads it (that is a follow-up, not part of the rule).

### P28 · A fingerprint token's tag is pinned by a golden test

A fingerprint token is a **cache key** ([ADR 0004](adr/0004-standard-schema-fingerprint-for-cache-invalidation.md)):
the response cache keeps serving an entry for as long as the token is unchanged. Each vendor
fingerprint package (`@stitchapi/fingerprint-zod`, `-arktype`, `-valibot`, `-effect`,
`-typebox`) hashes a hand-written format tag (`zfp1`, `afp1`, `vfp1`, `efp1`, `tbfp1`) into
every token. A walker change that alters which schemas separate, without a new tag, leaves
entries cached under the old collision in place.

- **MUST** bump a walker's `fpN` tag in the same change that alters any token it produces. That
  is a soundness change in the broad sense: a collision closed, a distinction added or merged,
  a descriptor reordered, a constraint newly folded or dropped.
- **MUST** pin it. Each fingerprint package holds a golden fixture (`test/golden.json`, read by
  `test/golden.spec.ts`) mapping representative schemas to their exact tokens, including at
  least one pair that must stay distinct. The tag is hashed into every token, so a change to
  the walker **or** to the tag fails that package's tests until the golden file is regenerated
  (`UPDATE_GOLDEN=1 pnpm --filter <package> test`).
- **Regenerating the golden file is the act of acknowledging the bump.** A reviewer reading a
  `golden.json` diff without a tag change in `src/index.ts` is looking at a missing bump.
- Does **not** apply to `SchemaFingerprinter.range` (the peer range, #848) or to which schema
  libraries a package can dispatch to.

_Why:_ the failure is silent. Nothing breaks when a walker is fixed: a cache simply keeps
returning data validated against the schema as it used to be, until its entry expires.

---

## 6. Migration record (2026-07-08 hard-break sweep)

Not normative. The rule is the law; this records what the sweep applied and what is left.
While the line is pre-GA, a rename may land as a hard break or under a `@deprecated` alias
— [P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel) scopes the obligation to
the GA channel. Severity = consumer blast radius.

**The open set is empty.** A follow-up audit (2026-07-31) swept every principle against
the published surface and found violations no rule in [§7](#7-enforcement) was tracking —
a green baseline meant "nothing the rules can see", not "nothing there" — so the rules
were widened first, and each finding was fixed against a gate that holds it. A second
exhaustive pass (2026-08-01) then verified every multi-word field name on the published
surface — 249 of them — against P1/P4/P17/P18/P22/P24/P25 and closed what it found.
A third pass (2026-08-04) added the widening clause to
[P17](#p17--one-canonical-duration-form)/[P25](#p25--one-canonical-size-form) and the
**R9** gate under it, and swept every duration- and size-valued position on the surface
against both — the findings sit at the end of the list:

- **P20** — four slots typed `Fn | Options` or `Options | false`, where `{}` still
  compiled. **Fixed** (`AtLeastOne`, and `errorHandler` gained the `true` spelling).
- **P9** — `UseStitchResult` declared incompatibly by react and vue. **Fixed** (the vue
  side is framework-qualified `VueUseStitchResult`).
- **P4** — `maxTokens` on the `stitchapi/llm` types. **Fixed**
  ([P4](#p4--one-cap-vocabulary) → `tokens`; the wire keeps `max_tokens`).
- **P16** — nest's SSE options carried the flat spellings the _Settled_ clause above
  forbids. **Fixed** (PR #574: all six hosts derive from core's one `SseEmitOptions`;
  nest's extras were lifted into the shared envelope). Solid and svelte accepted a
  `streaming` they hard-set and ignored. **Fixed** (PR #573: the flag is
  `Omit`-ted from their option types, matching react/vue/angular).
- **P14** — an anonymous inline shape on `SecurityScheme`'s oauth2 arm. **Fixed**
  (2026-08-01: the flow shape is the named, exported `OAuth2ClientCredentialsFlow`;
  every field keeps the OpenAPI/RFC spelling per P22 — the shape mirrors the standard,
  the name is ours).
- **P5 + P15** — `apiKey`'s credential field was `value`, the one word P5 reserves for
  the Standard-Schema success payload (the `SchemaFingerprint.value`→`token` precedent;
  the shape is inlined into `apiKey`'s emitted `.d.ts`, so it is published surface).
  **Fixed** (2026-08-01: `apiKey({ secret })` — OpenAPI's `apiKey` scheme carries no
  credential field, so there was no upstream spelling to mirror; and per P15 the one
  required field names its scalar shorthand, `apiKey(env('X'))` ≡
  `apiKey({ secret: env('X') })`, matching `bearer`'s positional secret).
- **P1** — the CLI-internal `from-curl` parser's `bodyKind`. **Fixed** (2026-08-01:
  `bodyType`, the one spelling every published field already used; CLI-internal, no
  consumer impact).
- **P1 (two names, one instant)** — `CircuitOptions.halfOpenAfter` was a second name for
  `cooldown`. The audits above swept for one word meaning two concepts; this is the
  converse — one concept wearing two words — and no rule in [§7](#7-enforcement) can see
  it, because both spellings are individually fine. `createCircuit` resolved
  `halfOpenAfter ?? cooldown` into a single local and `phase()` — the **only** place the
  open/half-open boundary is decided — compared against that one value, so `cooldown` had
  no effect of its own once `halfOpenAfter` was set. **Fixed** (2026-08-04:
  `halfOpenAfter` removed; `cooldown` is the one boundary. Hard break, no alias
  ([P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel), `rc` channel).)
  `cooldown` is the survivor on three counts: it is the one-word token P1 prefers, it is
  the spelling [P15](#p15--required-fields-are-deliberate-and-get-a-namedpositional-shorthand--not-silent-defaults)
  names as required-by-design, and it is the second slot of the `[failures, cooldown]`
  tuple ([P20](#p20--no-empty-object-config-enable-with-defaults-is-a-scalar)).
  _They could not have been made independent instead:_ a call is either rejected or
  admitted, so a phase between "fast-failing" and "probing" would have to behave exactly
  like `open` or exactly like `closed`. The decoupling the docs advertised had nowhere to
  live. _Why it survived the sweeps:_ nothing tested the transition — `halfOpenAfter`
  appeared in no test in `packages/core/test`, so no assertion ever depended on which
  field moved the boundary. The gap is closed by a millisecond-exact `manualClock` test in
  `circuit-breaker.spec.ts`. _Not statically enforceable at the slot — at the time:_
  `NoUnknownKeys` guarded top-level `StitchConfig` keys only, and a nested envelope inside
  an inferred `const C` got no excess-property check either, so a stale `halfOpenAfter`
  typechecked clean and would silently take the `cooldown` boundary instead — a real timing
  change. A construction-time nudge in `makeStitch` was the only signal. **That gap is since
  closed** — the `NoUnknownNestedKeys` entry below descends into the house envelopes, so
  `circuit: { …, halfOpenAfter }` is a compile error naming the key, and the nudge is now a
  second line of defence for JS callers rather than the only one. It stays runtime-only (no
  `@deprecated` tag, so **R7** stays clean) and is deleted at 1.0 GA.
- **P1 + P4 (a scope wearing the name of what it counts)** — `TimeoutOptions.perAttempt`.
  `timeout` already names the subject, so by
  [P24](#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope)/[P25](#p25--one-canonical-size-form)
  ("inside the envelope the subject is named once") the member owes only its **scope** —
  and `total`'s opposite number is a scope, not an attempt counter. The obvious
  de-prefixing was blocked: [P4](#p4--one-cap-vocabulary) reserves singular `attempt` for
  the current index (the engine emits it on every `progress` event) and plural `attempts`
  for the running count, so `timeout.attempt` would have made one word mean both an index
  and a duration — the [P1](#p1--one-word-one-concept-one-value-space)/[P2](#p2--dont-reuse-one-word-for-genuinely-different-concepts--rename-one)
  collision the rename was meant to avoid. **Fixed** (2026-08-04: **`each`** — the
  one-word token P1 prefers, free across the surface, and the natural pair for `total`:
  `timeout: { total: '10s', each: '3s' }`. Hard break, no alias
  ([P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel), `rc` channel); a stale
  `timeout: { perAttempt }` is a compile error naming the key via `NoUnknownNestedKeys`.)
  _Why it survived the 2026-08-01 multi-word pass:_ that pass verified 249 multi-word
  names and `perAttempt` reads as an accurate description of what it does — the defect is
  not that it is wrong but that it is not the _shortest_ true token, which is the half of
  P1 a name can fail while still describing its value correctly. No rule in
  [§7](#7-enforcement) reaches it either: **R8** needs a shared leading-word prefix and
  `total`/`perAttempt` share none, and **R9** pins the _type_ of a duration member, never
  its spelling. Same blind spot as the `halfOpenAfter` entry above — a naming rule whose
  violations are individually well-formed.
- **P25** — the flat, suffix-carrying size caps (`ServeOptions.maxBodyBytes`,
  `TraceOptions.maxBodyChars`, `StreamOptions.maxBufferChars`). **Fixed** (2026-08-01:
  folded into subject-named envelopes — `serve`'s `body` (`{ max }`), trace's `body`
  (`{ chars }`), `stream`'s `buffer` (`{ chars }`) — under the amended
  [P25](#p25--one-canonical-size-form), which now carries the Bytes/Chars contrast in
  the inner field name and the type grammar instead of a top-level suffix. The trace
  fold also closed a latent trap: full capture was the too-easy `maxBodyChars: false`;
  it is now the deliberate `body: { chars: false }`, while `body: false` means the
  intuitive "never persist a payload".)
- **P17 (the widening clause + R9, 2026-08-04)** — the rule already said every
  consumer-authored duration takes `number | string`, but said it as a property of
  end-user **config**, and nothing enforced it. #609 had just shown what that scope
  reading costs: `SurfaceOutcome.after` was authored by a `Surface` rather than an
  end user, so the 2026-07 sweep skipped it and it shipped taking raw ms — silently
  collapsing a `'700ms'` to a ~0 wait. The clause is now stated over the **value**, not
  the slot, naming all four authoring positions; **R9** gates it. Sweeping the surface
  under the new gate found exactly one live match, the sibling of #609's:
  **`Surface.resumeRetry`** (the server-suggested reconnect backoff a surface reads off
  a `delta`, feeding the identical `sleepWithin` call). **Fixed** — widened to
  `number | string | undefined` and parsed at the engine, verified by reverting the parse
  with the test in place (elapsed 6ms against a 110ms floor). A widening, so non-breaking
  and alias-free in either channel ([P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel)).
  Everything else the sweep touched was already conformant, and the R9 baseline is
  **zero** — the one match was fixed at the source rather than baselined, the same call
  the P24/R8 addition made.

- **P17/P25 (the encode direction, 2026-08-16)** — both rules named a **parser** and
  stopped there, which was the whole contract for as long as the only consumer of a token
  was the engine reading config. Making the grammars public (#746) changed who else needs
  them: a peer package that parses an authored value the way core does will eventually
  want to _write_ one back — a CLI printing the cap it enforced, a config round-trip, an
  error message quoting a limit in the grammar the author used — and had nothing to call.
  Every such caller would hand-roll an encoder, which is the drift the export existed to
  prevent, running in the opposite direction. **Fixed** (`parseDuration`/`parseBytes`/
  `parseRate` replaced by `duration`/`size`/`rate` namespaces, each a `parse`/`format`
  pair, following `bytes`'s shape rather than adding three more verb-prefixed names to the
  barrel). Hard break, no alias ([P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel),
  `rc` channel); the old names are pinned **absent** in `public-api-surface.spec.ts` so an
  alias cannot drift back and leave two spellings of one call.
  _Why not the `ms(…)` one-function overload it resembles:_ `ms` and `bytes` switch on the
  argument's type — a string decodes, a number encodes. That inversion is unavailable here,
  because the number arm is already load-bearing in the other direction: P17/P25 widen every
  authored field to `number | string`, and each read site funnels it through the parser, so
  `parse(5_000)` **must** return `5_000`. An overload would have broken every call site core
  makes of its own rule. The explicit pair is the half of those libraries' contract that
  survives the constraint.
  _Why `format` is exact where `ms` rounds:_ `ms(90_000)` is `'2m'`, which parses back to
  120_000. A 33% widening is harmless in a log line and disqualifying in anything that writes
  a value back — and P25's "a typo can never widen a cap" only holds if the encode direction
  cannot widen one either. Pinned as a round-trip **property** over the whole numeric range in
  `parsers-properties.spec.ts`, not a table of pretty cases, and verified non-vacuous by
  reintroducing `ms`-style rounding and watching all three properties fail.

- **P16/P18 (the error family folds, 2026-08-28)** — the export-surface analogue of
  [P24](#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope): where P24 says a
  shared field-name prefix inside one house contract is an envelope, a shared symbol prefix
  across one package's exports is a **namespace**. Six host adapters each carried two or three
  `stitch*Error*`-prefixed top-level names for a single dimension — "a stitch failed, turn it
  into HTTP" — and the mapper alone had **four spellings** (`stitchError` on hono,
  `stitchErrorResponse` on elysia _and_ next, `toHttpException` on nest). hono and elysia were
  otherwise perfectly parallel, down to an identically named `stitchOnError`, and diverged on
  exactly this. It is the same defect ADR 0012's own Context section opens with — one concept,
  four spellings — which that sweep fixed for the logger-sink family and did not come back for.
  **Fixed** — one `stitchError` namespace per package, identical in all six: `.is(err)` narrows,
  `.map(err, options?)` returns the host's mapped artifact, `.handler(options?)` builds the
  host's error hook. Hard break, no alias ([P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel),
  `rc` channel); every old spelling is pinned **absent** in each package's own spec — in all six,
  not just where it lived, so "one dimension, one name" is a property of the family.
  `toHttpException` was additionally a live [ADR 0012 rule 6](../adr/0012-integration-symbol-naming.md)
  violation: a bare, non-branded export on an adapter package, which the 2026-06-20 sweep missed
  because it read the logger-sink family only.
  _Why a namespace and not a sixth uniform verb-prefixed name:_ the same argument the `secrets`
  and `duration`/`size`/`rate` folds made in core one release earlier — one name per dimension,
  the verb at the call site — reused rather than re-argued. The `parseDuration`→`duration` bullet
  above is this entry's direct precedent; this is the same fold applied across packages instead of
  within one barrel.
  _Half the family was never adjudicated._ ADR 0012's conformance table swept ten published
  packages on 2026-06-20. **`@stitchapi/express` (#207), `@stitchapi/elysia` (#208) and
  `@stitchapi/next` (#222) all landed 2026-06-19 — one day earlier — and appear nowhere in it**,
  neither as a ✅ row nor in the migration table. Those three contributed `stitchErrorResponse`
  twice and half of both handler spellings, so the drift is not a coincidence: it is what an
  un-adjudicated package looks like. This is the same one-day gap a parallel audit found for
  `@stitchapi/react-native` / `@stitchapi/expo` (#224, also 2026-06-19); both are recorded as
  dated addenda on ADR 0012 rather than by rewriting its 2026-06-20 table, which stands as the
  record of what was actually examined that day.
  _But full adjudication would not have caught it either, and that is the sharper half._ Every
  one of these names is `Stitch`-branded, so all six pass rule 6 the moment they are read one
  symbol at a time — which is the only way ADR 0012's rules read. The rule that was missing is
  "one concept, one spelling **across** packages", and `toHttpException` proves the point from
  the other side: nest **was** in the table, marked ⚠️→fixed for five other exports, and its one
  genuinely bare adapter export was still missed.
  _The ragged edges are the interesting part._ Not every host supports all three, and the fix is
  to let a member be **absent**, never to redefine it locally: a member that means something
  different per package is the drift the fold exists to end. express/fastify have no `.map`
  (their handler writes onto a mutable `res`/`reply` and returns no artifact to hand back); next
  has no `.handler` (a route handler is its own `Request → Response`, so there is no central hook
  to register on); nest has no `.handler` either, because its handler is a DI-registered
  **class** — `StitchExceptionFilter` stays top-level per ADR 0012 rule 1, and is pinned present
  as a class so a later tidy-up cannot sweep it in.
  _No gate could have found this, on any axis — worth writing down like R10's own blind spot._
  **R8/P24 is the closest rule and it misses on two counts at once**: it groups by leading word
  across the flat members of **one exported `interface`**, so it never looks at a barrel's
  exported _symbols_, and it never looks past one package. **R5 is the only cross-package rule
  in the repo, and it runs the opposite direction** — it flags a watch-listed identifier for
  being the **same** in ≥2 packages, where this finding is one concept being **different** in
  six. Nothing in the repo compares spellings across packages at all, and a rule that did would
  need the concept-level knowledge ("these five names mean one thing") that no source-text
  signal carries. So this class is found by **reading**, exactly like R8's trailing-word gap
  above, and the per-package pins are the guard. R5 will not fire on the new `stitchError`
  either: it is deliberately identical across all six, the same same-name-same-shape-by-design
  case `StitchErrorLike` and `StitchErrorOptions` are already de-listed for.
  _Facade discipline, measured._ A namespace object does not tree-shake, so the implementations
  stay plain module functions and each namespace is a thin facade over them; the packages' own
  call sites (fastify's and elysia's `plugin.ts`, nest's filter) keep importing the functions
  directly. Verified with esbuild from source: a consumer importing only `stitch` /
  `streamStitchSse` bundles **none** of the error module, and a guard-only consumer pays
  +174–219 B gzip on express/fastify/hono/elysia (+13 B nest, +0 next) for now shipping the
  siblings. None of the six has a size gate and all are server-side, so the trade is accepted
  rather than budgeted — recorded here so it is a decision, not an accident.
- **Export-surface fold, no rule cited (the fingerprinter registry, 2026-08-28)** — the third
  verb-prefixed export group to fold, and the one where the repetition was most literal:
  `registerFingerprinter` / `getFingerprinter` / `listFingerprinters` / `clearFingerprinters` were
  four names over one `Map`, each spelling out a subject **`stitchapi/fingerprint` already names in
  the import path**. **Fixed** — one `fingerprinters` namespace (`.register` / `.get` / `.list` /
  `.clear`), following `secrets` and the `duration`/`size`/`rate` pairs. Hard break, no alias
  ([P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel), `rc` channel); the four old
  spellings are pinned **absent** in `public-api-surface.spec.ts` beside `REMOVED_PARSERS` and
  `REMOVED_SECRET_FUNCTIONS`.
  _No numbered principle covers this, and none is claimed._ It resembles a
  [P24](#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope) fold, but P24 is about
  a shared prefix across **flat members of an exported interface** in a house contract, and **R8**
  enforces it exactly there — neither reaches a module's list of exports. The resemblance is an
  analogy, not a licence. What this fold actually answers to is precedent plus a stated house shape:
  the `duration`/`size`/`rate` pairs (#753), `secrets` (#764), and the sentence above the token
  grammars in `packages/core/src/index.ts` — "one name per dimension, the direction named at the
  call site, rather than a barrel of six verb-prefixed functions". Whether that sentence should
  become a numbered rule with a ratchet behind it is a live question this entry does not settle.
  _And R8 could not have caught it even if it read exports_ — this group names its subject in the
  **trailing** position, so its leading words are the four verbs and it buckets as
  "register"/"get"/"list"/"clear", never grouping. That is the known leading-word gap recorded in
  [§7](#7-enforcement), the same one that hid `transformVersion`+`trustTransform` and
  `total`/`perAttempt`; per that entry, this class is found by **reading**, and this is one more
  §6 bullet saying so.
  _Why the pin is sharper here than for its two siblings:_ both of those fold names off a **barrel**
  that re-exports from an implementation module, so an old spelling surviving as a module export is
  invisible to consumers. `src/fingerprint.ts` **is** the subpath entry — there is no barrel in
  between — so the four implementations had to stop being `export`ed, not merely stop being
  re-exported, and the absent-pin is the only thing standing between a stray `export` keyword and a
  second published spelling.
  _The facade rule, restated with its cost measured:_ a namespace object does not tree-shake —
  esbuild will not split an object literal to drop a dead property — so the four implementations
  stay plain module functions and `resolveFingerprint` keeps calling the lookup directly. That
  keeps the whole fold **free on the budgeted gate** (all three scenarios byte-identical;
  `import { resolveFingerprint }` unchanged at 1.29 KB gzip) and confines the cost to the one place
  it is unavoidable: a consumer that wanted `register` alone now carries all four, ~70 B gzip. The
  same trade the token grammars recorded as "`format` ships wherever `parse` is live" — worth
  naming as the standing price of this shape rather than rediscovering it per fold.
- **No numbered principle (the OTLP pipeline on the barrel, 2026-08-28)** — `otlpSink`,
  `otlpHttpExporter` and `toOtlpJson` were three names on the ROOT barrel for one export path.
  All three carried the subject (`otlp`/`Otlp`) and varied only the role word: `…Sink`,
  `…HttpExporter`, `to…Json`. **Fixed** (`otlp.sink` / `otlp.exporter` / `otlp.json`, following
  `secrets` and the `duration`/`size`/`rate` pairs above rather than adding a fourth set of
  role-prefixed names). Hard break, no alias
  ([P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel), `rc` channel); the three old
  names are pinned **absent** in `public-api-surface.spec.ts` beside `REMOVED_PARSERS` and
  `REMOVED_SECRET_FUNCTIONS`, so an alias cannot drift back and leave two spellings of one call.
  _No rule required this, and none forbade it._ The reasoning is
  [P24](#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope)'s — a repeated token
  is the subject, so each member owes only its **role** — but P24 is written over the _fields of a
  house contract_ and is gated by **R8** over object types. Neither reaches a barrel's export
  names, and this entry does not claim otherwise: the fold is a judgement made in P24's spirit, on
  a surface no principle currently governs. The same is true of the two folds it follows
  (#753's parsers, #764's `secrets`), which is now three precedents and no rule.
  _And R8 could not have been pointed at it as written._ R8 needs a shared **leading**-word prefix.
  `otlpSink` and `otlpHttpExporter` lead with the subject, `toOtlpJson` leads with a verb and
  carries its subject in the middle — so widening R8 to walk export names would still have grouped
  at most two of the three, and split the pipeline at its serializer. Same blind spot as the
  `halfOpenAfter` and `perAttempt` entries above: each name is individually well-formed and
  accurate, and the defect is only visible across the set.
  _What the flat names actively hid:_ the three are not siblings at all but three **layers** of one
  pipeline, each the input to the next — `json` serializes, `exporter` POSTs what `json` produced,
  `sink` maps events to spans and hands them to `exporter`. Three co-equal barrel entries present
  them as a menu of interchangeable helpers, which is the reading that makes a caller reach for
  `toOtlpJson` when they wanted a sink. The namespace orders them without a doc paragraph having to.
  _Bundle cost, the reason a facade and not an object:_ a namespace object does not tree-shake, so
  the three implementations stay plain module functions and `otlp` is a thin facade over them;
  core's own call site (`stitch.ts`) keeps importing `otlpSink` directly. Measured both sides: the
  whole entry unchanged at 24.60 KB gzip, `import { stitch }` 21.82 → 21.83 KB. No budget raise.
  _Amendment (2026-10-01, #871/#872):_ the whole namespace left the root barrel for
  **`stitchapi/otlp`** ([ADR 0021](adr/0021-auth-strategies-move-to-a-subpath.md)'s move), hard
  break and no alias ([D5](#0-resolved-decisions), `rc` channel), when the D6 span-tree rewrite put
  both root scenarios over budget. `stitch.ts` no longer imports `otlpSink`: `STITCH_EXPORT=otlp`
  reaches the module through a lazy `import('./otlp')`, and the module exports **only** `otlp` —
  the three implementation functions are private, so the subpath carries the one decision and the
  old spellings are pinned absent from it as well as from the root. The facade-over-plain-functions
  reasoning above is unchanged, but its measured bytes now sit in a lazy chunk with its own gate
  scenario (`stitchapi/otlp`).
- **ADR 0012 rule 6 (an adapter package the sweep never reached, 2026-08-28)** —
  `@stitchapi/react-native` exported `assertStreamingPolyfills` and
  `hasStreamingPolyfills`: two bare, non-branded names in an adapter package, which
  [ADR 0012](adr/0012-integration-symbol-naming.md) rule 6 rules out on sight. _Why it
  survived:_ not a blind spot in the rule but in its **scope** — the ADR's conformance
  table swept ten published packages on 2026-06-20, and `@stitchapi/react-native` /
  `@stitchapi/expo` had landed on 2026-06-19, one day earlier. Neither appears in the
  table, so the pair was never adjudicated rather than adjudicated and passed. Rule 6's
  enforcement is a review gate, and there was no review to gate it at. **Fixed** (the two
  fold into one `rnStreamingPolyfills` namespace with `assert`/`has` — the export-surface
  shape of the [P17](#p17--one-canonical-duration-form)/[P25](#p25--one-canonical-size-form)
  entry above and of core's `secrets`: one name per dimension, the verb at the call site,
  rather than two verb-prefixed functions for one question. The `rn` qualifier matches
  `rnStreamAdapter` in the same package.) Hard break, no alias
  ([P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel), `rc` channel); both old
  names are pinned **absent** from the barrel in
  `packages/react-native/test/polyfills.spec.ts`, verified non-vacuous by re-adding the
  old export line and watching the pins fail.
  _Why the qualifier is load-bearing here rather than merely proactive:_ ADR 0012's
  re-export-barrel cost was **live** for this package: `@stitchapi/expo` was
  `export * from '@stitchapi/react-native'`, so the name was republished on a second npm
  surface — one where `expo/fetch` streams natively and no polyfill is ever needed. A bare
  `streamingPolyfills` reaching an Expo import would have been answering about a gap that
  package does not have; the `rn` token says which runtime is being asked about. Since #881
  both barrels are explicit named lists (no `export *`) and expo omits every `rn*` /
  `RnStreaming*` symbol; `packages/expo/test/public-surface.spec.ts` pins the list and the
  absence.

Everything else this section once listed has **shipped** and moved to the record below —
the cross-package `StitchStore`/`StitchLike`/`RequestSeam` clashes (qualified per-framework
and per-ecosystem), `queryOptions`→`stitchQueryOptions`, `OAuth2Opts`/`CookieSessionOpts`,
the anonymous `paginate` shape, the SSE helper, the error-options types, and
`RedisDriver`'s async `close` (`quit` survives only on the upstream client duck-types,
which [P18](#p18--adapter-mirrors-keep-upstream-spelling-house-contracts-use-house-vocabulary)
keeps at their upstream spelling). A backlog that still advertises finished work reads as a
rule nobody enforces.

The shorthand/toggle slots this section once listed as still-to-add have all shipped:
`.inspect(…, opts?: boolean | AtLeastOne<InspectOptions>)` (P12), `idempotency?: boolean |
AtLeastOne<IdempotencyOptions>` (P13-toggle), and `throttle: '2/s'` folding to
`{ rate: '2/s' }` (P14).

**Shipped** — a historical record. Each bullet describes what its rename did **at the
time**, including any `@deprecated` alias it shipped behind. Those aliases are all gone:
the 2026-07-08 hard-break sweep deleted every prior shim ([D5](#0-resolved-decisions)),
and **R7** now flags a `@deprecated` tag reaching a published surface — which is why the
ratchet's baseline is empty rather than full of them. So where a bullet below says an
alias "stays", or that the runtime "prefers `new ?? old`", read it as that migration's
shape, not as today's surface: nothing on the surface carries an alias.

- **P6** `IdempotencyOptions.key`/`CacheOptions.key`→`keyOf`; runtime prefers `keyOf ?? key`.
- **P3** suffix renames (type-only, zero runtime): `CacheConfig`→`CacheOptions`,
  `OAuth2Opts`→`OAuth2Options`, `CookieSessionOpts`→`CookieSessionOptions`,
  `McpServerInfo`→`McpServerOptions`, `LlmConfig`→`LlmOptions`,
  `SignV4Params`→`SignV4Options`, and the read-back `AuthFailureInfo`→`AuthFailureResult`.
  (`OAuth2Opts`/`CookieSessionOpts` are auth-internal — renamed without an alias.)
- **P4** caps → bare nouns: `ReconnectOptions.maxAttempts`→`attempts`,
  `CacheOptions.maxEntries`→`entries`, `paginate.max`→`pages`; runtime prefers the new
  field. (`CircuitOptions.failureThreshold`→`failures` is deferred to the P17 CircuitOptions
  overhaul, where its required-ness + `cooldownMs`/`halfOpenAfterMs` are handled together.)
- **P7** the exported `StatusMatch` (`number | number[] | (status) => boolean`) is the one shape
  for every status-classification slot: `RetryOptions.on`, `throttle.on`, `VerdictOptions.accept`,
  and the auth strategies' `refreshOn` (oauth2 + cookieSession). A bare status is shorthand for its
  one-element list (`404` ≡ `[404]`); additive widening, no alias. Every reader normalizes through the
  shared `acceptsStatus` matcher, hoisted from the engine into `resilience.ts` so `auth` shares it. The
  `T | T[]` list-widening is uniform too — `DriftOptions.ignore` and `CacheOptions.vary` now accept a
  bare string (`'x'` ≡ `['x']`), matching `DriftOptions.severity`; each consumer normalizes to the array.
- **P14** `rateLimit` folded into `throttle` (`throttle.delegate` / `throttle.on`); the top-level
  `rateLimit` is `@deprecated` (runtime prefers `throttle.* ?? rateLimit.*`). `PaginateOptions`
  extracted from the inline `paginate` shape (named + exported). `throttle: { rate, delegate }` is
  the unified envelope — delegate makes the rate inert, now legible within one object.
- **P17 (inputs)** consumer-authored durations de-suffixed and widened to `number | string` (parsed
  by `parseDuration`): `RetryOptions.baseMs`→`baseDelay`, `maxMs`→`maxDelay`;
  `ReconnectOptions.backoffMs`→`backoff`; `OAuth2Options.refreshSkewMs`→`refreshSkew`;
  `CookieSessionOptions.ttlMs`→`ttl`. Each keeps a `@deprecated` `*Ms` alias (runtime prefers
  `new ?? old`). House store contracts use the bare `ttl` param (ms, no suffix): `StitchStore` /
  `RedisDriver` `set`/`increment` and the redis/deno-kv/cloudflare-kv drivers; `verifyStoreContract`'s
  knob is `ttl` (deprecated `ttlMs` alias).
- **P17 (circuit) + P4** `CircuitOptions` overhaul: `failureThreshold`→`failures` (P4),
  `cooldownMs`→`cooldown`, `halfOpenAfterMs`→`halfOpenAfter` (P17, widened to `number | string`).
  `failures`/`cooldown` become type-optional so the `@deprecated` aliases can stand in;
  `createCircuit` throws if neither spelling is set (required-by-design, P15). The
  `StitchConfig.circuit` slot is `AtLeastOne<CircuitOptions>`, so the empty object is rejected (P20)
  while the breaker stays required-by-design.
  **Superseded 2026-09** on the required-by-design half only: `createCircuit` now resolves both to
  house defaults (`5` / `'30s'`) instead of throwing — see the P15 re-decision above and the
  2026-09 record below. The slot type and the tuple shorthand are unchanged.
- **P17 (emitted: waited/elapsed)** `StitchEvent` `progress.waitedMs`→`waited` and `done.ms`→`elapsed`;
  `Throttle.acquire` now returns `{ waited }`. The engine **co-emits** the `@deprecated` aliases for
  back-compat (the type carries both): `done.ms` as a plain literal, `progress.waitedMs` by assignment
  (a helper, so the literal-`*Ms:` lint R2 stays clean). Every first-party sink (core trace/cli/otlp,
  `@stitchapi/pino`/`sentry`/`fastify`/`nest`) reads the canonical field. Parity tested in
  `contract-event-aliases.spec.ts`.
- **P17 (emitted: retryAfter)** `retryAfterMs`→`retryAfter` on the three read-back surfaces that carry
  a parsed `Retry-After`: `RateLimitError`, `StitchEvent.error`, and `AuthFailureResult`. Each co-sets
  the `@deprecated` alias for back-compat (by assignment, R2-clean); the engine/auth set both. Docs and
  the delegate-backoff / cookie-session tests move to the canonical name (alias parity asserted).
- **P17 (mock fixtures)** `MockResponse.delayMs`→`delay` (widened to `number | string`) and the
  adapter-conformance `FixtureResponse.delayMs`→`delay`; both keep the `@deprecated` `delayMs` alias.
  **Unit hazard:** `MockResponse.retryAfter` is **seconds** (it sets the `Retry-After` wire header), so
  it is renamed to `retryAfterSeconds` (deprecated `retryAfter` alias) — the unit is in the name, per
  P17.
- **P17 (internal `*Ms`)** the remaining internal duration fields are de-suffixed (no public alias —
  none are consumer-authored): the `Throttle.acquire` result `{ waited }`, `TotalBudget.total`,
  `parseRate`'s `{ count, per }`, `StitchStats.avg` (the `stitch summary` mean). `Surface.resumeRetryMs`
  →`resumeRetry` keeps a `@deprecated` alias (a `Surface` is the public extension seam). This completes
  the R2 (`*Ms`) clearance; the remaining baseline is R5 (P9/P16) + R6's P20 slots.
- **P5 (success payload `data`)** `value`→`data` on the runtime result envelopes: `StitchEvent.result`
  and `Inspection`. Both co-set the `@deprecated` `value` alias for back-compat (the engine /
  `makeInspection` set both; the trace JSONL caps both keys so the body never leaks uncapped). Stream
  increments keep `chunk`; the Standard-Schema layer keeps spec `value`/`issues`. Every sink/adapter
  (core trace/cli/serve, `@stitchapi/query-core`, all five TanStack/RTK/SWR readers) and the docs read
  the canonical `data`. (Also folds the cross-package done-event `ms`→`elapsed` fixtures missed when
  P17(c) only typechecked core + four sinks.)
- **P5 (`SchemaFingerprint.value`→`token`)** the fingerprint token is renamed off the overloaded
  `value` (P5 reserves `value` for the success payload); all five vendor fingerprint-\* packages co-set
  the `@deprecated` `value` alias, and both the cache-generation deriver and the `verifyFingerprintContract`
  kit read `token` (normalizing either spelling, preserving the `null` ABSTAIN sentinel via a presence
  check, not `??`).
- **P9 (`StitchStore`) + P16 (`queryOptions`)** — first R5 pair. The per-framework query store is
  framework-qualified (ADR 0012 rule 6): `@stitchapi/solid`'s `StitchStore`→`SolidStitchStore`,
  `@stitchapi/svelte`'s →`SvelteStitchStore` (genuinely incompatible — Solid nests `.state`, Svelte is
  a `Readable` — and both collided with core's state-store `StitchStore`). The ADR 0012
  `stitchQueryOptions` rename now covers vue/solid/svelte/angular (was react-only); the bare
  `queryOptions` survives as a uniform `@deprecated` alias (identity-tested) and is **de-listed from the
  R5 watch-list** since it is no longer a competing canonical.
- **P9 (`StitchError` / `StitchErrorLike`)** — second R5 pair. The host adapters
  (express/fastify/nest/next) mis-named their error **duck-type** `StitchError`, shadowing core's real
  `StitchError` **class**. Renamed to `StitchErrorLike` (`Error & { status? }`), matching elysia/hono —
  so bare `StitchError` is now core-only (R5 clears, watch-list unchanged), and `StitchErrorLike` is one
  structural contract across all six host adapters (de-listed from R5, the guard stays — it is
  `stitchError.is` since the 2026-08-28 fold above).
- **P9/P16 (per-request seam)** — third R5 pair. The per-request seam handle is ecosystem-qualified
  per ADR 0012 (extending hono's `HonoRequestSeam`): express `RequestSeam`→`ExpressRequestSeam`, elysia
  →`ElysiaRequestSeam`, fastify `StitchHost`→`FastifyRequestSeam`, nest `StitchHost`→`NestRequestSeam`.
  Each keeps the bare name as a `@deprecated` alias (re-exported with a leading comment in the index
  block, the codebase's established way to keep an alias off R5's name count). Bare `RequestSeam` /
  `StitchHost` are no longer a canonical export anywhere, so both R5 findings clear (watch-list unchanged).
- **P9 (`StitchLike`)** — final R5. It is two deliberate, compatible tiers, not a clash: the canonical
  RICH `(input?) => StitchCallResult<T>` (awaitable + streamable) in `@stitchapi/query-core`, re-exported
  by the five TanStack-family bindings; and an intentional MINIMAL await-only `(input?) => PromiseLike<T>`
  in the three stream-less adapters (swr/rtk-query/vercel-ai), which never call `.stream()`. query-core's
  rich shape is assignable to the minimal one (a real stitch satisfies both), so it is **de-listed**.
  With this, **R5 is fully cleared** — the baseline is now 6, exactly R6's P20 backlog
  (multipart/stream/sse/throttle/hooks/input → `Scalar | AtLeastOne`).
- **P18 (store verbs) + P17 (`ttl`)** the house store contracts speak whole words:
  `RedisDriver.del`→`delete` and `StitchStore`/`RedisDriver` `incr`→**`increment`**, across
  core `memoryStore`/`vaultView`, `@stitchapi/redis` (all three adapters), `@stitchapi/deno-kv`,
  `@stitchapi/cloudflare-kv`, `@stitchapi/react-native` (and `@stitchapi/expo`, which reuses it),
  the `nestBorrowStore` bridge, and `verifyStoreContract`. `ttl` (ms) is now optional on
  **both** verbs — absent means no expiry / no window — so the parameter's optionality no
  longer differs between `set` and `increment`. The upstream mirrors (`IoredisLike`,
  `NodeRedisLike`, `UpstashLike`) keep `del`, and the Lua keeps `INCR`, per P18's first half.
  **No `@deprecated` aliases** — a deliberate hard break on the `rc` channel, where
  [P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel) does not impose one; and
  both are consumer-implemented contracts, which could not have carried an alias in any
  case. (`deno-kv`'s `maxIncrRetries` is untouched here; it is a P4 `max`-prefix
  violation and renames in that slice.)
- **P4 + P12/P14/P20 (`deno-kv` CAS retries)** `maxIncrRetries` — the last `max`-prefixed
  count cap — becomes `retry?: number | AtLeastOne<DenoKvRetryOptions>`, reusing core's
  `retry` vocabulary for the same concept instead of a second private spelling:
  `attempts` (P4 bare noun, total incl. the first), plus a `backoff` envelope for a curve
  the loop never had (folded to `{ curve, base, max }` in the same sweep as core's). A bare number is the P12 dominant-field shorthand
  (`retry: 20` ≡ `{ attempts: 20 }`), and the object form is `AtLeastOne`, so `{}` is a
  compile error (P20). No `on`: a CAS loop retries exactly one condition. Durations parse
  through core's `parseDuration`, now **exported** so a peer package satisfies P17's "one
  shared parser" instead of mirroring the grammar. Backoff stays **off by default** — the
  hot re-read is today's behaviour and flipping it is a separate call.
- **P24 (backoff envelope) + P2 (`backoff` disambiguated)** `RetryOptions`'
  `backoff`/`baseDelay`/`maxDelay` — three flat members configuring one concept, two of them
  sharing a `Delay` suffix — fold into `backoff?: BackoffCurve | AtLeastOne<BackoffOptions>`
  (`{ curve, base, max }`). A bare curve is the P12 dominant-field shorthand
  (`backoff: 'fixed'` ≡ `{ curve: 'fixed' }`), folded by a **nested** `envelope()` call in
  `expandShorthand` so the string never reaches `__config` (P0); `{}` is a compile error (P20).
  Inside the envelope the bounds need no suffix (P1), and `max` bounds a **magnitude**, the case
  P4 leaves it. In the same pass `ReconnectOptions.backoff` — a flat duration, not a curve —
  becomes **`delay`**, so `backoff` names one concept with one value-space across the surface.
  Genuine breaking flat→envelope, no alias (P19, `rc` channel).
- **P24 (refresh envelope)** the auth strategies' `refresh`-prefixed flat members fold into one
  envelope (genuine breaking flat→envelope, no alias): `OAuth2Options.refreshOn`/`refreshSkew` →
  `refresh?: StatusMatch | AtLeastOne<OAuth2RefreshOptions>` (`{ on, skew }`), and
  `CookieSessionOptions.refreshOn`/`refreshWhen` → `refresh?: StatusMatch | AtLeastOne<CookieSessionRefreshOptions>`
  (`{ on, when }`). A bare `StatusMatch` is the P12 dominant-field shorthand for `{ on }`
  (`refresh: 401` ≡ `refresh: { on: [401] }`); a shared `normalizeRefresh` collapses the union to
  the envelope once at construction, and every internal read goes through `refresh.on` (via the
  shared `acceptsStatus` matcher) / `refresh.skew` / `refresh.when`.
- **P24 (Sentry capture)** `@stitchapi/sentry`'s `SentrySinkOptions.captureErrors`+`captureDrift`
  (shared `capture` prefix) fold into `capture?: boolean | AtLeastOne<SentryCaptureOptions>` —
  `capture: true`/omitted keeps the defaults (errors on, drift off), `false` disables both, and the
  `{ errors, drift }` envelope sets them independently. Genuine breaking flat→envelope, no alias.
- **P24 (nest seam)** `@stitchapi/nest`'s `StitchFeatureOptions` feature-seam facets (the `seam`
  config slot + `seamToken`, sharing the "seam" prefix) fold into
  `seam?: AtLeastOne<NestFeatureSeamOptions>` (`{ config?: AtLeastOne<SeamConfig>, token? }`).
  `forFeature`/`forFeatureScoped` read `seam.config` / `seam.token`. Genuine breaking
  flat→envelope, no alias.
- **P24 (cache transform, 2026-08-04)** `CacheOptions.transformVersion`+`trustTransform` — the two
  ways an opaque `transform` clears [ADR 0004](adr/0004-standard-schema-fingerprint-for-cache-invalidation.md)'s
  rung 2 — fold into `transform?: string | number | AtLeastOne<CacheTransformOptions>`
  (`{ version?, trust? }`). A bare tag is the P12 dominant-field shorthand
  (`transform: 3` ≡ `{ version: 3 }`), folded by `expandShorthand` like the other nested scalars, so
  `__config` only ever carries the object form (P0). The precedence that lived only in the resolver
  — `version` wins, and `trust` is then inert — is now a within-envelope rule. The version tag stays
  under `cache` rather than moving beside the closure it versions because it must round-trip as JSON
  (§1) while `transform` itself is function sugar on `__rawConfig`. Genuine breaking flat→envelope,
  no alias. **R8 never flagged this pair** — see its leading-word gap in §7.
- **P25 envelope test (cache fingerprint, 2026-08-04)** in the same sweep, the **whole ADR 0004
  ladder** moves under one `cache.fingerprint` envelope: `version` (rung 1), the `transform` fold
  above (rung 2), and `onUnfingerprintable` → **`fallback`** (rung 5), typed
  `fingerprint?: string | number | AtLeastOne<CacheFingerprintOptions>`. The licence is P25's — an
  envelope is licensed where it **names an unambiguous subject** — and this passes the same test
  `wire` does: every member is a staleness-detection choice, so the name is exhaustive over its
  contents, while `ttl`/`tenancy`/`vary`/`methods`/`entries`/`coalesce`/`keyOf` answer a different
  question (what the key is, how long an entry lives) and stay outside. It is **not** a P24 fold —
  the four fields never shared a prefix, which is why nothing flagged them.

    `fallback` rather than `onUnfingerprintable`: inside the envelope the subject is named once, so
    the member carries only the dimension (P25's `max`/`chars` idiom), and `on*` is the handler
    convention (carve-out (c)) — a policy string wearing it reads as a callback slot. A bare tag is
    the P12 shorthand at **both** depths (`fingerprint: 3` ≡ `{ version: 3 }`;
    `fingerprint: { transform: 3 }` ≡ `{ transform: { version: 3 } }`) — the only two-level fold on
    the surface, and `NestedEnvelopes` carries it to that depth so a misspelling inside either
    envelope is a compile error. Genuine breaking flat→envelope, no alias.

- **P24 carve-out (b) (endpoint slot, 2026-08-16)** the endpoint spellings — `url` vs
  `baseUrl` + `path` — are one capability wearing two spellings, and they **stay flat**, because
  they do not share a level: `SeamConfig` is `Omit<StitchConfig, 'path' | 'url' | …>`, so `baseUrl`
  is cross-cutting seam vocabulary while `url`/`path` are per-endpoint, and that boundary is a
  declarative one-line `Omit` an envelope would turn into a hand-written nested override on both
  types. A P12 shorthand would also read as two different things
  (`endpoint: 'https://api.example.com'` = the whole URL on a stitch, the base on a seam) — the
  [P2](#p2--dont-reuse-one-word-for-genuinely-different-concepts--rename-one) collision an envelope
  is supposed to avoid, not create. What was **missing** is (b)'s own obligation: the dead
  combinations were representable. `stitch({ url: 'https://a.test/x', baseUrl: 'https://b.test' })`
  typechecked and silently dropped the base — the engine's diagnostic fires only when the JOINED
  result is not absolute, so the absolute-`url` case (a fetchable URL aimed at the wrong host)
  passed with nothing said anywhere. **Fixed** — `OneEndpointSpelling<C>` brands `baseUrl`/`path`
  with a `ConfigError` when `url` sits beside them in the same literal, the mutual-exclusion shape
  R8 already recognises, applied on every surface that authors a stitch (`stitch`, `graphql`,
  `download` and their `Seam` members, both overloads). Additive: no rename, no runtime bytes, and a
  repo-wide sweep found zero existing sites to fix.

    Deliberately **literal-only**, unlike its `AnyLayer`/`Layers` siblings: across fragments the two
    spellings are a supported last-writer-wins override (`stitch.ts`'s endpoint-slot reconcile), and
    a seam supplying `baseUrl` while one member supplies an absolute `url` is the ordinary way to
    point a single endpoint off-origin — a composed read would reject it. **R8 never flagged this
    group**: `url`/`baseUrl`/`path` share no leading-word prefix, the same gap recorded above for
    `total`/`perAttempt` and the cache-transform pair. One consequence is recorded with it:
    `PathVarsOf`'s `path`-wins-over-`url` tie-break reads the literal `C`, so the pairing it
    arbitrates is no longer reachable through any authoring surface — it survives for configs
    arriving by cast or widened fragment, and its assertion moved onto `InputOf` directly
    (`path-vars.test-d.ts` case 8).

- **P20/P12/P13 (empty-object rejection)** the five bare all-optional `StitchConfig` slots R6 flagged
  now type their object form so `{}` is a **compile error**: `hooks?: AtLeastOne<Hooks>` and
  `input?: AtLeastOne<InputSchemas>` (no scalar); `multipart?: MultipartNesting | AtLeastOne<MultipartOptions>`
  and `stream?: StreamDecode | AtLeastOne<StreamOptions>` (P12 dominant-field scalar); and
  `sse?: boolean | AtLeastOne<SseOptions>` (P13 toggle). `expandShorthand` folds each scalar into its
  envelope at compose time (`multipart: 'dot'` → `{ nesting }`, `stream: 'ndjson'` → `{ decode }`,
  `sse: true` → `{ reconnect: true }`; `sse: false` clears the slot), so the engine and `__config`
  only ever see the object form. **R6 clears** — the baseline is now **0**.

- **Export-surface fold (conformance kit, 2026-08-28)** — the third application of the fold the
  token grammars started (`parse*` → `duration`/`size`/`rate`, recorded above) and `secrets`
  continued. **No numbered principle governs this one, and none is claimed.**
  [P24](#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope) is written about
  **fields** in a house contract and **R8** enforces it there; neither reaches the names on a
  barrel. The argument is P24's read one level out — a shared prefix across sibling names means the
  prefix is the subject and the suffixes are its members — but it is applied here by judgement, as
  the two folds before it were, not by a rule that covers it.
  `stitchapi/testing` had the clearest instance left: four identical `verify<Seam>Contract`
  functions of one shape (`(impl) => ContractReport`), plus `assertConformance` and
  `adapterContractFixture` — six names a vendor reads to make **one** decision, "does my seam
  comply". Note that this family is **not** an instance of R8's leading-word gap recorded above for
  `total`/`perAttempt`, the cache-transform pair and the endpoint slot: these names share a leading
  word, `verify`, so a hypothetical R8 pointed at exports would have bucketed all four. It would
  have bucketed them **under the verb** — the one dimension that is identical across the group and
  therefore carries no information — and proposed folding on it. The tell that the seam is the real
  dimension came from elsewhere: the module's own docblock named the group by wildcard (_"the
  relevant `verify*Contract` function"_), and a name you can only write with a glob is a dimension
  the export names are refusing to carry.
  **Fixed** — one `conformance` namespace with `store` / `adapter` / `sink` / `fingerprint` /
  `assert` / `fixture`. The dimension is the **seam**, and it was already discriminated in the
  return value: `ContractReport.seam` carries exactly those four values, so the fold only makes the
  export surface agree with the report every one of them already produced. Hard break, no alias
  ([P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel), `rc` channel); the six old names
  are pinned **absent** in `public-api-surface.spec.ts` beside the parsers and the secret functions,
  and the namespace is pinned as a whole rather than member-by-member.
  _Why `fixture` is inside:_ it is the one member that is not a verifier, and the test applied was
  whether the name is **exhaustive over its contents** — not whether the members share a signature
  (`secrets` already holds a registrar, a predicate and a transform).
  `adapterContractFixture` is the SERVER half of the adapter contract, the pure function
  `conformance.adapter` verifies a transport against, and it has no use apart from it — the same
  pairing that put `format` beside `parse`. Left standalone it would have been one loose
  `*Contract*`-spelled name beside the namespace that absorbed the other five, which is the state
  the fold exists to end.
  _Cost, and why this seam first:_ genuinely zero. `stitchapi/testing` is imported by `*.spec.ts`
  and never reaches a production bundle, and the subpath is not size-gated — measured both sides,
  and all three scenarios the gate does cover are byte-identical (whole entry 24.60 KB,
  `import { stitch }` 21.82 KB, `stitchapi/auth` 5.22 KB). The implementations stay plain module
  functions in `testing.ts`, so the namespace is a thin facade rather than an object welding six
  functions onto a consumer's path.
  _The one hazard worth recording:_ the churn was ~50 files and all but three were mechanical. A
  namespace-valued export is **invisible to a flat `Object.keys` scan**, and three scenario proofs
  enumerate the runtime export surface to prove an ABSENCE — that nothing verifies an inbound
  signature, that nothing names a fixture's recording date, that no verifier faces a vendor. Two
  read the live module and now descend one level into namespace exports; the third grepped the
  source for `export function verify…` and now reads the facade instead. Left alone, all three
  would have kept passing while measuring less, which is the failure mode a fold like this
  introduces anywhere an absence is proved by enumeration — in this repo or in a consumer's.
- **No numbered rule — an export-surface fold (the query key, 2026-08-28)** — this entry cites no
  principle, because none reaches it.
  [P24](#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope) is the closest in
  spirit — members sharing one subject fold into one envelope — but it governs **config fields**,
  and R8 enforces it by reading a package's option _types_. A **barrel** is outside both its
  wording and its lint, so nothing flagged this and nothing would have. What the fold follows is
  precedent, not a rule: the **P17/P25 encode-direction** entry above
  (`parseDuration`/`parseBytes`/`parseRate` → `duration`/`size`/`rate`) and core's redaction hatch
  (`registerSecretKey`/`isSecretKey`/`redactSecretsDeep` → `secrets`). Recorded here so the third
  instance of a pattern with no rule behind it is at least written down; whether it earns a
  numbered principle is a separate call.

    `@stitchapi/query-core`'s `deriveQueryKey`/`nameOf`/`keyInputFor` were three verb-prefixed
    names for one two-segment tuple, and their own JSDoc said as much — "the first segment of a
    derived query key", "the second segment" — while `deriveQueryKey` wore the exact
    `parseDuration` shape the grammars had already moved away from. **Fixed** — one `stitchKey`
    namespace (`of`/`name`/`input`), the segment named at the call site. Hard break, no alias
    ([P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel), `rc` channel); the three old
    names are pinned **absent** in `packages/query-core/test/query.spec.ts`, which is where a
    fold's pins live for a package with no `public-api-surface.spec.ts` of its own.

    _The re-export surface is the whole point:_ this fold differs from its two predecessors in
    that the trio did not sit on one barrel. `@stitchapi/react`, `/vue`, `/svelte` and `/angular`
    each re-exported all three wholesale, so one derivation carried **fifteen** public names, and
    a rename that reads as a three-name change is a five-package change. Nothing measures that —
    R8 reads one package's config types, and no gate reads a re-export chain — which is the
    argument for recording it here. The pin sits in query-core alone and still covers all five:
    the four bindings re-export **from** this package, so a name absent here cannot reappear on
    theirs. `@stitchapi/solid` is the fifth binding and re-exports only the adapter; that
    divergence predates the fold and is left standing.
    _Why `stitchKey` and not `queryKey`:_
    [P22](#p22--a-standards-interop-contract-uses-the-standards-field-names) keeps TanStack's own
    field names verbatim **inside** the options object — `queryKey` and `queryFn` are theirs — which
    is precisely why the export beside it may not take that word. A bare `queryKey` export sitting
    next to a `queryKey` field that means something narrower is the
    [P2](#p2--dont-reuse-one-word-for-genuinely-different-concepts--rename-one) collision that made
    the adapter `stitchQueryOptions` rather than `queryOptions`
    ([ADR 0012](adr/0012-integration-symbol-naming.md)). P22's carve-out is scoped to the interop
    _payload_, not to the vocabulary around it; the absence of a bare `queryKey` is pinned with the
    fold so the shorter spelling cannot arrive later for symmetry.
    _The facade obligation, and its measured price:_ a namespace object does not tree-shake, so the
    three implementations stay plain module functions and the namespace is a thin `as const` facade
    over them, with query-core's own call sites on the functions. Measured both sides: query-core's
    entry does not move (1598 → 1597 B gzip) and its `createStitchQuery`-only and
    `stitchQueryOptions`-only scenarios are byte-identical, but the React and Vue **hook-only**
    scenarios grow **+43 B gzip each**, because those two bindings sanitise their dep key through
    the grammar across a package boundary and so retain the whole namespace. Cross-package, a
    consumer gets the namespace or nothing — the same trade `secrets` made when query-core moved to
    `secrets.has`. Recorded here rather than rounded to "free".

- **The export-surface analogue of P24 (secret redaction, 2026-08-28)** — P24 folds a shared
  field-name prefix in a house **contract** into an envelope. The barrel states the same rule for
  **exports** in prose rather than as a numbered principle — "one name per dimension, the direction
  named at the call site, rather than a barrel of six verb-prefixed functions" — and #753 acted on
  it for the token grammars. `registerSecretKey` / `isSecretKey` / `redactSecretsDeep` were the
  same shape left unswept: three verb-prefixed names on the root barrel for one denylist.
  **Fixed** (replaced by a single `secrets` namespace — `secrets.register` / `secrets.has` /
  `secrets.redact` — following the `duration`/`size`/`rate` shape). Hard break, no alias
  ([P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel), `rc` channel); the three old
  names are pinned **absent** in `public-api-surface.spec.ts` beside the parsers, so an alias
  cannot drift back and leave two spellings of one call.

    **No ratchet could have found this, on two independent counts.** R8 scans exported `interface`
    bodies for config **members** — a barrel export list is not in its domain at all. And even on
    its own axis it would have missed the group: the shared subject **trails**
    (`…SecretKey`/`…SecretsDeep`) while the leading words are three different verbs, which is
    exactly the documented leading-word gap recorded above for `total`/`perAttempt` and the
    cache-transform pair. Found by reading, as that note says this class must be.

    _Why a namespace is licensed here_ ([P25](#p25--one-canonical-size-form)'s "an envelope is
    licensed where it names an unambiguous subject"): `secrets` groups by **category** — every
    member is an operation on the one secret-key denylist — so the name is exhaustive over its
    contents, the same test `wire` passes and a phase envelope like `request` fails.

    _The bundle objection, measured:_ a namespace object does not tree-shake — esbuild will not
    split an object literal to drop a dead property — so the fold is only free if the members are
    already co-live. They are: `auth.ts`, `trace.ts` and `stitch.ts` import the **functions** from
    `util.ts`, never the barrel, so the namespace is a thin facade over plain module functions.
    `import { stitch }` is unchanged at 21.82 KB gzip and the whole entry moves 24.59 → 24.60 KB;
    no budget raise. The same facade discipline is what recovered the token grammars' regression.

    _One caveat had to move rather than be dropped:_ the old predicate's name implied it answered
    about headers, and it does not — `secrets.has('authorization')` is `false` even though every
    built-in sink redacts that header (`redactHeaders` widens that one, at the sink boundary). A
    verbose name carrying a warning is still a warning that must be repeated at each call site; it
    now sits once on the namespace's JSDoc and once in the reference page, the same relocation
    `size` made when it stopped being `parseBytes`.

- **P16 (the seam-only config slot, 2026-09-03)** — the rule's projection clause says a config
  field is added to `StitchConfig` and **projected** (`SeamConfig = Omit<StitchConfig, …>`),
  never re-declared per surface. One field was: `secretStore`, the hardened backend for the auth
  vault, declared on `SeamOptions = SeamConfig & { secretStore?: StitchStore }`. The cost was not
  aesthetic. Three surfaces type their config slot as `SeamConfig` and therefore could not reach
  the capability at all: a standalone `stitch()` (the engine built `vaultView(store)` with no
  hook, so an RN app wanting SecureStore for its session cookie had to adopt a seam), fastify's
  `seamConfig`, and a nest **feature** seam's `config` — while nest's `forRoot` had it only
  because `StitchModuleOptions extends SeamOptions`. **Fixed** — `vault?: StitchStore` on
  `StitchConfig`, and `SeamOptions` **deleted** (with nothing left to add, the second type was
  itself the defect). Hard break, no alias
  ([P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel), `rc` channel).
  _The name came from the codebase._ ADR 0002 §4, `SharedRuntime.vault`, `AuthContext.vault`, the
  redaction drop-list and the docs all called this the **vault**; only the option that configured
  it said `secretStore`, so its JSDoc had to translate — "Backend for the vault" — which is the
  tell ([P1](#p1--one-word-one-concept-one-value-space): one concept, one word). The config slot
  names the **backend**, the runtime the namespaced **view** over it — the same two layers `store`
  already spans, not a [P2](#p2--dont-reuse-one-word-for-genuinely-different-concepts--rename-one)
  collision.
  **No ratchet could have found it, on two counts** — the same pair the `total`/`perAttempt` entry
  records. `SeamOptions` is a `type X = A & { … }` **intersection literal**, which no member rule
  scans (the limitation is written into `check-contract.mjs` itself); and even scanned, **R8** needs
  a shared _leading_ word, while `store`/`secretStore` share a trailing one. The gate is now a
  type-level assert instead of a lint: `Exclude<keyof Parameters<typeof seam>[0], keyof StitchConfig>`
  must be `never` (`extends-inference.test-d.ts` §8b), so the next seam-only slot fails to compile
  rather than shipping a capability three surfaces cannot name.
  _Redaction came for free, by construction:_ adding the slot to `StitchConfigAnatomy` as
  `dropped: 'redact'` broke `contract-p0.spec.ts` until the fixture sampled a live `vault` — the
  anatomy doing exactly the job [§7](#7-enforcement)'s note describes, a new must-not-appear slot
  caught at compile time rather than by review.

### 2026-09 pre-release audit (the last window before the stable tag)

An exhaustive pass over the published surface, run against a gate that had itself gone stale.
Everything below is **landed**; recorded here so the next audit does not re-derive it. All
breaks are hard breaks, no aliases
([P19](#p19--the-alias-obligation-is-scoped-to-the-ga-channel) — still pre-stable).

- **P15 (circuit defaults)** `createCircuit` resolves `failures`/`cooldown` to `5` / `'30s'`
  instead of throwing; both stay optional, the slot type and the `[failures, cooldown]`
  shorthand are unchanged. The rule is not amended — the slot is re-decided against it, with
  the reasoning under [P15](#p15--required-fields-are-deliberate-and-get-a-namedpositional-shorthand--not-silent-defaults).
- **P20 (`{}` at the remaining slots)** `StitchConfig.extends` narrows
  `Partial<StitchConfig>` → `AtLeastOne<StitchConfig>` in both the single and list forms (the
  `Fragment` alias in `stitch.ts` follows); `SecurityScheme`'s oauth2 arm makes
  `flows.clientCredentials` **required**, so `flows: {}` is a type error; and the `bind` helper
  on the **sse / stream / graphql / llm** surfaces takes `Seam | AtLeastOne<SeamConfig>`, so
  `bind({})` no longer type-checks and silently constructs a second runtime — the all-defaults
  spelling is `bind(seam())`.
- **P20 + P13 (fastify, one seam slot)** `seamConfig` is **gone**: `seam` is the single field,
  taking either a prebuilt `Seam` or `AtLeastOne<SeamConfig>`, discriminated at runtime by
  core's `isSeam()`. `FastifyStitchPluginSeamOptions`/`…ConfigOptions` become
  `FastifyStitchPluginBorrowOptions`/`…BuildOptions` (`FastifyStitchPluginOptions` keeps its
  name as their union). `logger` moves off the shared base onto the **build** arm only, with
  `logger?: never` on the borrow arm — `stitchPlugin({ seam: prebuilt, logger: true })` is now a
  compile error rather than a silent no-op (P13: a toggle must enable something), and its JSDoc
  states the real rule instead of the old "ignored when the prebuilt seam has its own trace".
- **P1 (one word for the concurrency budget)** `StitchStore.lease`'s third parameter is
  `concurrency`, not `limit`, matching the `throttle.concurrency` authoring slot — through
  `memoryStore.lease`, the `vaultView` forwarder, `createStoreThrottle`'s local, `RedisDriver.lease`
  and all three bundled redis adapters (`fromIoredis`/`fromNodeRedis`/`fromUpstash`), and
  `denoKvStore`'s implementation.
- **P1 (the time seam)** `AsyncStorageStoreOptions.now?: () => number` → `clock?: Clock`
  (defaulting to `systemClock`); `ExpoSecureStoreOptions` is an alias of it and inherits the
  change with no re-declaration, pinned by test.
- **P1 (drift level)** `DriftOptions.severity` → `level`, matching `DriftFinding.level`. The
  narrow type is derived — `Exclude<DriftLevel, 'error'>` — and the re-declared `DriftSeverity`
  alias is deleted, so there is one spelling and one value-space.
- **P18 (redis lease pair)** `RedisDriver.releaseLease` → `release`, the word
  `StitchStore.release` already uses for the same operation; the JSDoc that defended the
  divergence is replaced by the reasoning for the rename.
- **P3 (conformance fixture)** `FixtureResponse` → `FixtureResult`. It is house-coined (it
  carries the house-only `delay`), so the banned `*Response` suffix applies and the
  produced-shape suffix is `*Result`. `delay` deliberately stays a raw-ms `number`: core
  **produces** it, which is P17's emitted complement, not its widening clause.
- **P5 (item payload words)** `@stitchapi/download`'s `ItemResult` uses the house pair —
  `value` → **`data`** on the fulfilled arm, `reason` → **`error`** on the rejected arm
  (`classifyFailure`'s first parameter is renamed to match; the positional signature is
  unchanged).
- **P6 / P24 (derivation-function convention)** `CookieSessionOptions.loginInput` →
  **`credentialsOf`** — the `Of` suffix says it is a function, the stem says what it returns.
  This also **dissolves the `login`-prefix P24 group**, which had been carrying a lint
  carve-out to stay flat; `login` itself is unchanged.
- **P8 (deliberate divergence, declared on both sides)** `BackoffOptions.base`/`.max` now carry
  a DELIBERATE DIVERGENCE paragraph naming `@stitchapi/deno-kv`'s 5ms / 250ms resolution of the
  same exported envelope, and deno-kv's `DenoKvRetryOptions.backoff` carries the reciprocal
  cross-link (its own bounds against core's 100ms / 10s). The reason is one sentence in both
  places: a compare-and-set re-read of a local KV cell wants a de-phasing tick, not a network
  recovery window. deno-kv keeps core's shared `BackoffOptions` rather than declaring its own.
- **P10 (download error taxonomy)** `DownloadCancelledError` and `DownloadIdleTimeoutError`
  extend `StitchError` (the `RateLimitError` precedent), inheriting
  `status?`/`attempts`/`body?`/`url?` and keeping `name` as the discriminator. **An
  `instanceof` chain testing both must test the subclass first.** And on P10's second half — no
  field reachable only through `.cause` — a stalled item now settles with the
  `DownloadIdleTimeoutError` **instance** the batch raised, so `ItemResult.error instanceof
DownloadIdleTimeoutError` and `.idle` read directly off the settled item. `toStitchError`'s
  `instanceof StitchError` pass-through is load-bearing for this and says so.
  `DownloadCancelledError` was checked for inertness and is **not** inert — the `cancelled` arm
  deliberately carries no `error`, but the instance is the abort reason on the item's signal and
  reaches a caller's `hooks.onError` as `ctx.error` — so no de-export is owed.
- **P11 (async/sync parity)** `serveStdio(...)`'s `close` is `() => Promise<void>` like every
  other `close()` on the surface, and its anonymous return shape is promoted to an exported
  **`StdioHandle`** (the `ServeHandle` precedent).
- **P14 / P16 (auth option-type parity)** `ApiKeyOptions` is exported, like every sibling auth
  builder's option type; the JSDoc sentence claiming none of them were exported is replaced with
  the parity argument, which now runs the other way.
- **P17 (test-kit durations)** `ManualClock.advance` takes `number | string` and parses the
  token **before** the arithmetic, so `clock.advance('30s')` moves virtual time 30000ms instead
  of string-concatenating. `SseFixtureEvent.retry` takes `number | string`, parsed at the single
  write site in `frameSse`, so a fixture `retry: '3s'` reaches the wire as `retry: 3000` rather
  than the `retry: 3s` the SSE grammar silently ignores; an unreadable token now emits **no**
  `retry:` line rather than a dead one.
- **P24 (inertness, carve-out (b))** the three postMessage verb option types
  (`RequestOptions`/`EmitOptions`/`EventsOptions`) no longer inherit `StitchConfig.adapter` —
  which the engine can never call here, since `cfg.kind.execute ?? rt.adapter` always resolves to
  the surface's `execute` — and they share one base alias `PostMessageVerbConfig` so they cannot
  drift apart. Same rule, same release: `@stitchapi/shell`'s `ShellOptions` omit widens to
  `Omit<StitchConfig, 'kind' | 'wire' | 'adapter'>`, so a transport can no longer be passed to a
  surface whose `execute` replaces it.
- **P16 (SSE consume loop must survive a throw)** express's `streamStitchSse` gained the peers'
  `catch` arm before the `finally`: `error.observe?.(err)` fires, a named `event: error` frame is
  written while the connection is live (generic token by default, `error.data` on opt-in; both later settled by #868, see P16), and the response is **ended** instead of the promise rejecting out of the Express
  handler.
- **P9 / P16 (one capability, one name; the divergent side is qualified)** three moves that read
  as one rule. `@stitchapi/next` renames `SseResponseOptions` → **`StreamStitchSseOptions`**, the
  spelling the other five SSE-capable hosts already ship. `@stitchapi/express` splits the name it
  had overloaded: `StreamStitchSseOptions` is now the bare `SseEmitOptions` alias the peers ship,
  and the Express-only `req` fallback moves to a new exported
  `ExpressStreamStitchSseOptions = SseEmitOptions & { req?: Request }`, which is what
  `streamStitchSse` accepts. `@stitchapi/vue` renames `UseStitchOptions<T>` →
  **`VueUseStitchOptions<T>`** (declaration + all 7 uses), following its own
  `VueUseStitchResult` precedent — react keeps the bare name as the reference declaration,
  because it carries the react-only `deps` and react-native/expo republish it through
  `export *`. The interface's JSDoc, which had asserted nothing about its own name, now records
  the qualification rationale, and vue's README gained the Options section it never had.
- **P16 (principal resolver parity)** nest's `StitchScopedFeatureOptions.principal` widens to
  `(req: any) => string | undefined` and the request-scoped factory branches —
  `const id = opts.principal(req); return id !== undefined ? base.as(id) : base;` — so an
  anonymous request falls back to the unbound base seam, the behaviour express and fastify
  already document. Member JSDoc, `forFeatureScoped`'s JSDoc, the inline factory comment and the
  README example (`req.user?.tenantId ?? 'anonymous'` → `req.user?.tenantId`) all follow.
  _Changed 2026-12-25:_ Nest resolves the principal before guards run, so `undefined` there more
  often means "too early" than "anonymous". `forFeatureScoped` now fails such a request unless
  `anonymous: true` allows it. The signature stays the same as on the other hosts.
- **Stale doc, flagged rather than swept** the redis README claimed "**Concurrency limits stay
  in-process** (a shared store distributes the rate budget, not the concurrency semaphore)",
  which [ADR 0025](adr/0025-fleet-wide-concurrency-by-lease.md) made false — all three bundled
  adapters implement the lease pair and `redisStore` forwards it. Corrected to say `concurrency`
  is fleet-wide.

**And the gate itself.** The same audit re-derived all 77 allow-list entries in
`check-contract.mjs` and found that a third of the recorded rationales described a tree that no
longer existed, plus four defects in the gate's own mechanics — the reason those entries could
rot unnoticed. Both halves are recorded in [§7](#7-enforcement) under _The 2026-09 gate
reconciliation_.

## 7. Enforcement

[`scripts/check-contract.mjs`](../scripts/check-contract.mjs) is a **ratchet**, run as
`pnpm check:contract` in `lefthook` (pre-push) and `verify.yml` — the same wiring as
`check:exports` / `check:release`.

- It scans the published packages' public surface and reports contract violations.
- The baseline
  ([`scripts/contract-violations.baseline.json`](../scripts/contract-violations.baseline.json))
  was **zero from the 2026-07-08 sweep**; the same-day P24 addition
  ([§6](#6-migration-record-2026-07-08-hard-break-sweep)) briefly carried one
  pre-existing real match it had not yet fixed, since converted; the 2026-08-04 **R9**
  addition found one more (`Surface.resumeRetry`) and fixed it at the source rather than
  baselining it — the baseline is **zero again**, and the lint fails on **any** new
  violation. Two of the first three rule additions turned up a pre-existing match, which is
  the argument for writing the gate with the rule rather than after it; the third,
  **R10** (2026-08-06), landed **green** — the P4 sweep it gates had already been done by
  hand, so it is a regression guard, not a fix. **R11** (2026-09-04) makes it three of four:
  its one match, `BatchProgress.ratePerSec`, was found by a by-hand census days earlier and
  fixed in the very commit that adds the rule, so R11 too enters at **zero** — but as the
  guard for a defect the surface had actually shipped, not a hypothetical one. **R12**
  (2026-10-01) enters at **zero** for a different reason: the tier it gates is new, so the
  tags land in the same change as the rule. The ratchet
  mechanics
  stay (mirroring the repo's ESLint-suppression ratchet) purely as the shrink-only
  guarantee: the surface can only get more consistent, never less.
- Rules implemented (high-precision, source-text level): **R1** banned type-name
  suffix (P3) — input-side `*Opts`/`*Info`/`*Params`/`*Config` **and** produced-side
  `*Return`/`*State`; **R2** any `*Ms`-suffixed duration field, input or emitted
  (P17); **R3** function-typed `key` (P6); **R4** a `scope: 'stitch'|'host'` pool
  overload (P2); **R5** the same identifier exported by ≥2 published packages
  (P9/P16), against an allow-list of the blessed one-declaration-site re-exports and
  identical-by-design host envelopes. It reads **every entry point** in each package's
  `exports` map (all 17 of core's, not just the root barrel) and expands a
  **relative** `export * from` — both fixed 2026-09, see the reconciliation note below;
  a **cross-package** `export *` is deliberately not expanded, since a blanket
  republication of a sibling cannot introduce a divergent shape, while a **named**
  cross-package re-export counts as an export, except where the script's
  `VERBATIM_REPUBLISHED` table records it (react-native and expo republishing react's
  `UseStitchResult`/`UseStitchOptions`) and the re-export verifies as verbatim from the
  recorded source; **R6** a consumer-input slot — top-level, nested,
  or **inherited** — with an all-optional bag in **any arm** of its union, so `{}`
  type-checks (P20); the bag is resolved across files within a package and against
  core's, through `extends` including a non-exported base, and through **one level** of
  `type` alias (`type X = A | Bag` makes `X` admit `{}`) — one level and against
  interfaces only, so an alias naming another alias does not chain. What it still cannot
  see is a bag reached through an alias in a container **outside** the `*Options` +
  blessed `*Config` family: `MockRoute.respond: MockResponder` resolves the alias now but
  `MockRoute` is not an `*Options`, so it stays under-flagged (#564) — widening that
  filter is the 23-findings/20-noise experiment the family exists to prevent;
  **R7** a `@deprecated` JSDoc **tag** on a published surface (at tag position inside
  a block comment — prose that merely names the marker is documentation, not a shim) —
  the surface is shim-free since the sweep, so a post-GA deprecation alias (mandated by
  P19) enters the baseline **deliberately** for its cycle and is flagged until the
  major removes it;
  **R8** a shared leading-word prefix across ≥2 flat members of the same exported
  interface, not on the curated allow-list of verified foreign-mirror,
  discriminated-union, and P12 dominant-field pairs (P24) — high-precision by
  construction: the conventional `on*`/`is*`/percentile prefixes are structurally
  excluded before grouping, and every remaining match is either fixed at the source
  or gets a one-line-rationale allow-list entry, never silently dropped;
  **R9** a consumer-authored duration or byte size typed `number` with no `string` arm
  (P17/P25), plus the reverse — a `chars` code-unit cap that grew one. Type info is not
  needed because two source-text signals carry it: a **closed, curated member
  vocabulary** (`ttl`, `timeout`, `total`, `each`, `delay`, `idle`, `cooldown`, `skew`,
  `after`, `base`, `max`, `lease`, `resumeRetry`)
  and P3's own `*Options` = consumer-input signal, which excludes every produced shape
  **by name** so the emitted complement can never be flagged. A vocabulary rather than a
  name pattern because the one thing that must not be caught is a **count**, and P4
  already guarantees the two never collide: a count is a bare plural, and `max` is
  reserved for a magnitude. The scan additionally covers the consumer-implemented seams
  (`Surface`, `Adapter`, `TraceSink`, `AuthStrategy`), where the authored value is a
  **return** rather than a field — the position the 2026-07 sweep's end-user-config
  checklist missed. Adding a name to the vocabulary is a contract decision; the added
  entry is reviewed like an allow-list entry, in the other direction.
  **R10** the cap vocabulary (P4/D2) — a `max` cap, bare or prefixed, on a consumer-input
  envelope, unless it is on a curated allow-list of **verified magnitude ceilings**
  (`BackoffOptions.max`, `ServeBodyOptions.max`, `ShellBufferOptions.max`, one reason each);
  plus any `*Threshold`, which P4 grants no carve-out. It reuses R6's container filter — the
  same `*Options` + blessed `*Config` family, `*Like` excluded — and that reuse **is** the
  precision guarantee rather than a convenience: P4 itself blesses `max*` on the resolved
  internals, and those sit outside the envelope family by name. Inherited members are scanned
  like R6's, reported once at the declaration site. This is the rule the 2026-07-31 sweep
  wanted and did by hand; measured against history it reproduces that sweep's own list
  (`CacheOptions.maxEntries`, `ReconnectOptions.maxAttempts`, `CircuitOptions.failureThreshold`,
  `DenoKvStoreOptions.maxIncrRetries`, `RetryOptions.maxMs`/`maxDelay`) on the trees that
  carried them, and finds nothing on today's surface.
  **R11** a number-typed field or parameter whose trailing camel word is a **unit**
  (`Sec`, `Seconds`, `Bytes`, `Kb`, `Nanos`, …) — P17's rule for every unit except the `Ms`
  that **R2** owns, so one defect is reported once. It is R2's file-level scan, not an
  interface walk, because P17 binds a parameter of an exported function as well as a field.
  Precision comes from a **numeric type gate** instead of a container filter: a unit only ever
  qualifies a number, which separates `payloadBytes: number` (a count) from
  `magicBytes: Uint8Array` (a payload) with no type info, and an aggregate type is skipped
  rather than guessed at. Only a **compound** name matches — a bare lowercase `chars`/`bytes`
  is P25's blessed inner-cap spelling, where the envelope names the subject and the field names
  the dimension. `Min`/`Mins` are deliberately left out (`poolMin` is a minimum, not minutes);
  OTLP's `*UnixNano`/`*UnixSeconds` instants take R2's carve-out. One allow-list entry today:
  `retryAfterSeconds`, the `Retry-After` delta-seconds P17's unit-hazard clause already names.
  **R12** the experimental tier (P26), held to its member table in both directions and to the
  tier's edge. The table is **this file's**: the script reads the backticked first column between
  the two marker comments in P26, so there is no second list to drift — a surface joins or leaves
  the tier by editing that table and nowhere else. Each row resolves to its entry points
  (`stitchapi/<subpath>` through that one key of core's `exports` map; `@stitchapi/<name>` through
  the **union of every key** of that package's `exports` map, so a second entry point cannot hide
  an untagged file — a key the gate cannot follow to a source file is itself a finding), and then:
    - **(a)** every symbol the entry exports carries `@experimental` at tag position in the
      JSDoc above **each of its public declarations**. The set is followed through direct
      declarations, `export { … }` lists (taking the post-`as` name) and relative `export *` /
      `export { … } from` chains to where each symbol is declared, so a barrel cannot hide an
      untagged symbol. A function with overloads has one public declaration per overload
      **signature**, and each carries the tag, because TS hover and deprecation-style tooling
      resolve per signature; the implementation signature (the one with a body, once overload
      signatures exist) is exempt. A re-export of **another package's** symbol is a finding,
      because the tag cannot ride it.
    - **(b)** an `@experimental` tag anywhere in a published package's `src` that is not on a
      declaration of a listed surface is a finding — on a stable symbol, on a member or
      parameter, or on a helper no entry exports. That is the half that keeps the table the
      only way into the tier.
    - **(c)** no published `src` file outside a member imports a member module or a member
      package — relative or bare, static or dynamic, `import type` included. A member is its
      entry files plus every file that declares one of its exports (for a member package, every
      file in its `src`), and a member may import another member. This is the half of P26 that
      keeps a stable surface from re-exporting or naming an experimental symbol: naming a symbol
      takes an import, so the import graph is enough and no type checker is needed.
      `export { all } from './pipe'` added to core's root barrel fails it.

    R12 is the one rule with **no baseline**. Every other rule can carry a reviewed, written-down
    exception; P26 cannot, because the tier is a promise to consumers and an untagged symbol on
    an experimental surface is wrong the day it lands. `--update` leaves R12 findings out of the
    baseline (and exits non-zero while any exist), and a baseline file that lists one is rejected.

    A table that yields no rows, a row that resolves to no entry point, and an `exports` key
    whose source cannot be read are each a finding, so a typo cannot turn the rule vacuous. Like
    the rest it is source-text: comments, strings and regex literals are blanked before any
    pattern runs (a JSDoc example in `postmessage.ts` and the code a generator emits in
    `gen-openapi.ts` both spell `export const …`), and a file whose braces do not balance after
    blanking is reported as a scanner fault rather than trusted. What it does **not** see is
    stated in P26: the banner, the inline notes on pages that teach a member and the CLI clause
    are prose or flags, not declarations, and (c) reads imports, so a hand-written ambient
    declaration restating an experimental type inside a stable package would not trip it. R12
    enters at **zero**, and it is verified
    non-vacuous on every run rather than once: `scripts/check-contract-selftest.mjs`, which
    `pnpm check:contract` runs after the gate, builds a miniature repository and applies one
    mutation at a time — removing a tag, tagging a stable symbol or a member, tagging only the
    first or only a later overload, tagging only the implementation, leaving a second entry
    point untagged, dropping or mistyping a table row, removing the markers, hiding an untagged
    symbol behind `export *`, re-exporting another package's symbol, importing a member from a
    stable file, and baselining an R12 finding — and fails if any of them stops failing.

- Deferred to a type-aware phase (needs the TS checker, not regex): full
  same-name-different-**shape** detection, default-value inversion (P8), and the
  **parse half** of P17/P25 — R9 pins the type, but whether the widened value actually
  reaches `duration.parse`/`size.parse` before a sleep or comparison is dataflow, and a
  widened type over an unparsed read site is the silent-collapse bug (#609); the parse
  is pinned behaviourally by test instead. Tracked as comments in the lint. R8, R9 and R10
  are also source-text-only in a second sense — they scan exported `interface` bodies,
  not `type`-literal object shapes or class fields, which is why `SurfaceOutcome.after`
  (a union member) sits outside R9's reach; no R8 group was found in either at the
  2026-07-08 audit, but a future one wouldn't be caught until it grows an `interface`.
- **R10 would not have caught its own motivating case, and that is worth writing down.**
  The 2026-07-31 sweep found `LlmOptions.maxTokens` / `LlmRequest.maxTokens` by hand; replayed
  against the trees that carried them, R10 reports neither, for two separate reasons already
  listed above. `LlmOptions` was `type LlmOptions = Partial<Omit<StitchConfig,'kind'>> & { … }`
  — a **`type`-literal**, not an `interface`, so no member rule sees it. `LlmRequest` **is** an
  exported interface but is not `*Options`, so the container filter rejects the container —
  the same blind spot as `MockRoute.respond` (#564 item 2). R10 is therefore a real guard over
  the `interface`-shaped `*Options` surface, which is where P4's whole resolved list lived, and
  **not** a claim that the 2026-07-31 class is now mechanically covered. Closing either half
  is the same decision deferred elsewhere on this page, not an R10 tweak.
- **R8's known gap: the shared subject must lead.** R8 buckets by **leading** word, so a pair that
  names its subject in the **trailing** position never groups. `CacheOptions.transformVersion` +
  `trustTransform` — one capability by any reading, folded 2026-08-04 (§6) — bucketed under
  "transform" and "trust" and survived every audit clean. Grouping by trailing word instead would
  collapse unrelated members (`clientId`/`stitchId`, every `*Options` field) and is exactly the
  guess this ratchet refuses, so the rule stays leading-word and this class is found by **reading**,
  not by lint. When you find one, the fix is the same fold and a §6 entry saying R8 could not see it.

### The 2026-09 gate reconciliation

An allow-list is only worth what its rationales are worth. The pre-release audit re-derived
all **77** entries in `check-contract.mjs` against the tree and found two classes of rot —
entries naming symbols that no longer exist, and entries whose recorded reason was factually
wrong about today's source — plus four defects in the gate's own mechanics, which are why the
first two classes could accumulate unseen. All are fixed; the gate still reports **zero**, and
`scripts/contract-violations.baseline.json` is still empty.

**Mechanics (the reason the rot went unnoticed).**

- **R5 read one file per package.** It scanned `src/index.ts` only, which is the whole
  published surface for 33 of the 34 published packages — and a fraction of core's, which
  then published **17** entry points — the root barrel plus sixteen subpaths (`stitchapi/serve`, `/mcp`, `/registry`, `/testing`,
  `/fingerprint`, `/cache`, `/auth`, `/graphql`, `/sse`, `/sse-emit`, `/stream`, `/download`,
  `/postmessage`, `/llm`, `/pipe`, `/xhr`). The entire serve/mcp/auth/llm/pipe vocabulary was
  outside the uniqueness map. It now resolves every entry point from the package's `exports`
  map back to its source file.
- **R5 did not expand `export *`.** Core declares **both** `StitchStore` and `StitchError` in
  `types.ts` and publishes them via `export * from './types'`, so neither name ever entered the
  map and `dirs.size > 1` was **unreachable** for two of R5's three active watch entries. The
  script's own comment claimed the curated watch list covered this gap; it could not — the gap
  was in the map the list is checked against. Relative `export *` is now expanded recursively.
  A **cross-package** `export *` (react-native republishing react, expo republishing
  react-native) is deliberately **not**: TypeScript forbids re-declaring a name the star already
  exports, so a blanket republication carries one declaration onto more surfaces and answers
  R5's question — "do two packages **declare** this differently?" — with "no" by construction.
  Expanding it would report react/react-native/expo for `UseStitchResult` and `UseStitchOptions`
  purely for republishing them.
- **The `@deprecated` skip was wider than the rule it defers to.** `deprecatedTagIndex()` —
  **R7**, whose whole job is to report a marker — required the marker at **tag position**.
  `deprecatedBefore()` — the skip consulted by **R1, R2, R3, R4, R6, R8, R9, R10 and R11** —
  matched the text **anywhere** in the preceding JSDoc block. So a doc comment that merely
  mentioned the word in prose switched **nine** rules off over that declaration while R7 stayed
  silent: an exemption with no compensating finding anywhere. Both predicates now share one
  `DEPRECATED_TAG` definition.
- **`tsFiles()` exempted `*.generated.*`.** No such file exists under any `packages/*/src`, so
  it exempted nothing; its only reachable future effect would be to blind the gate to a
  generated published surface — precisely the surface no human reviews by hand. Removed.

**Rationale rot (the entries themselves).** Nine were deleted as dead — `deriveQueryKey` /
`nameOf` / `keyInputFor` (folded into query-core's `stitchKey` namespace; `nameOf` survives
only as a core-internal local), `DocSearchHit.page` (the exempted members moved to the
**unexported** `IndexedDoc`), the `WIDENED_MEMBER` names `interval` and `since` (on no
published surface at all), and the three P24 carve-outs this release dissolved at the source:
`FastifyStitchPluginSeamOptions.seam` + `FastifyStitchPluginConfigOptions.seam` (the
`seam`/`seamConfig` XOR pair is now one `seam` field) and `CookieSessionOptions.login`
(`loginInput` is now `credentialsOf`). `WIDENED_MEMBER.perAttempt` was repointed to **`each`**
(renamed in #627) and **`idle`** added — `BatchOptions.idle` in `@stitchapi/download` is a
compliant authored duration the closed list had simply never heard of, which is not the same
thing as passing.

Three entries were **kept but rewritten**, because a wrong reason is worse than no reason —
**two of them still stand.** The third did not survive its own correction: the honest
rationale is what exposed the error it still carried, and `WindowChannelOptions.target` was
**deleted** on 2026-09-14 rather than rewritten twice. Its bullet stays below for the record:

- `StreamStitchSseOptions`'s de-listing said six packages where there were five, counted five
  `extends` and one alias where the source had one `extends` and four aliases, and called the
  set "identical by construction" — which express falsified by carrying a `req` member. All
  three facts moved this release: it is now six packages (next's rename), **five** of them the
  bare alias `type StreamStitchSseOptions = SseEmitOptions` and **one** (next) an `extends`
  adding two optional `Response`-construction members, and express is on the bare alias with
  its divergence framework-qualified onto `ExpressStreamStitchSseOptions`. The de-listing holds
  on the honest version: five identical by sharing core's one declaration, and next a strict
  optional-only superset.
- `WindowChannelOptions.target` claimed a "coincidental collision" between unrelated members.
  They are not unrelated: `target` (the receiving `Window`, or a thunk for one) and
  `targetOrigin` are the **receiver and the address of one call** —
  `resolveTarget().postMessage(msg, opts.targetOrigin, …)` — and `targetOrigin` is also the
  default for `allowedOrigins`. It is a real P24 group that stays flat on
  [P22](#p22--a-standards-interop-contract-uses-the-standards-field-names): `targetOrigin` is
  `window.postMessage()`'s own parameter name for exactly this value, and `target: { window,
origin }` would rename the half the DOM owns. **(Deleted 2026-09-14 — the rewrite got the group
  right and the exemption wrong.** The `postMessage` call is **positional**, so no identity
  mapping existed to protect, and the rewrite's own clinching sentence — one field is the other's
  default — names a dimension that does not include `target`. Folded to `origins: { to, from? }`;
  see the reversal under P24 carve-out (a).**)**
- The R1 note on `AppState` was wrong twice over. There are **two** byte-identical ambient
  mirrors (`packages/react-native/src/native-modules.d.ts` **and**
  `packages/expo/src/native-modules.d.ts`), and what keeps them out of R1 is **not** the
  `.d.ts` exclusion in `tsFiles()` — it is the **declaration-kind filter**: `AppState` is an
  `export const`, and R1 scans `interface`/`type`/`class` only.

Two more were recorded honestly rather than left reading as coverage. `WIDENED_MEMBER.after` is
live and correctly typed but **unreachable**: `SurfaceOutcome` is a `type`-alias union no member
rule scans, and it fails the authoring-surface filter besides — it is a forward guard and now
says so. `AUTHORED_SEAM`'s `Adapter` is **inert**: it is declared
`export type Adapter = ((req) => Promise<AdapterResult>) & { … }`, an intersection with a type
literal, and R9 walks `export interface` blocks only, so the name can never match whatever it
grows. Marking it inert was chosen over making it scannable — teaching the member rules to walk
type literals is the `MockRoute`/`LlmOptions` blind spot deferred to the type-aware phase, and
widening it for one seam would rewrite R8/R9/R10's precision story wholesale.

Two smaller repairs close it out. `CONVENTIONAL_MEMBER`'s percentile half was **fixed rather
than dropped**: the comment above it states the policy (a percentile family is structurally
exempt) and the regex failed to implement it. `^[Pp]\d+$` matched only a **bare** `p50`/`p95`/
`p99`, and a bare percentile can never be in a group — `splitCamel()` makes each its own
leading word — so that half was unreachable, while the spelling that **can** group
(`latencyP50`/`latencyP95`, sharing `latency`) was exactly what it could not match. The added
`[a-z0-9]P\d+$` requires the `P` to start a camel word, so `http2` is not a percentile. And
`UseStitchOptions` joined `UNIQUE_WATCH` beside its `UseStitchResult` twin, since after vue's
rename nothing else holds the react/vue pair apart. Finally, the blanket phrase "(and the rest
of the query family)" — which de-listed an unbounded, unnamed set two lines under a standard
demanding "one line of rationale each" — is replaced by the ten query-core canonicals that are
actually exported by ≥2 packages, so a new one is a deliberate addition rather than something
already covered.

### The unknown-key ratchet

[`scripts/check-unknown-keys.mjs`](../scripts/check-unknown-keys.mjs) is a **second
ratchet** with the same wiring — `pnpm check:unknown-keys`, in `lefthook` (pre-push) and
`verify.yml` — guarding a different failure mode: not what the surface is _named_, but
whether the compiler can see a **misspelling** of it.

An authoring surface that infers `const C` from its option-bag argument gets no
excess-property checking, because the literal is compared against a `C` just inferred from
it — nothing is ever "excess" — and the `C extends …Options` constraint is then verified by
ordinary assignability, which ignores freshness. So `stitch({ path: '/x', timeut: 500 })`
type-checks and the value is silently dropped. That is what makes any slot **rename or
removal** unsafe: every call site still authoring the old spelling keeps compiling. The fix
is to intersect the parameter with `NoUnknownKeys<C, Allowed, What>`, which maps
`Exclude<keyof C, keyof Allowed>` onto a `ConfigError` brand naming the key.

- Every generic-inferred option bag must **either** carry the guard **or** be listed in
  [`scripts/unknown-keys.baseline.json`](../scripts/unknown-keys.baseline.json) with a
  **reason** — a bare `TODO` fails the gate. A new unguarded surface therefore forces a
  deliberate decision rather than passing by omission.
- High-precision, like the rules above: it matches a type-parameter constraint naming a
  `…Config`/`…Options` type or a `Partial<…>` of one, which is what every authored option
  bag here looks like. A generic bound to a _stitch argument_ (`S extends StitchLike<…>`,
  the framework hooks) or to an index-signature bag (`all()`'s named form) is a different
  shape and is not flagged — those hooks' options are separate non-generic parameters and
  keep ordinary excess-property checking.
- One baselined entry is a real instance that **cannot** take the guard: `Stitch.with` is
  the only signature whose return type reads `keyof P`, and intersecting its parameter
  degrades the published `Stitch` type. The reasoning is recorded on the signature and in
  the baseline.
- `test/` and `test-d/` are skipped — they author bad configs on purpose.

**Rule 2 — nested envelopes.** The suppression is **depth-independent**: `const C` is
inferred from the whole config object, so `wire` / `retry` / `circuit` are no more fresh
literals than the root is, and `stitch({ circuit: { failures: 1, cooldown: '30s',
totalNonsense: 1 } })` type-checked silently. This was long believed covered — the type test
pinning it carried **no valid sibling**, so weak-type detection rejected it and the
rejection was misattributed to excess-property checking. `NoUnknownNestedKeys` closes it,
and the second rule keeps its table honest.

- The table (`NestedEnvelopes`, in [`types.ts`](../packages/core/src/types.ts)) is
  **explicit, not derived** — and that is a correctness requirement, not a cost tweak. A
  walk derived from `StitchConfig[K]` would descend into `output`, whose `SchemaLike` Zod
  arm is the phantom `{ _output: unknown }`; a real `z.object(…)` carries dozens of keys
  beyond it, so every schema in every config would fail with `safeParse` reported as a
  misspelling. The same holds for each pluggable seam ([P21](#p21--every-contract-has-an-extension-seam))
  — `adapter` / `store` / `clock` / `trace` / `kind` / `auth` — where an unknown key is the
  extension point. Unknown-key rejection is correct **only** for closed house vocabularies.
- Because a hand-maintained table goes stale by omission, the rule walks **every root bag
  rule 1 found** — `StitchConfig` plus the four that intersect it (`LlmOptions`,
  `RequestOptions`, `EmitOptions`, `EventsOptions`, each of which adds its own fields) — and
  every interface the table already covers, then fails on any field naming a `…Options` /
  `…Schemas` bag (plus `Hooks`) that has no entry, at **any** depth. It currently covers **19**
  slots — the number `pnpm check:unknown-keys` prints — over **three** levels: 13 top-level
  envelopes; 5 at the second level (`wire.multipart`, `stream.buffer`, `sse.reconnect`,
  `retry.backoff`, `cache.fingerprint`); and one at the **third**,
  `cache.fingerprint.transform`. Neither level below the root is hypothetical:
  `retry.backoff`'s `baseMs`→`base` / `maxMs`→`max` renames in
  [§6](#6-migration-record-2026-07-08-hard-break-sweep) happened at the second, and the third
  is where `cache.fingerprint.transform`'s `version` / `trust` pair lives — the fold of
  `CacheOptions.transformVersion` + `trustTransform` (§6, P24).
  _(Corrected 2026-09: this sentence read "17 slots … 13 envelopes plus `wire.multipart`,
  `retry.backoff`, `stream.buffer`, `sse.reconnect`" and called that "that second level".
  It was written in `b44636a2` (#612), which shipped the guard; the two `cache` slots landed
  afterwards in `a24414ad` (#626) and neither the count nor the depth claim followed them.
  The table itself — `NestedEnvelopes` in [`types.ts`](../packages/core/src/types.ts) — has
  been right the whole time.)_
- **The class is confined to those root bags, and that was swept rather than assumed.** Every
  other envelope-consuming surface in the repo takes its bag as a _direct annotation_, which
  keeps ordinary excess-property checking at every depth. Verified by probe with a valid
  sibling present (so each rejection is attributable to EPC, not to weak-type detection) on
  `seam`, `serve`, `createTrace`, `mockAdapter`, `oauth2`, `serveStdio`, `ssePump`, and —
  outside core — `@stitchapi/shell`'s nested `buffer` envelope. All reject.
- **Measured cost**, on `packages/core`'s 625-call-site typecheck project: +7% types
  (73.5k→78.6k), +12% instantiations (241k→270k), and **no measurable check-time change**
  (~1.1s either way). The docs' twoslash build and every downstream package typecheck
  unchanged; the runtime bundle is untouched. The guard maps over the table's **fixed** key
  set rather than
  `keyof C & keyof NestedEnvelopes`; keying it on `keyof C` makes the parameter type depend
  on the type being inferred, which costs contextual typing for callback slots (`adapter`,
  `transform`) and produces spurious `implicitly has an 'any' type` errors.
- Still **fail-open** for `extends` fragments, at every depth — that is the cross-layer
  (`Layers`) axis, and closing it needs the walk the guard deliberately declines. A
  fragment's own declaration site is where its spelling is checked. The `NoUnknownKeys`
  JSDoc used to claim an _inline_ fragment was covered by excess-property checking; it is
  not, for the same reason the root is not, and that residual limit is now recorded honestly
  there and pinned in `unknown-config-keys.test-d.ts`.

---

## 8. References

- [ADR 0012 — Integration symbol naming](adr/0012-integration-symbol-naming.md) — the
  cross-package symbol rules this contract extends to field/shape level.
- [ADR 0005 — Surfaces and the authoring model](adr/0005-surfaces-and-the-authoring-model.md)
  — Decision 11, the `__config`-round-trips-as-JSON gate (P0).
- [ADR 0002 — Seam primitive](adr/0002-seam-primitive-and-principal-scoped-auth.md) —
  the principal boundary and the `SeamConfig = Omit<StitchConfig>` projection (P16).
- [`packages/core/src/types.ts`](../packages/core/src/types.ts) — the canonical
  `StitchConfig` envelope and result/event shapes.
