# Changelog

All notable changes to the `stitchapi` core library (and the in-repo peer-dep
packages) are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project aims to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Dates are ISO-8601 and derived from the git history; entries without a published
npm release are grouped under the in-development version that introduced them.

## [Unreleased]

### Added

- **The MCP server and `@stitchapi/vercel-ai` can refuse a result too large for the model.**
  ([#990](https://github.com/rejifald/StitchAPI/issues/990)) Set `result: '64kb'` (or
  `{ max: '64kb' }`) on `createMcpServer` / `serveStdio`'s `server` options or on `stitchTool`, or
  run `stitch mcp --max-result 64kb`. A larger result is not delivered or cut: the model gets a tool
  error naming both sizes and asking it to narrow the input. Off by default. `@stitchapi/vercel-ai`
  now requires `stitchapi` `^1.0.0-rc.9` or later, for `size`.
- **`stitchapi/postmessage`: a `target` thunk may resolve to nothing.** `channel.window` accepts
  `() => Window | null | undefined`, so `() => iframe.contentWindow` needs no cast. While the thunk
  returns nothing, `request` and `emit` fail with `postmessage: the target resolved to nothing`
  instead of a `TypeError` on `postMessage`. A responder whose peer is gone when its handler finishes
  now drops the reply instead of raising an unhandled rejection.

- **`stitchapi/trace`: a custom `TraceSink` can log an event without logging a secret.**
  ([#728](https://github.com/rejifald/StitchAPI/issues/728)) `traceView(event, ctx)` returns
  `{ type, level, name, message, fields }` with metadata only (no payload, no URL userinfo, query
  or fragment), or `null` for `delta` and `info`. The subpath also exports `redactEventForTransport` and
  `scrubUrl` for a sink that wants the full event. `@stitchapi/pino`, `@stitchapi/nest`,
  `@stitchapi/fastify` and `@stitchapi/sentry` are built on it, so they need
  the `stitchapi` release that adds it. `pino` and `sentry` now require `^1.0.0-rc.9` or later.
- **`stitchapi/http-error`: the reply an HTTP server gives for a failed stitch.** ([#867](https://github.com/rejifald/StitchAPI/issues/867))
  `failureReply(err, options)` returns `{ status, headers, body }`, or `undefined` for an error that
  is not a stitch failure. `genericReply(status)` builds the same shape for a server's own refusals,
  and `isStitchFailure(err)` is the check on its own. `serve` and the six host adapters all use it.
  The hosts gain its `disclose` option, which puts the raw message in the body.
- **`stitchapi/sse-emit` gains `ssePump` and `SSE_HEADERS`, and `streamStitchSse` gains `done` and
  `retry`.** ([#868](https://github.com/rejifald/StitchAPI/issues/868)) `done: false` leaves out the
  final `done` frame. `retry` (`3000` or `'3s'`) sets how long a browser waits before it reconnects.
  `delta.data` and `error.data` may return any value: a string is sent as it is, anything else as JSON.
- **`pnpm check:release` fails a peer floor raised since the last release tag**, unless a `type!:`
  commit names the peer. Dependabot's npm entry now uses `versioning-strategy:
increase-if-necessary`, so it leaves a range that already admits the new release alone.
- **The API contract states that a union core emits may gain members in a minor release.**
  ([#840](https://github.com/rejifald/StitchAPI/issues/840)) New rule P27 in `docs/CONTRACT.md`:
  `StitchEvent`'s `type`, `ProgressPhase`, `DriftChange`, `CacheOutcome`, `Inspection.source`,
  `SecurityScheme`, `AuthFailureResult.category` and the `StitchError` subclasses are
  open for extension, consumers handle an unknown value in a `default` branch, and removing or
  renaming a member is still breaking. Config inputs stay closed. The Stability page gains an
  "Adding union members" section, and each of those unions carries the line in its JSDoc. No union
  member changes.
- **Golden-token tests for every fingerprint package, and CONTRACT rule P28.** ([#884](https://github.com/rejifald/StitchAPI/issues/884)) `@stitchapi/fingerprint-zod`, `-arktype`, `-valibot`, `-effect` and `-typebox` each pin representative schemas to their exact tokens, so a walker change that alters a token fails until the `fpN` tag is bumped and the golden file regenerated. No token or tag changes.

- **Every query result has `isFetching`, and the query handle has `setCallbacks`.**
  ([#879](https://github.com/rejifald/StitchAPI/issues/879)) `isFetching` is true while any run is
  in flight, a background refetch included, in `@stitchapi/query-core` and all the bindings.
  `StitchQuery.setCallbacks({ onSuccess, onError })` replaces the callbacks without a new handle.
  `changeKey(input)` is exported from `@stitchapi/query-core` for binding authors; it holds raw
  secret values, so it is never a query key.

- **`stitchStreamUpdater` takes `onError`.** (`@stitchapi/rtk-query`,
  [#879](https://github.com/rejifald/StitchAPI/issues/879)) It is called with the `Error` when the
  stream fails; an `error` event used to be dropped in silence. The chunks that arrived stay
  cached. Without it, nothing changes.

- **`Issue.rule` names the check that failed, without the value.** `validate` and `compile` return it
  beside `message`, built from the `code` or `type` a validator sets, and from its `expected` or
  `format` where that names a type. `JsonSchemaIssue` in `@stitchapi/json-schema` takes an optional
  `code` and `expected` for a `check` of your own.
- **A `redact` pattern accepts `[]` for every element of an array**, as in a drift finding's `path`:
  `secrets.redact(body, ['contacts[].email'])`.

### Changed

- **BREAKING CHANGE (pre-GA): one rule names a secret in every output, and it covers more names.**
  Sinks, `serve` and `stitch run` frames, `__config`, error messages and JSON, the MCP server and the
  query keys all read it. To keep a field readable, give it a name the rule does not match; to add one,
  `secrets.register(name)`.
    - `pass`, `pin`, `otp`, `passcode`, `cookie`, `x-auth`, `accessKey`, `authorization` with or without a prefix,
      and names that contain `passphrase`, `private_key` or `jwt` or end in `assertion` are secrets. Short words match a whole name, so `author`, `monkey` and `pinned` are not.
      `secrets.has('authorization')` is `true`.
    - A URL query is judged by the header rules too: a name that ends in `-key` or contains `session`
      reads `REDACTED`, as in the `query` map beside it. So does a part in brackets (`filter[token]`)
      and a pair in a percent-encoded URL.
    - A secret-named path param reads `REDACTED` in the `start` event's `url` for every sink. `code`,
      `key` and `auth` are data in a path.
    - A string in a payload is read too: JSON or form text loses the values of its secret names, and a
      URL its credentials. This applies to `secrets.redact` and `.inspect({ redact })` as well.
    - A number is redacted where the name ends in the word for the secret (`pin`, `otp`, `password`,
      `api_key`, `token`); a count (`max_tokens`) stays. Query and SWR keys of such an input change once.
    - An error message, a `retry` detail and an auth `info` detail read `REDACTED` where they repeat a
      value the request holds under a secret name, if it is four characters or longer. That covers a key
      or a password in the URL, a `Basic` password, and a header or query pair that auth added.
- **BREAKING CHANGE (pre-GA): a hard drift finding names the rule that failed and the types, not the
  validator's text.** That text can quote the response, and a finding goes to every sink. `detail` is
  the rule, the type it expected and the type that arrived:
  `invalid_type: expected string, received null`. An `expected` that is not the name of a type is left
  out, and a validator that names no rule gives `received null`. To migrate, read the text from
  `validate(schema, value)`. A Standard Schema names its rule with `code` or `type` on an issue;
  `@stitchapi/json-schema` passes the Ajv keyword and type.
- **A rejected input names the field beside the schema's own message**:
  `invalid body: name: name is required`. A value of a secret-named field that the message quotes
  reads `REDACTED`. The validator's issues are on `err.cause.issues`.
- **BREAKING CHANGE (pre-GA): `StitchError.url` is not enumerable**, like `body`. `err.url` and
  `JSON.stringify(err)` work as before; code that spreads an error or lists its keys reads `err.url`
  by name.
- **BREAKING CHANGE (pre-GA): the JSONL trace file is created with mode `0600` and its directory with
  `0700`.** An existing file or directory keeps its mode. If another account reads the trace, create
  the file first with the mode it needs. The body cap (`body: { chars }`, `body: false`) also applies
  to GraphQL `variables`.
- **The console, `loggerSink`, `traceView` and `@stitchapi/sentry` write an event on one line.** A
  control character is written as its escape (`\n`, `\u001b`); a `format` of your own is logged as
  written. A GraphQL error message is one line too, and a surface's message is cut at 1000 characters.
- **The OTLP exporter does not follow a redirect.** Its `headers` go to the configured endpoint and no
  other host. If a collector answers with a redirect, the export warning says so: set the endpoint to
  the final URL.
- **The OTLP export warning names an error by its code or class** (`ECONNREFUSED`, `TypeError`), not
  by its message.
- **BREAKING CHANGE (pre-GA, types only): `operationName` without a `document` is a compile error.**
  ([#988](https://github.com/rejifald/StitchAPI/issues/988)) On a `stitch()` or a seam's
  `.stitch()` with `kind: graphqlSurface`, an `operationName` with no `document` type-checked and
  sent an empty query. Add `document` to the config or to an `extends` fragment. A `document` the
  types cannot see (from the `seam()` fragment, a widened `extends` list or a
  `Partial<StitchConfig>` fragment) does not count. Runtime behaviour is unchanged.
- **BREAKING (pre-GA): opening an `sse` or `stream` follows the same rules as a buffered request.**
  Streams had their own copy of the send path, and several options typechecked on them and did
  nothing. Both now go through one module ([ADR 0026](docs/adr/0026-one-physical-request-on-every-surface.md)):
    - `timeout.each` and `timeout.total` bound opening the stream. They never bound the live body;
      only the caller's `signal` ends that. Each `sse.reconnect` reopen gets a fresh `total`.
    - `retry` covers the first open, for a failed connection and for a status in `retry.on`. A
      reopen is never retried. If retries run out on a failed connection, `sse.reconnect` still
      gets its own attempts.
    - `circuit` counts opens and blocks new streams and reopens while it is open.
    - A `401` refreshes the token and resends, once per open. Auth `info` events appear on the
      stream, and a `cookieSession` login is traced as a child of the stream's run.
    - `throttle.delegate` leaves the internal throttle inert, as documented.
    - An abort or an expired `timeout.total` while waiting to reconnect ends in `error` and `done`
      instead of throwing out of `.stream()`.
    - `hooks.onResponse` sees the parsed body of a refused stream, and `hooks.onError` fires for
      transport failures only, no longer for an auth strategy or hook that threw.

    To migrate, check streaming stitches (and seams they inherit from) that declare `retry`, `timeout`
    or `circuit`: the options now take effect.

- **BREAKING (pre-GA): a run always ends in one `error` or `result`, then `done`, whatever throws.**
  A throwing `transform`, `paginate.items`, `paginate.next` or output validator, a failing `baseUrl`
  or `url` function on a paginated call, and a cache store that failed to read used to throw out of
  `.stream()` with no terminal event, so a trace showed a run that never finished. Each is now an
  `error` event followed by `done`.
    - Awaiting such a call rejects with a `StitchError` whose `cause` is the original error, as a
      transport error already did. A `StitchError` thrown by a `transform`, `paginate` callback or
      output validator that calls another stitch still arrives unchanged.
    - A cache write that fails no longer fails the call that produced the value. The value is just
      not cached.
    - Calls waiting on an identical cached call in flight are released when its cache write fails or
      its `.stream()` is abandoned. They used to wait forever.
    - Paginated calls report what buffered calls already did: an inert `verdict.flag` (once per run)
      and the findings a surface returns from `interpret`. A finding of level `error` fails the call.
      The first page's request is built once, not twice, so `start` describes the request sent.

    To migrate, code that catches its own error class from a `transform` or a `paginate` callback
    reads it from `error.cause`.

- **BREAKING (pre-GA): `stubStitch` and `failStitch` behave like the stitch they stand in for.** A
  stub is now the same handle a real stitch is, built over canned events, so the two can no longer
  drift apart:
    - `.with()` merges `params`, `query`, `headers` and `variables` field by field. A bound `query`
      used to disappear when the call passed one of its own.
    - A call through a bound stub is recorded on the original stub, with its merged input. It used to
      be recorded only on the bound copy, which no longer carries a spy.
    - `.inspect()` and `.report()` work, and a stub can be a member of `linked`, `all`, `any` and
      `race`. All of these used to throw a `TypeError`.
    - Awaiting a result and also calling `.safe()` on it runs the implementation once, not twice.
    - An implementation that throws something other than a `StitchError` rejects with a `StitchError`
      whose `cause` is the original, as a real stitch does. A `StitchError` arrives as the same
      instance everywhere.

    To migrate a test: read bound calls off the original stub, expect the merged input of a bound call
    to carry all of `params`, `query`, `headers` and `body` (empty when unset), and read your own error
    class from `error.cause`.

- **BREAKING CHANGE (pre-GA): every host and `serve` answer a failed stitch with one body,
  `{ error: { status, message } }`.** ([#867](https://github.com/rejifald/StitchAPI/issues/867))
  It was `{ error: 'Bad Gateway' }` on the hosts, `{ error, status }` on `serve` and Nest's own shape
  on `@stitchapi/nest`. Read `body.error.message` where you read `body.error`, or pass `body` to keep
  the old shape: `body: () => ({ error: 'Bad Gateway' })`. Also:
    - `message` is the reason phrase of the status sent, for every standard 4xx and 5xx. A mapped 404
      used to say `Error`.
    - A failure that carries `retryAfter` sends `Retry-After` on every host, not only on `serve`. An
      exception you throw yourself from Nest's `stitchError.map` cannot carry it; the filter can.
    - The hosts' `status` option answers `502` for anything but an integer from 400 to 599, so
      `(e) => e.status ?? 502` no longer sends a failed stitch as a `200`.
    - `serve` answers `400` to a JSON body that is not an object (an array, a string, a number, a
      boolean). An empty body and `null` still run the stitch with no input.
    - `serve`'s own refusals use the same body, and an unmatched path says `Not Found`, not `not_found`.
    - `@stitchapi/hono`'s `stitchError.handler()` answers an error that is not a stitch failure with a
      generic `500` and logs it with `console.error`. It used to rethrow. To handle such errors
      yourself, check `stitchError.is(err)` first in your own `onError`.
    - The `HttpException` from `@stitchapi/nest` has the message `Http Exception`; the original error
      is still its `cause`.
- **BREAKING CHANGE (pre-GA): `streamStitchSse` writes the same frames on every host, and says how a run
  ended.** ([#868](https://github.com/rejifald/StitchAPI/issues/868))
    - A run that succeeds ends with `event: done`, `data: {}`. A bare close made `EventSource`
      reconnect and run the stitch again: call `close()` on `done`, or pass `done: false`.
    - A run that fails ends with `event: stitch-error` and `data: {"status":502,"message":"Bad Gateway"}`.
      It was `event: error`, `data: error`, and `EventSource` uses `error` for a lost connection too.
      Listen for `stitch-error`, or pass `error: { event: 'error' }`.
    - `@stitchapi/nest`'s observable completes after that message; it used to error. Read the raw
      failure with `error.observe`.
    - A line break in `event` or `id` ends the stream with an error, on every host.
    - Every host sends `Cache-Control: no-cache, no-transform`, except Nest, which writes its own.
    - `stitchapi/sse-emit` no longer exports `deltaFrame`, `deltaEvent`, `toErrorEvent`, `toIterable`,
      `defaultData` or `DEFAULT_ERROR_DATA`, and `sseFrame` takes one `{ event, id, data, retry }`
      object. A server of your own reads frames from `ssePump(source, options)`.
- **`@stitchapi/fingerprint-effect` requires `effect` 4.** Its peer range is now ^4.0.0 and the walker reads Effect 4's AST; Effect 3 schemas are no longer fingerprinted. Migrate by upgrading to effect 4 and wrapping schemas with `Schema.toStandardSchemaV1`. Existing tokens are unchanged.
- **The bindings' barrels are trimmed to the types their own signatures name, and no barrel
  uses `export *` any more — a pre-GA break.** ([#881](https://github.com/rejifald/StitchAPI/issues/881))
  Every removed name is still exported by its owning package; import it from there
  (CONTRACT D5, no alias):
    - `@stitchapi/react`, `@stitchapi/vue`, `@stitchapi/solid`, `@stitchapi/svelte`,
      `@stitchapi/angular` no longer export the type `StitchQuery` or the type
      `CreateStitchQueryOptions` (which still carried `streaming`, the flag each hook sets
      itself). Import them from `@stitchapi/query-core`.
    - `@stitchapi/react-native` re-exports `@stitchapi/react` by an explicit named list instead
      of `export * from '@stitchapi/react'`; the surface is unchanged, but a name added to react
      no longer becomes a react-native export by accident.
    - `@stitchapi/expo` re-exports `@stitchapi/react-native` by an explicit named list instead
      of `export *`, and no longer exports `rnStreamAdapter`, `rnStreamingPolyfills`,
      `RnStreamAdapterOptions`, `RnStreamingXhr` or `RnStreamingXhrCtor`: `expo/fetch` streams
      natively, so Expo has nothing to polyfill. Import them from `@stitchapi/react-native`.
    - `@stitchapi/query-core` no longer re-exports core's `Stitch`, `StitchEvent` and
      `StitchResult` (import them from `stitchapi`), and no longer exports `StreamableResult`
      or `StitchCallResult` (derive a fake's result type with `ReturnType<StitchLike<T>>`).
    - `@stitchapi/swr`: the `options` of `useStitchSWR` is now `Omit<SWRConfiguration<T>,
'fetcher'>`; passing `fetcher` is a type error (it was silently overridden by the stitch).
    - Each of these barrels is now pinned by a `public-surface.spec.ts` / `surface.spec.ts`
      that lists its exports exactly.

- **Peer floors raised by Dependabot dev-dependency bumps are restored.** ([#855](https://github.com/rejifald/StitchAPI/issues/855))
  The dev-dependency group had rewritten `peerDependencies` along with the dev ranges, locking out
  consumers on older upstreams. Back to the `1.0.0-rc.7` floors: `@stitchapi/elysia` `elysia`
  `^1.0.0`, `@stitchapi/fingerprint-arktype` `arktype` `^2.2.3`, `@stitchapi/fingerprint-valibot`
  `valibot` `^1.4.2`, `@stitchapi/solid` `solid-js` `^1.9.14`, `@stitchapi/vue` `vue` `^3.5.40`,
  `@stitchapi/docs-mcp` `@huggingface/transformers` `^4.2.0`. Lowering a floor admits more
  installs and breaks none.
- **Breaking, pre-GA: `StitchError.body` and `RateLimitError.response` are now non-enumerable.**
  ([#893](https://github.com/rejifald/StitchAPI/issues/893)) Both stay readable as `err.body` and
  `err.response`, but `Object.keys`, `for…in`, spread, `Object.assign` and structural serializers no
  longer see them. pino's standard `err` serializer used to write the unredacted upstream body
  (tokens, customer records) into the log line, bypassing `toJSON`. Code that copied an error's keys
  to read `body` must read `err.body` directly. `@stitchapi/rtk-query`'s serialized error no longer
  carries `body` and now emits the scrubbed `url` and `message` from `toJSON`; `StitchQueryFnError`
  drops its `body` field.

- **BREAKING (pre-GA): the MCP server's wire outputs are valid and truthful.**
  ([#865](https://github.com/rejifald/StitchAPI/issues/865)) Agents key on these, so read them
  before upgrading:
    - A `run_stitch` result for `undefined` (a 204) is now an empty `content` array, not
      `{ type: 'text' }` with no `text` (an invalid `CallToolResult`). A `BigInt` in a result is a
      decimal string instead of throwing; a string is sent raw and any other value as JSON.
    - `initialize` echoes `protocolVersion` only for a supported version (`2025-03-26`,
      `2025-06-18`); any other string now gets `2025-06-18`, where it used to be echoed back.
    - `list_stitches` reports the method the surface sends (`POST` for GraphQL and LLM stitches, not
      `GET`) and gains `endpoint` (the URL-scrubbed target, so a `url:` stitch no longer shows only
      `path: ''`) and `surface`. `describe_stitch`, `stitch diagram` and `stitch init --project`
      share the method fix: a GraphQL or LLM stitch reads `POST` there too.
    - `run_stitch` with a non-object `arguments` (`null`, a number, an array, a string) returns an
      `isError` result and makes no request; it used to run with `{}`.
    - The MCP docs state three tools and use the `arguments` key of `tools/call`.

- **BREAKING CHANGE (`@stitchapi/query-core`, `@stitchapi/swr` and every binding that re-exports
  `stitchKey`): the query-key format changes, once, before it freezes at 1.0.**
  ([#880](https://github.com/rejifald/StitchAPI/issues/880)) Query keys are persisted by cache
  providers (`persistQueryClient`, SWR cache providers), so every persisted entry misses once
  after the upgrade and refills; a hand-written key passed to `invalidateQueries` or `mutate` must
  be rebuilt with `stitchKey.of` / `stitchKey.name` / `swrKey`. The key is still
  `[name, input]`. What changed:
    - **The name of a nameless stitch describes its request.** It was `path ?? url`, so two
      nameless stitches differing only by `baseUrl`, `method` or GraphQL `document` shared one
      cache entry. It is now the surface kind (left out for `http`), the method (left out for
      `GET`), the endpoint (`url`, else `baseUrl` joined to `path`) and `doc:<digest>` for a
      GraphQL document: `POST https://api.example.com/users`,
      `graphql https://api.example.com/graphql doc:…`. When core scrubbed a literal secret out of
      the endpoint (#892), `[redacted:<digest>]` of the real endpoint is appended, so stitches
      differing only by that secret differ too. A stitch with a `name` keys by its name, as
      before.
    - **A redacted value is `[redacted:<digest>]`, not the constant `[redacted]`.** The digest is
      a 64-bit non-cryptographic hash of the value, so two different tokens give two different
      keys without either appearing in one. It is deterministic and unsalted, so it does not
      protect a low-entropy secret (a PIN, a short password) from someone who can read the cache
      and test guesses.
    - **Redaction reaches every depth of the input** — `headers`, `query`, `params`, `body` and
      `variables` — by the same rule as before (the header denylist, a name ending in `-key` or
      containing `session`, and `secrets.has`).
    - **A `bigint` is written as `{ $bigint: '<digits>' }`**, so the key survives
      `JSON.stringify`; a circular input throws a `TypeError` naming the path of the cycle.

- **BREAKING CHANGE (pre-GA; `@stitchapi/query-core` and every UI binding): subscribers drive a
  query, and a refetch keeps its data.**
  ([#879](https://github.com/rejifald/StitchAPI/issues/879)) The bindings keep their names and
  signatures. What behaves differently:
    - `createStitchQuery` no longer sends the request when it is created. The first `subscribe()`
      does, the last unsubscribe aborts it, and the next `subscribe()` starts again. Migrate: call
      `refetch()` if you used a handle without subscribing, and drop a `destroy()` that only
      followed an unsubscribe (it still ends the handle for good).
    - `refetch()` keeps `data`, and `status` stays `success` while it runs. Migrate: read
      `isFetching` where you used `isPending` to show that a refetch is running; `isPending` now
      means "no data yet".
    - A failed run keeps the last `data`. Migrate: check `isError` before `data` if you relied on
      `data` being `undefined` after a failure.
    - `cancel()` aborts the request and settles as `error` with an error named `AbortError`, where
      the query used to stay `pending`. It does not call `onError`. Migrate: treat
      `error.name === 'AbortError'` as "cancelled" where you render errors.
    - The stitch now receives a `signal` in its input, merged with your own `input.signal`.
      Unmounting, `cancel()` and a superseding `refetch()` sever the request. Migrate: a hand-made
      stitch-like that compares its whole input should ignore `signal`.
    - A stream that ends with neither a `result` nor an `error` settles as `error` instead of
      staying `streaming`.
    - `@stitchapi/solid`: an `options` accessor that only brings new callbacks no longer
      re-creates the query, and `state.data` is replaced on a refetch, not merged in place.
    - `@stitchapi/react`: a server render no longer sends the request.
- **BREAKING CHANGE (pre-GA; `@stitchapi/rtk-query`): `stitchStreamUpdater` aborts its stream when
  the cache entry is removed.** ([#879](https://github.com/rejifald/StitchAPI/issues/879)) It used
  to stop reading and leave the request open. The stitch now receives a `signal` in its input,
  merged with your own `input.signal`. Migrate: nothing to do, unless the request has to outlive
  the cache entry; then call the stitch outside the updater.
- **`stitchQueryOptions().queryFn` passes TanStack Query's `signal` to the stitch.**
  ([#879](https://github.com/rejifald/StitchAPI/issues/879)) A query that TanStack cancels now
  severs its request. In TanStack Query, using the signal also means that an unmount cancels a
  query nobody else observes.
- **BREAKING CHANGE (pre-GA, types only): `cache` beside `paginate` is a compile error.**
  ([#700](https://github.com/rejifald/StitchAPI/issues/700)) A paginated stitch never read or wrote
  the cache, and nothing said so. Writing both in one config literal on `stitch()`, `graphql()`,
  `download()` or a seam's `.stitch()` / `.graphql()` now fails to type-check: drop one of the two. A
  `cache` inherited from a `seam()` or an `extends` fragment stays legal and still has no effect on a
  paginated stitch. Runtime behaviour is unchanged.

### Fixed

- **`cache` on a streaming stitch is announced.** A `sse` or `stream` stitch with `cache` set, its
  own or a seam's, now emits one `progress` event per run with phase `cache` and detail
  `bypass: streaming response`. It emitted nothing. The stream is still not cached.
- **Schema fingerprints no longer give two different schemas one token.** A cache kept serving
  entries validated against the old schema after a change the walker did not read. An abstaining
  schema is not cached unless `cache.fingerprint` opts in. The `zfp2`, `vfp2`, `efp2` and `tbfp2`
  format tags mean entries cached under these four packages are fetched again once. Fixed per package:
    - `@stitchapi/fingerprint-zod`: array lengths and set sizes on Zod 3; coercing dates and bigints
      on Zod 3; number and bigint formats (`z.int()`, `z.int64()`, …), URL and JWT options,
      `partialRecord`, `looseRecord`, `xor`, `exactOptional` and `.refine` on an enum, `any` or
      `null` on Zod 4. A custom string format (`z.stringFormat`, `z.hex()`, `z.hostname()`, `z.hash()`)
      is a function, so it now abstains. Also: the order of union options; the order of Zod 3 `trim`,
      `toLowerCase` and `toUpperCase` among the other string checks; infinite bounds and literals;
      and a check that holds a nested schema, such as `z.property` (now abstains).
    - `@stitchapi/fingerprint-valibot`: `v.fallback` (now abstains), a pipe nested in a pipe, and the
      locale of the word actions. Also: the order of union options; infinite bounds and literals; and a
      parameter that is a class instance, such as an `Intl.Locale` (now abstains).
    - `@stitchapi/fingerprint-effect`: the order of union members.
    - `@stitchapi/fingerprint-typebox`: a kind registered in `TypeRegistry` (now abstains),
      and infinite bounds.
- **A hard drift finding under an array names the element that failed.**
  ([#703](https://github.com/rejifald/StitchAPI/issues/703)) An `output` rejection collapsed the
  index into `path` (`data[].status`) and kept nothing else. The finding now carries `sample`
  (`data[41].status`), as soft findings do. The drift guide and the fingerprint READMEs now say
  that a schema its strategy abstains on is not cached by default.
- **A fleet-wide `concurrency` cap holds when stitches share a key with different `throttle.lease`
  values.** (`@stitchapi/deno-kv`, `@stitchapi/redis`) Each lease set the expiry of the whole
  semaphore from its own duration, so a short one, under `pool: 'host'` say, could drop the slots
  that longer calls still held. The entry now outlives its longest holder. On Deno KV a release also
  wrote the entry with no expiry, which left a dead key behind for good; an emptied semaphore now
  goes at once, and one whose holder crashed goes about a day after that lease ends.
  `conformance.store` checks both rules on any store with `lease` and `release`.
- **An abort or `timeout.total` now ends a wait on auth or on the store.** A token endpoint or a login
  that hung held a cancelled call, and one past its budget, for as long as it hung. The call now
  rejects at once, with the caller's own reason or the usual timeout error, and gives its throttle
  slot back. Only the wait ends: the token fetch or login finishes and is stored for the other callers
  that share it. The same holds for a `store` that hangs while the breaker's state or a cached value
  is read, so a call whose `signal` is already aborted no longer gets a cache hit. An abort in the
  instant a `throttle.concurrency` slot was granted also gave that slot back twice, which let one call
  too many through.
- **A `.stream()` reader that stops at a `throttled` event gives its slot back.** Under
  `throttle.concurrency` it kept the slot for good, so with `concurrency: 1` every later call waited
  for ever.
- **Aborting one of several identical cached calls ends that call and no other.**
  ([#705](https://github.com/rejifald/StitchAPI/issues/705)) Concurrent identical calls on a stitch
  with `cache` share one request. A call that joined one ignored its own `signal` until the response
  came; the call that had sent it took it down for everyone, and each of the others then sent its own.
  Now a caller that aborts rejects at once with its own reason, and the request goes on, once, for
  those still waiting. It is aborted when the last of them leaves, and then nothing is cached. In
  `stitchapi/cache`, `CacheController.join` takes the caller's `signal`.
- **A zero, past or malformed `Retry-After` no longer means "retry now".**
  ([#689](https://github.com/rejifald/StitchAPI/issues/689)) **Behaviour change: `Retry-After: 0`
  now waits the configured `backoff`.** So do an HTTP-date at or before the clock (a vendor clock
  that runs behind), and values like `+120`, `1.5`, `-5` or an ISO 8601 date, which `Date.parse`
  read as past dates. With `throttle.delegate`, such a value leaves `RateLimitError.retryAfter`
  `undefined`, so a served stitch sends no `Retry-After`; `cookieSession`'s `onFailure` omits it too,
  and now measures a dated header on the stitch's `clock`. An asctime date is read as UTC, not in the
  host's time zone, and an RFC 850 year more than 50 years ahead is read as the past century.
- **A finished wait no longer leaves a listener on the abort signal.** Each backoff sleep added one
  to the caller's signal and kept it, so a long-lived signal collected them. A lease poll would have
  added one about every 25 ms.
- **A wait longer than about 24.8 days is no longer cut to nothing.** `setTimeout` reads a delay
  past 2147483647 ms as 1 ms, so a huge `Retry-After` retried at once, and a `'30d'` `timeout.each`
  or `timeout.total` expired at once. Such a delay is now waited out in full, and an abort still
  ends it straight away.
- **An abandoned call stops polling for a fleet-wide slot.** ([#693](https://github.com/rejifald/StitchAPI/issues/693))
  With `throttle.concurrency` on a store that leases, a caller that aborted or ran out of
  `timeout.total` was freed, but the poll behind it kept calling `store.lease`, for ever on a store
  that never granted. It now stops: `AcquireOptions` gains `signal`. An acquire that rejects also
  holds nothing now. A store that threw from `reserve` or `increment` left the slot taken (without
  the lease verbs, for good), and a seam member's own gate could leave the shared bucket's slot held.
- **An aborted adapter call rejects with the signal's own reason.**
  ([#708](https://github.com/rejifald/StitchAPI/issues/708)) `axiosAdapter` surfaced axios's
  `canceled`, and `xhrAdapter` and `rnStreamAdapter` (`@stitchapi/react-native`) an error of their
  own, so `abort(reason)` was lost on every transport but `fetch`. `rnStreamAdapter` also sent a
  request whose signal was already aborted, and on a real `XMLHttpRequest` an abort mid-stream
  closed the body as if it had finished.
- **`rnStreamAdapter` no longer passes a failed request off as a finished one.**
  (`@stitchapi/react-native`) `XMLHttpRequest` reaches `DONE` before it reports an error, so a
  network failure resolved as an empty `status: 0` response, or closed a half-received body as if it
  were whole. The call now rejects, or the body stream errors, on a native timeout too.
  `reader.cancel()` also stops throwing on the already cancelled stream. `xhrAdapter`, which handles
  its unary calls, no longer hangs on a native timeout: it rejects as on a network error.
- **A trace sink that throws no longer fails the call it observes.** A throw from a sink's `handle`
  escaped into the run, so a full disk under `fileSink` failed the request; an async `handle` that
  rejected was an unhandled rejection. Both are now caught and warned about once per sink, naming the
  kind of error but not its message, which can quote the unredacted event. In `multiplex`, one failing
  sink no longer keeps an event or a `flush` from the others (`flush` still rejects, once all have had
  their turn), and `seam.close()` closes the store even when the sink fails to flush.
- **One failure no longer cuts a shutdown short.** `SeamRegistry.closeAll` in `@stitchapi/nest`
  stopped at the first seam that failed to close and left the rest open. `seam.close()` left a
  separate `vault` open when the store failed to close, and a `postmessage` channel left its pending
  requests waiting when its transport failed to detach. Each now finishes the whole teardown, then
  rejects with the first failure.
- **A failed load of the cache engine is tried again.** One failed `import('stitchapi/cache')` (a
  dropped chunk request, say) made every later call of that stitch fail. The next call now loads it
  again. The `STITCH_EXPORT=otlp` exporter likewise loads again for the next stitch built.

- **An error from another copy of `stitchapi` is passed on unchanged.** A `StitchError` from a second
  copy of the package that reached a stitch from outside (thrown by its `transform`, say) was wrapped
  in a new one. It is now recognised by `isStitchError`, as everywhere else.
- **An aborted call no longer counts as a circuit failure.** A run ended by its caller's own
  signal now records neither a failure nor a success, so unmounting a component, changing its
  input, `cancel()` or a superseding `refetch()` cannot open the breaker on a healthy host. The same
  goes for the members that `all`, `any` and `race` cancel.
  ([#705](https://github.com/rejifald/StitchAPI/issues/705))
- **`stitch export --openapi`, the MCP listing, `stitch diagram`, `stitch init` and `stitch run` now
  name the call a stitch really makes.** All read one read-out of `__config`, which joins `baseUrl`
  and `path` the way the engine does. GraphQL and LLM operations are exported as `post`, not `get`,
  so one that meets a POST on the same path now raises the duplicate warning: regenerate a committed
  spec. `https://h.test` + `a` no longer reads `https://h.testa`, an absolute `path` is no longer
  appended to `baseUrl`, and a `baseUrl` with no `path` keeps the trailing slash the request carries.
  `llm` and `download` stitches read as `POST` and `GET` even over an inherited `method`.
- **`stitch export --openapi` keeps the query and fragment out of `servers[].url`.** An endpoint with
  no `/` after the host (`https://h.test?a=1`, `https://h.test{?q}`) put them in the server; now the
  server ends at the host and the template's variables are declared as parameters.
- **A client that leaves stops the stitch, even while the upstream is silent.** ([#868](https://github.com/rejifald/StitchAPI/issues/868))
  `streamStitchSse` and `serve` used to notice only at the next event, and `@stitchapi/next` not at
  all without `signal`. A client that left before `streamStitchSse` was called never starts the stitch,
  where the host can tell. `@stitchapi/next` now also reads the upstream no faster than the client does.
- **A run that fails, or whose client leaves, sends its closing `done` to the trace.** The SSE hosts
  and `serve` stopped reading such a run too early, so `otlp.sink` exported no span for it.
- **`@stitchapi/fastify`'s `streamStitchSse` keeps headers already set on the reply**, such as CORS
  headers from a plugin. ([#886](https://github.com/rejifald/StitchAPI/issues/886))
- **`@stitchapi/express`'s `streamStitchSse` works with `req` on a `POST` whose body was already
  read.** The request's `close` event ended the stream before its first frame.
- **`stitch run` prints a `BigInt` in an event as its decimal string**, where it used to stop with an
  error, and a `verdict.flag` that is `0n` fails the call with its own message.
- **A `delta.data` shaper may return an object.** It used to throw; the object is now sent as JSON.
  A lone carriage return in the data starts a new `data:` line, as the SSE format requires.
- **`serve` turns a result into JSON before it sends a header.** A value that cannot be serialised
  answers `500` instead of an empty `200`, and a `BigInt` is written as its decimal string, in JSON
  and SSE alike. A name or path it cannot decode answers `400`.
- **`cache.keyOf(input)` returns the key a run stores under when the stitch has an `input`
  schema.** It keyed the input as passed, while a run and `invalidate(input)` key the parsed value,
  so a schema that strips, coerces or transforms made it name an entry that did not exist. Input the
  schema rejects now gives `undefined`. A custom `cache.keyOf` function receives the parsed input
  here too.

- **`__config.kind` is typed as always present.** ([#854](https://github.com/rejifald/StitchAPI/issues/854))
  `RedactedStitchConfig.kind` was optional and documented "absent for the default `http`", but a
  stitch's `__config` always carries its surface id: `'http'` for a plain stitch. The type is now
  `kind: string`, so `__config.kind ?? 'http'` is no longer needed. `stubStitch` (`stitchapi/testing`)
  sets `kind: 'http'` on its `__config` too, matching a real stitch. Code that builds a
  `RedactedStitchConfig` by hand must add `kind`.

- **Under CommonJS, `stitchapi` and every `stitchapi/*` subpath share one `StitchError` and one
  `RateLimitError` class.** ([#896](https://github.com/rejifald/StitchAPI/issues/896)) The CJS
  build did not code-split, so `lib/graphql.js`, `lib/sse.js`, `lib/stream.js`, `lib/llm.js`,
  `lib/postmessage.js`, `lib/download.js` and `lib/testing.js` each carried their own copy of both
  classes beside the root's: 8 definitions of each in the CJS output. An error thrown through a
  subpath failed `e instanceof StitchError` / `e instanceof RateLimitError` against the classes
  `require('stitchapi')` exports. The CJS build now code-splits like the ESM one, so each class is
  defined once and `instanceof` holds across the root and every subpath. The CJS output shrinks
  from 587 KB to 150 KB in all, and `require('stitchapi')` now loads the cache engine and the OTLP
  exporter lazily, with a `require` on first use, as the ESM build does. The ESM build's tree-shaken
  size is unchanged. Across two copies of the package in one process (the CJS build beside the ESM
  one, or two installed versions) `instanceof` still cannot hold: check with `isStitchError`.
- **`throttle: { delegate: true }` now throws `RateLimitError` when an `sse` or `stream` stitch is
  rate-limited on open.** It used to throw a plain `StitchError`, so `retryAfter` and the
  response were only reachable on the buffered path, and the `error` event carried no
  `retryAfter`. Both surfaces now match the buffered call, and the rejection is still terminal
  (no reconnect). `RateLimitError` subclasses `StitchError`, so existing `instanceof` checks keep working.

- **`@stitchapi/react` and `@stitchapi/vue` refetch when an `Authorization` header changes, and a
  `bigint` input no longer refetches on every render.**
  ([#880](https://github.com/rejifald/StitchAPI/issues/880)) The hooks detected input changes with
  the redacted query key, so a new token looked like the old one and the call was not re-run; a
  `bigint` made `JSON.stringify` throw, and the fallback was a random key that re-ran the call on
  every render. Each binding now keeps a private change key that holds the raw input in memory
  only — it is not returned, logged, exported or put in a query key — and serialises a `bigint`,
  a function and a cycle deterministically.

- **`useStitch` reaches `success` under React StrictMode and `<Activity>`, and a re-subscribed
  Svelte store runs again.** ([#879](https://github.com/rejifald/StitchAPI/issues/879)) Both used
  to be stuck on a handle that the first unmount had destroyed. This covers `@stitchapi/react`,
  `@stitchapi/react-native`, `@stitchapi/expo` and `@stitchapi/svelte`.
- **The latest `onSuccess` / `onError` is the one called, in every binding.**
  ([#879](https://github.com/rejifald/StitchAPI/issues/879)) Vue kept the callbacks it saw when
  the query was created.
- **Two `@stitchapi/solid` stores no longer share one state object.**
  ([#879](https://github.com/rejifald/StitchAPI/issues/879)) Every `createStitch` call adopted the
  same module-level seed, so one store's result showed up in the others.

- **`stitchQueryFn` passes RTK Query's `signal` to the stitch.** (`@stitchapi/rtk-query`,
  [#879](https://github.com/rejifald/StitchAPI/issues/879)) Aborting a query used to leave its
  request running. Your own `input.signal` still works; either one aborts.

### Security

- **The logger and error-monitoring sinks strip more from a logged URL.** `loggerSink` now drops
  the whole query and the fragment from a `start` event's URL. `traceView`, and so the Pino,
  NestJS, Fastify and Sentry sinks, drop the fragment as well as the query, and drop userinfo from
  protocol-relative and unparseable URLs too.
- **The `@stitchapi/fastify` and `@stitchapi/nest` logger sinks no longer log URL userinfo.**
  `fastifyLoggerSink` and `nestLoggerSink` stripped only the query string from a `start` event's
  URL, so HTTP Basic credentials in a `baseUrl` (`https://user:pass@host`) reached the logs. Both
  now strip the userinfo too, as the Pino and Sentry sinks already did. Rotate a credential that
  may have been logged.
- **A secret nested in a query input no longer reaches the query key.**
  ([#880](https://github.com/rejifald/StitchAPI/issues/880)) `stitchKey` and `swrKey` redacted
  header values only, so `query: { access_token }`, `params: { apiKey }` or a `password` inside
  `body` was written in clear into keys that cache providers persist and devtools display —
  although the docs said registered secret names were redacted from keys. Every secret-named
  field is now replaced at any depth.

## [1.0.0-rc.9] — 2026-10-22

`1.0.0-rc.8` was never tagged or published, so this is the first release since `1.0.0-rc.7`.
Upgrading from rc.7, read the [1.0.0-rc.8](#100-rc8--2026-09-17-never-published) entry below as
well; both sets of changes ship here. `@stitchapi/download` is not published with this release
([#843](https://github.com/rejifald/StitchAPI/issues/843)).

### Added

- **A throttle that cannot be fleet-wide on its store says so, once — an `info` event, topic
  `throttle.per-process`.** ([#725](https://github.com/rejifald/StitchAPI/issues/725)) A shared
  store makes `rate` fleet-wide through `reserve` (or the `increment` counter fallback) and
  `concurrency` through the `lease`/`release` pair. A store without those verbs degraded to
  per-process limits in silence: no console line, no trace event, and `.report()` echoed the
  declaration unchanged, so nothing answered "is my limiter fleet-wide right now?". Now the first
  acquire of a store-backed throttle that falls back emits one `info` event naming the limit and the
  missing verbs — `rate: the store has no reserve or increment`,
  `concurrency: the store has no lease/release`, joined by `; ` when both apply. Once per throttle
  (a seam bucket, a member's own throttle), never per call; a store with the verbs, and a stitch
  with no `store` at all, emit nothing. `StitchEvent`'s `info.topic` is an open `string`, so this is
  a new topic value, not a type change.

- **The OTLP sink resolves a resource: `otlp.sink({ resource })`, `OTEL_SERVICE_NAME` and
  `OTEL_RESOURCE_ATTRIBUTES`.** ([#872](https://github.com/rejifald/StitchAPI/issues/872)) Each
  exported batch now carries `telemetry.sdk.name`/`language`/`version`, then the
  `OTEL_RESOURCE_ATTRIBUTES` pairs (percent-decoded; a value that fails to decode is discarded
  whole), then `service.name` from `OTEL_SERVICE_NAME` (else `unknown_service`), then the sink's
  `resource` option over all of it. The instrumentation scope carries the package version, and the
  batch carries the `schemaUrl` of the semantic-conventions release it follows (1.44.0).
  `SpanExporter.export` receives the resolved resource as a second argument and `otlp.json` takes
  it as one, so a custom transport ships the same resource the default exporter does.

- **The default OTLP exporter reads the standard OTel exporter variables.**
  ([#872](https://github.com/rejifald/StitchAPI/issues/872)) `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is
  a full URL, used as-is and winning over `OTEL_EXPORTER_OTLP_ENDPOINT` (a base URL, `/v1/traces`
  appended); `OTEL_EXPORTER_OTLP_HEADERS` and its traces-specific `OTEL_EXPORTER_OTLP_TRACES_HEADERS`
  are comma-separated `key=value` pairs with percent-encoded values, merged under any `headers`
  option (an explicit header wins over the environment's, whatever the case of its name). An empty
  variable counts as unset. `OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_RESOURCE_ATTRIBUTES` now split a
  pair on its **first** `=`, so a value that contains one (base64 padding) is no longer truncated.

- **`StitchEvent` gains the fields the span tree is built from — all optional, all additive.**
  ([ADR 0017](docs/adr/0017-outbound-trace-context-propagation.md) D6) `start.surface` (the surface
  id), `start.transport` (`'http'`, or the id of a surface that replaces the transport) and
  `start.template` (the stitch's unexpanded path template, `/users/{id}`; see the span naming
  below);
  `progress.spanId`/`parentSpanId` on a `request` step (the engine-minted id of that physical
  request, and its run or page) and on a `paginate` step (the page it closes); `progress.status`
  on a `retry`, an `auth` refresh and a `paginate` step; `errorType` on an `error` event and on a
  `retry` that re-attempts a throw — the failing error's class (`TimeoutError`, `RateLimitError`),
  omitted for a plain `Error`. `TimeoutError` now sets its `name`, so it reads `'TimeoutError'`
  in a minified build instead of `'Error'`.

- **The MCP tools carry `annotations`.** ([#866](https://github.com/rejifald/StitchAPI/issues/866)
  / [P22](docs/CONTRACT.md#p22--a-standards-interop-contract-uses-the-standards-field-names))
  `list_stitches` and `describe_stitch` are `readOnlyHint: true, openWorldHint: false`: they read
  the in-process registry and make no request. `run_stitch` is
  `readOnlyHint: false, destructiveHint: true, openWorldHint: true`. It fronts every registered
  stitch, a write included, so it claims nothing it cannot promise for all of them. `destructiveHint` is the spec's
  own default and is set explicitly, so a host lands on the cautious side without having to know
  the default. Additive: no existing field moves.

- **An experimental tier outside the 1.x freeze: `stitchapi/llm`, `stitchapi/postmessage`,
  `stitchapi/pipe`, `@stitchapi/openapi`, `@stitchapi/vercel-ai`, `@stitchapi/fingerprint-typebox`
  and `@stitchapi/shell`.**
  ([P26](docs/CONTRACT.md#p26--an-experimental-tier-sits-outside-the-freeze),
  [#841](https://github.com/rejifald/StitchAPI/issues/841)) Versions are lockstep, so `1.0.0` would
  have put every published package under
  [P19](docs/CONTRACT.md#p19--the-alias-obligation-is-scoped-to-the-ga-channel)'s deprecation
  obligation at once — including seven surfaces whose shape is not settled. Those seven now ship in
  the lockstep version with a narrower promise: a **minor** release may change their shape or
  behaviour, each such change is listed in this file with a one-line migration, and no `@deprecated`
  alias is owed. A **patch** release does not change one of them, so a `~1.0.0` pin stays on what
  you built against. The one exception is a security fix, which may change a surface's behaviour
  (never its shape) in a patch: it is the minimal change that closes the vulnerability and is
  listed under the release's `### Security` heading with a one-line migration. Every other
  contract rule still applies to them. Apart from the one type moved under Changed, no symbol,
  field or behaviour moves.

    The tier is marked in three places. Each of the 53 symbols the seven surfaces export carries an
    `@experimental` JSDoc tag, on every overload signature (so an editor shows it on hover whichever
    form of `all` or `stitchTool` you call); each surface's docs page or README opens with an
    _Experimental_ banner, and a docs page that teaches a surface carries a short note of its own;
    and a new [Stability](https://stitchapi.dev/docs/reference/stability) page in the Reference
    section lists the members, with the version each entered the tier, and says how a surface
    graduates — a dedicated docs-site page, no open issue proposing a change to its public shape,
    and one minor release with no breaking changelog entry for it. A package's CLI
    (`stitch-openapi`) is part of its surface. No stable entry point re-exports or names an
    experimental symbol. A new ratchet rule, **R12**, reads the member table in P26 and fails the
    gate when an exported symbol of a listed surface lacks its tag (on every entry point of a member
    package), when a tag appears anywhere else, or when a published file outside the tier imports a
    member, so the table stays the one list. It enters at zero, it is the one rule that cannot be
    baselined, and a self-test that mutates a miniature repository runs with it. The full
    compatibility policy — what counts as breaking, the TypeScript and Node floors — is
    [#842](https://github.com/rejifald/StitchAPI/issues/842) and extends the same page.

- **`isStitchError(err)` — one check for "is this a stitch failure?".**
  ([#867](https://github.com/rejifald/StitchAPI/issues/867)) Exported from the root. It is true
  for `StitchError` and every subclass (`RateLimitError` today, and any class that extends it
  later), and it also matches an error raised by a second copy of `stitchapi` in the process.
  Under CommonJS each `stitchapi/*` subpath bundles its own copy of the class, so an error from
  `stitchapi/graphql` is not an `instanceof` the root's `StitchError`; two installed versions do
  the same. The constructor now sets a non-enumerable `Symbol.for('stitchapi.error')` brand (a
  frozen cross-version key, CONTRACT.md P10), and the guard checks it after an `instanceof` fast
  path. The guard is strict: a spread or JSON copy does not carry the brand, and neither does a
  plain `Error` that only sets `name = 'StitchError'`.

    **BREAKING CHANGE for code that replaces a name check with this guard:** a fake built as
    `Object.assign(new Error(…), { name: 'StitchError' })` is not a stitch error to
    `isStitchError`, so a test double that passed `err.name === 'StitchError'` stops matching.
    Migration: construct real errors in tests, with `new StitchError(…)` or
    `new RateLimitError(…)`. (The host adapters' `stitchError.is` stays lenient on purpose; see
    Security.)

- **`stitch serve` sends `Retry-After` for a delegate-backoff rate limit.**
  ([#867](https://github.com/rejifald/StitchAPI/issues/867)) When the failure is a
  `RateLimitError` whose upstream gave a usable `Retry-After`, the JSON response carries a
  `Retry-After` header in whole seconds (the parsed `retryAfter`, rounded up, capped at one day).
  A value that is not finite sends no header. Before, the 429 passed through and the backoff hint
  was dropped.

### Changed

- **BREAKING CHANGE: `StitchStore.increment` is optional — a store needs only `get` and `set`.**
  ([#882](https://github.com/rejifald/StitchAPI/issues/882)) `increment` joins `reserve` and the
  lease pair as a capability a feature uses when the store has it. It was required, yet
  `@stitchapi/cloudflare-kv` could only reject it, because Workers KV has no atomic read-modify-write
  — so throttle `rate` and bulk cache invalidation both failed at runtime on a first-party store.
  Each feature now handles the absence:

    - **Bulk cache invalidation needs no counter.** `cache.invalidate()` / `seam.invalidate()` write
      a fresh random integer generation with `set` instead of incrementing it — a generation only
      has to change. Generations a counter wrote before keep their numeric prefix, so no cached entry
      is stranded before its next bump, and a process still on the counter version reads the new
      value too.
    - **Throttle `rate` falls back reserve → increment → in-process pacing.** With neither verb, the
      in-process limiter paces the call (its spacing, so a fleet of N emits N×), announced once by
      the `throttle.per-process` event above. It is the very limiter a store-less stitch runs, so
      `pool: 'host'` still pools across stitches in one process — attaching a get/set store for
      caching does not undo it.
    - **`vaultView` forwards `increment` only when the backend has it**, as it already did for
      `reserve` and the lease pair, so a view never advertises a counter its backend lacks.

    Migration: code that calls the verb directly on a `StitchStore`-typed value now needs
    `store.increment?.(key, ttl)` or a presence check; stores that implement it are unaffected.

- **BREAKING CHANGE (`@stitchapi/cloudflare-kv`): `cloudflareKvStore` has no `increment`.** The
  rejecting stub and its `INCREMENT_UNSUPPORTED` message are gone: the store implements exactly
  `get`/`set`, the two verbs Workers KV can honour. Cache (bulk invalidation included) and sessions
  work fully; a `throttle` over it now paces per isolate and emits `throttle.per-process` instead of
  throwing on the first rate-limited call. The package now runs `conformance.store` (base group) in
  its own tests, and its README documents KV's ~60 s write propagation, which bounds how fast a cache
  invalidation is seen elsewhere.

- **`conformance.store` checks the capabilities a store has.** (`stitchapi/testing`) The rules are
  four groups — **base** (`get`/`set`, always), **counter** (`increment`), **pacing** (`reserve`)
  and **lease** (`lease` + `release`) — and a group runs only when the store implements its verbs,
  so a `get`/`set` store passes on the base group. The entry name and signature are unchanged. One
  rule moved: `keys: writes are isolated by key` now covers `set` only, and the counter half is the
  new `increment: counters are isolated by key`. A missing group is not a violation, so a store that
  ships a capability should also assert it is present beside its conformance run. Two rules are
  new: a safe integer must round-trip through `set`/`get` as a `number` (cache invalidation stores
  its generation that way, and a store that stringifies it turns `invalidate()` into a silent
  no-op), and `lease` without `release` — or the reverse — is a violation, since the throttle
  ignores half a pair.

- **BREAKING CHANGE: `otlp` moves to `stitchapi/otlp`.** ([#871](https://github.com/rejifald/StitchAPI/issues/871),
  [#872](https://github.com/rejifald/StitchAPI/issues/872), [ADR 0021](docs/adr/0021-auth-strategies-move-to-a-subpath.md)
  addendum) The span-tree rewrite below put the core bundle 0.45 KB over its budget, so the OTLP
  pipeline leaves the root entry the way the auth strategies did: the `otlp` namespace
  (`otlp.sink`/`otlp.exporter`/`otlp.json`) and the `OtelSpan`, `OtelSpanEvent`, `SpanAttributes`,
  `SpanExporter` and `OtlpOptions` types are no longer exported from `stitchapi`. Pre-GA hard break,
  no root re-export ([CONTRACT D5](docs/CONTRACT.md#0-resolved-decisions)). The `STITCH_EXPORT=otlp`
  toggle needs no import and is unchanged: the exporter loads on first use, holds the events of a call
  that starts before it has loaded and sends them in order, and a load failure prints one warning
  rather than failing a call. Measured with the size gate's new accounting (the next entry):
  whole entry 24.62 → 20.93 KB gzip, `import { stitch }` 21.83 → 18.14 KB (advertised
  `~25 / ~22 kB` → `~21 / ~18 kB`), the subpath 3.17 KB.

    Migration — `import { otlp } from 'stitchapi'` → `import { otlp } from 'stitchapi/otlp'`, and the
    same for the types.

- **The size gate measures what a code-splitting bundler ships; the cache engine and the OTLP
  exporter are budgeted as their own entries.** ([#709](https://github.com/rejifald/StitchAPI/issues/709))
  `scripts/bundle-size.mjs` re-bundles without code splitting, and esbuild then inlines every
  `import()` it can resolve, so both root scenarios carried ~3 KB gzip of cache engine (reached by
  a lazy `import('./cache')` that `tsup`'s ESM build keeps in its own chunk) and, after the move
  above, the OTLP chunk too. Both root scenarios now name those chunks in `defer`, which keeps them
  external, as the async chunks a splitting bundler (Vite, Rollup, webpack, esbuild `--splitting`)
  emits and downloads on first use. Each chunk is its own gated scenario (`stitchapi/cache` 3.44 KB,
  `stitchapi/otlp` 3.17 KB), and the gate now fails if a `defer` names a chunk the build no longer
  imports lazily or one it imports statically (a static edge would drop out of the measurement
  instead of being counted). Whole entry 24.62 → 20.93 KB gzip, `import { stitch }` 21.83 → 18.14 KB;
  the advertised `~25 / ~22 kB` becomes `~21 / ~18 kB`. That is what `import { stitch }` ships up
  front: a bundler that does not split dynamic imports inlines both chunks (~26 / ~23 KB). The
  budgets drop from 24.80 / 22.00 to 21.45 / 18.65 KB; the headroom is ~0.5 KB on purpose, for the
  PRs queued behind this one.

- **BREAKING CHANGE (dashboards): the OTLP export is a span tree — an INTERNAL run span over one
  CLIENT span per physical request.** ([#871](https://github.com/rejifald/StitchAPI/issues/871),
  [ADR 0017](docs/adr/0017-outbound-trace-context-propagation.md) D6) The sink exported one CLIENT
  span per call, named `{method} {stitch}`, carrying every `http.*` attribute, with child spans
  only for a retried or paginated call and ids minted at export. Attributes, kinds and names
  move between spans, so it is fixed before 1.0, after which a dashboard or alert keyed on them
  would break on every change:

    | Span    | Kind     | Name                      | Carries                                                                                                                                                    |
    | ------- | -------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | run     | INTERNAL | the stitch's name         | `stitch.name`, `stitch.surface`, the progress/info/drift span events, the run's status                                                                     |
    | page    | INTERNAL | `page N`                  | `stitch.page` — a child of the run, one per page                                                                                                           |
    | attempt | CLIENT   | `{method} {url.template}` | `http.request.method`, `url.template`, `url.full`, `server.address`, `server.port`, `http.response.status_code`, `http.request.resend_count`, `error.type` |

    An HTTP attempt span is named `{method} {url.template}` — `GET /users/{id}` — per the OTel HTTP
    client conventions, and `url.template` carries the same template.
    ([#900](https://github.com/rejifald/StitchAPI/issues/900)) The template is the stitch's own
    low-cardinality **path** template, as written and unexpanded: `path` under a static `baseUrl`'s
    path prefix, or a templated `url`, with the scheme, authority (userinfo, host, port), query
    (a literal `?…` and a `{?q}`/`{&q}` operator) and fragment removed — so an expanded value, a
    query string or a credential can never reach a span name. Where no low-cardinality template is
    known the name is the bare method and `url.template` is absent: a function `url` or `baseUrl`
    (computed per call), and an absolute `url` with no `{…}` variable (a single literal URL whose
    path may be an id or a secret). Fixed before 1.0 because adding the template later would rename
    every HTTP span. The `start` event carries it as the new optional `template` field. A
    scheme-relative `url` (`//user:pass@host/x/{id}`) is authority too: the template is
    `/x/{id}`, never the userinfo.

    The attempt span's HTTP attributes follow the client conventions: a method semconv does not
    name (anything outside `CONNECT`, `DELETE`, `GET`, `HEAD`, `OPTIONS`, `PATCH`, `POST`, `PUT`,
    `QUERY`, `TRACE` — the semconv 1.44 well-known set) is `http.request.method = _OTHER` with the
    verb in the new `http.request.method_original`, and the span is named `HTTP` or
    `HTTP {url.template}`; `OTEL_INSTRUMENTATION_HTTP_KNOWN_METHODS` (a comma list) replaces the set;
    `server.address` is the bare host (an IPv6 literal without its brackets); `server.port` defaults
    to 443 and 80 for `https:` and `http:` only, and is absent for another scheme with no port.
    `stitch.attempt` is the 1-based ordinal of the physical request within its page (or the run),
    not the engine's counter: an auth refresh resends without counting against `retry.attempts`, so
    two attempts used to both read `1`.

    An attempt span exists for **every** request, a clean single call included (one span → two),
    and nests under its page. A surface that replaces the HTTP transport (`shell`, `postmessage`)
    exports an INTERNAL attempt named for the surface with no `http.*` — `url.full` no longer reads
    `shell:git`. Ids are minted by the engine at request time and read off the `progress` events,
    never invented at export. Status follows the OTel conventions: a success stays **UNSET** (was
    `OK`); a failure is ERROR with `error.type` set to the error class, else the HTTP status, else
    `_OTHER` (was the literal `'error'`). An attempt answered with a 4xx/5xx is ERROR even when the
    run recovers. The status description is kept only where it adds something: a 4xx/5xx is already
    on `error.type` (and, on an attempt, `http.response.status_code`), so the engine's `HTTP 503`,
    `status 503` and `refresh` messages are not repeated, while a timeout's text or a contract
    violation's message stays; a failed page span carries the same `error.type` and description as
    its run. `server.port` is new; the span-event attribute `stitch.waited_ms` is now
    `stitch.waited` ([P17](docs/CONTRACT.md#p17--one-canonical-duration-form)); `service.name` is no
    longer `stitchapi` (see Added). The public types widen to match: `OtelSpan.kind` is the OTLP
    span-kind set rather than the `'CLIENT'` literal, and `SpanAttributes` values may be
    homogeneous arrays — a consumer that implements `SpanExporter` and switches on `kind` must
    handle `'INTERNAL'`.

    Migration — re-key HTTP panels and alerts from the run span to its CLIENT child (`kind =
CLIENT`, name `{method} {url.template}`, e.g. `GET /users/{id}`), key per-stitch panels on
    `stitch.name`, rename `stitch.waited_ms` to
    `stitch.waited`, set `OTEL_SERVICE_NAME` (or `resource`) for the service you used to find under
    `stitchapi`, and stop filtering on `status = OK`.

- **BREAKING CHANGE: `stitch run`, `stitch serve`, `stitch diagram --name` and the MCP tools resolve
  a stitch by its registry key only.** ([#866](https://github.com/rejifald/StitchAPI/issues/866),
  part of [#863](https://github.com/rejifald/StitchAPI/issues/863); pre-GA hard break per
  [D5](docs/CONTRACT.md#0-resolved-decisions)) `selectStitch` fell back from the key to each
  stitch's configured `name`, so a registry that renamed a stitch to hide it
  (`{ approvedRefund: issueRefund }`) still answered to `issueRefund`. The stitch was callable
  and absent from `list_stitches` and `GET /` at the same time, which inverts the one allow-list
  seam the MCP surface has. The lookup was also a plain `registry[name]`, so `constructor` and `toString`
  resolved to `Object.prototype` members. Resolution is now `Object.hasOwn` on the registry, and the
  callable identity is exactly what the listings show. The "unknown stitch … Available: …" error is
  unchanged. `toMermaid`'s name filter, behind `stitch diagram --name` and `describe_stitch`'s
  diagram, follows the same rule. `StitchConfig.name` stays what its JSDoc always called it: a label
  for events and traces. The one exception is unchanged: a module's `default` export has no export
  name, so `collectStitches` keys it by its configured `name` (else `default`), the only name it has.

    **Migration:** call a stitch by its export name (`stitch run getUser`, `POST /stitch/getUser`,
    `run_stitch { "name": "getUser" }`), not by its configured `name`. Where the two differed, export
    the stitch under the name your callers use.

- **BREAKING CHANGE: request header names are lower-case wherever they are read.**
  ([#866](https://github.com/rejifald/StitchAPI/issues/866); pre-GA hard break per
  [D5](docs/CONTRACT.md#0-resolved-decisions)) The engine folds every request header name to lower
  case in `buildRequest`, so the `headers` of the request a custom adapter receives,
  `hooks.onRequest`'s `ctx.req.headers`, `stitchapi/testing`'s `MockCall.req`, and the `req` a
  `MockMatch` predicate or a `calls(filter)` is handed all carry lower-case names (`content-type`,
  `x-trace`, `idempotency-key`, and the `last-event-id` an SSE reconnect sets). They carried the
  authored spelling before. A credential strategy and a caller's header could not be made to collide
  without one spelling: see the cookie and header bullet under Security. `fetch`, axios and XHR are
  case-insensitive and need nothing.

    **Migration:** read request headers by their lower-case name: `req.headers['content-type']`,
    `ctx.req?.headers['x-trace']`, `mockAdapter({ match: (req) => req.headers['x-trace'] === '1' })`.
    A lookup by the authored spelling (`['X-Trace']`) is `undefined` now; compare case-insensitively
    where the casing is not under your control. Where two sources spelled one header differently (the
    config's `X-Trace`, the call's `x-trace`) the call's wins and only one is sent. A header a hook
    adds by mutating `ctx.req.headers` is written after the fold and keeps the spelling you give it.

- **BREAKING CHANGE: `NoRequestShapeOnLlm` moves from `stitchapi` to `stitchapi/llm`.**
  ([P26](docs/CONTRACT.md#p26--an-experimental-tier-sits-outside-the-freeze),
  [D5](docs/CONTRACT.md#0-resolved-decisions)) The type rejects `method` and `wire.body` on an
  `llm()` config and nothing else reads it, but it sat in the stable root barrel, where the 1.0
  promise would have frozen the shape of an experimental surface. A stable entry point may not
  name an experimental type, so the type moves into the surface that uses it. A hard break with no
  alias, which D5 allows before 1.0 GA. Only code that named the guard itself changes; `llm()`
  applies it for you.

    ```ts
    -import type { NoRequestShapeOnLlm } from 'stitchapi';
    +import type { NoRequestShapeOnLlm } from 'stitchapi/llm';
    ```

- **The host adapters and `@stitchapi/download` need a `stitchapi` that ships `isStitchError`.**
  ([#867](https://github.com/rejifald/StitchAPI/issues/867)) `@stitchapi/express`, `fastify`,
  `hono`, `next`, `nest`, `elysia` and `download` import `isStitchError` at runtime, so their
  `stitchapi` peer floor is raised from `^1.0.0-rc.1` to the release that first ships it. The
  published rc.8 core does not have it, and `check:release` only requires the floor to admit the
  in-repo version, so the real minimum is set when that release is published (the release PR).
  With an older core installed they would fail at link time.

### Fixed

- **`nestBorrowStore` forwards every capability the store has.** (`@stitchapi/nest`) It hard-coded
  `get`/`set`/`increment`, so a borrowed store lost `reserve` and the lease pair and a seam over it
  ran `rate` on the counter fallback and `concurrency` per process — silently, since the app's store
  did have the verbs. It now forwards `increment`, `reserve` and the `lease`/`release` pair only when
  present (the pair together or not at all), and still omits `close`.

- **An OTLP export that fails says so once, and the OTel environment lists ignore a blank name.**
  ([#872](https://github.com/rejifald/StitchAPI/issues/872)) Every export path swallowed its
  failure, so a wrong endpoint, a refused credential or a header `fetch` rejects dropped every
  batch silently. The first failure in a process — a network error, a non-2xx answer, a custom
  exporter that throws — now prints one `console.warn` naming the endpoint (userinfo scrubbed) and
  the reason; later ones are not reported. `STITCH_EXPORT=otlp` follows the same rule: while the
  lazily loaded module is pending a sink holds at most 1000 events (the oldest are dropped, with
  one warning, so a load that never resolves cannot grow memory), and a chunk that does not load, an
  exporter that fails to start or a sink that throws on replay is reported once instead of swallowed.
  `OTEL_RESOURCE_ATTRIBUTES` and `OTEL_EXPORTER_OTLP_HEADERS`/`_TRACES_HEADERS` skip an entry whose
  name is empty or only whitespace (an empty header name makes `fetch` throw), and an empty
  `service.name` (`service.name=`) falls back to `unknown_service`.

- **`spanId` on a `StitchEvent` is documented as "the span this event belongs to".**
  ([#874](https://github.com/rejifald/StitchAPI/issues/874)) The run on `start`, the attempt on
  `progress{request}`, the page on `progress{paginate}`, with `parentSpanId` as its parent: stated in
  the types' JSDoc and the events reference so that stamping ids on every record later fills in
  existing fields instead of renaming any. No behaviour change.

- **Under CommonJS, the secret-key denylist, the fingerprinter registry, the host-pooled rate budget
  and the seam-id counter are one object per process, not one per entry.**
  ([#898](https://github.com/rejifald/StitchAPI/issues/898)) The ESM build code-splits, so every
  entry shares one chunk. The CJS build does not: `lib/index.js`, `lib/auth.js`, `lib/otlp.js`, …
  each bundle their own copy of every module they reach, so a module-level registry existed once per
  entry. In a CJS program, `require('stitchapi/auth').apiKey({ in: 'query', name })` and
  `require('stitchapi').secrets.register(name)` registered a secret query key that the engine and
  `require('stitchapi/otlp')` never saw, so it reached `url.full` and the trace file unredacted; a
  `@stitchapi/fingerprint-*` package registered through `stitchapi/fingerprint` was invisible to the
  cache engine inside `stitchapi` (every schema fell to `refuse`); `pool: 'host'` budgets and seam
  bucket ids were counted per entry, so a `stitchapi` stitch and a `stitchapi/graphql` stitch on one
  host each had a budget of their own. These four, and the two warn-once flags of the OTLP export,
  now live on `globalThis` under `Symbol.for` keys (`src/process-wide.ts`). Every key ends in a layout
  number (`/1`, bumped when the stored shape changes), and a slot is always a `Set` or a `Map`
  that is checked before use: one holding anything else is replaced, never thrown on. ESM was never
  affected. Class identity across CJS entries (`instanceof`,
  [#896](https://github.com/rejifald/StitchAPI/issues/896)) is a separate problem and is not
  changed here.

- **The docs and the agent-rules template send you to `npx stitchapi …`, not `npx stitch …`.**
  ([#861](https://github.com/rejifald/StitchAPI/issues/861)) The executable is `stitch`, but it
  ships inside the `stitchapi` package, and the npm name `stitch` belongs to an unrelated package
  (`stitch@0.3.3`, no bin). `npx stitch` reaches our bin only where `stitchapi` is already
  installed; anywhere else npm downloads the other package, and the day that package publishes a
  bin, everyone following our commands — and every agent following the rule we write into their
  repo — would run third-party code. The agents docs and the blog now say `npx stitchapi …`
  (25 occurrences), and so does `RULES_BODY`, the text `stitch init` writes into `AGENTS.md`,
  `CLAUDE.md` and the other rule files.

    **Existing adopters: `stitch init --check` reports the rule as stale until you refresh it.**
    The shell line inside the rule text changed, so a committed rule no longer matches what the
    installed `stitchapi` would write. Refresh it by re-running the `stitch init` command you used
    originally with `--force` added, keeping the same `--format`, `--project` and `--module`; `--check`
    now prints that exact command, naming only the stale files. A bare `stitch init --force` is the
    wrong command: the default `--format all` writes all seven targets (an adopter who only had
    `AGENTS.md` would get six new files), and leaving out `--project` or `--module` rewrites the rule
    without your stitches list, so `--check --project` keeps reporting it stale. `--force` overwrites
    `AGENTS.md`, `.cursor/rules/stitchapi.mdc`, `.windsurf/rules/stitchapi.md` and
    `.clinerules/stitchapi.md` whole, because they are standalone files; only the marked block is
    replaced in `CLAUDE.md`, `.github/copilot-instructions.md` and `CONVENTIONS.md`. Commit the result.
    It is a one-time cost paid before 1.0, because the rule text is pinned by `--check` and changing
    it after GA would turn every adopter's CI red.

    The bare package name was chosen over `npx stitchapi@rc` on purpose. With no tag, `npx` runs the
    `stitchapi` already installed in the project — no network, and the version you pinned, which
    is also the version `--check` compares against — whereas a tag spec makes `npx` fetch that tag
    and run it even when the project has an older release installed. The rule text therefore does
    not change again when `latest` moves at GA. The trade-off: until 1.0 is stable, npm's `latest` is
    0.7.0, which has no `bin`, so outside a project that has installed `stitchapi@rc` a bare
    `npx stitchapi …` fails with "could not determine executable to run" — the docs now say to install
    the release candidate first. The new `pnpm check:npx-bin` gate fails the build
    on a package runner (`npx`, `pnpx`, `bunx`, `pnpm dlx`, `yarn dlx`, `npm exec`) pointed at the
    bare `stitch` name anywhere in the tracked docs, READMEs, source or workflows, and on
    `stitchapi` ever losing its single `bin` — the property `npx stitchapi` relies on.

- **An MCP server keeps answering after a tool throws.**
  ([#866](https://github.com/rejifald/StitchAPI/issues/866)) A throw outside `run_stitch`'s own
  guard, such as a `describe_stitch` on an entry whose `__config` cannot be read, escaped
  `handle()`. Over stdio every message runs on one promise chain, so that rejection stalled every
  later message, a `ping` included. Unobserved, it could also end the process under Node's default
  `--unhandled-rejections=throw`. Every tool now turns a throw into an `isError` result. A line that
  is valid JSON but not a request object (`null`, `42`, `[]`) is a JSON-RPC `-32600`, and
  `handle()` never rejects. The stdio chain also catches at each link, so a failed write cannot
  stall the messages behind it.

- **An adapter that throws `undefined` or `null` is reported, not a `TypeError`.**
  ([#866](https://github.com/rejifald/StitchAPI/issues/866)) Building the `error` event read a property
  of the thrown value, so `throw undefined` / `throw null` became a `TypeError` out of the engine and
  `.stream()` rejected instead of yielding its `error` and `done` events. The failure is now reported
  as the string it stringifies to (`undefined`, `null`), on every consumer.

- **A `StitchError` from another copy of `stitchapi` keeps its identity in `stitchapi/testing` and
  `@stitchapi/download`.** ([#867](https://github.com/rejifald/StitchAPI/issues/867))
  `failStitch(err)`, the stub's error coercion and `@stitchapi/download`'s `toStitchError` passed
  a `StitchError` through only on `instanceof`. Under CommonJS each entry has its own class, so a
  root-built `RateLimitError` was flattened into a base `StitchError` and lost `retryAfter`. All
  three now use `isStitchError`.

### Security

- **MCP: an error message no longer carries a URL credential to the model.**
  ([#866](https://github.com/rejifald/StitchAPI/issues/866)) `run_stitch` returned
  `(e as Error).message` verbatim. StitchAPI's own messages are request-free, but a message the
  transport wrote quotes the request URL. With `apiKey({ in: 'query' })` on the default
  `fetchAdapter` and a mistyped port, the model received
  `Failed to parse URL from http://api.vendor.test:99999/v1/metrics?api_key=ak_live_…`, from zero
  lines of user code. A `node-fetch`-shaped adapter does the same on any DNS failure. Every error
  text that crosses the MCP boundary is now URL-scrubbed (a free-text companion to the trace
  sinks' `scrubUrl`, now one function — see the #873 entry below): each URL in the text loses its
  userinfo and the values
  of its secret-bearing query parameters (`api_key=REDACTED`), using the same denylist as the trace
  sinks, names registered by `apiKey({ in: 'query', name })` included. A URL the WHATWG parser
  rejects is exactly the one such a message quotes, so the scrub is lexical and never asks `new URL`
  whether the text is well-formed. Punctuation that closes the sentence or the bracket around a URL
  (`) ] , . ;`, a trailing run only: a JWT is dotted) is not part of it, so `(…?key=K), retry` keeps
  its `), retry`. A relative path and a schemeless `//u:p@h/x?key=K` are scrubbed too.
  A `throw` of a non-`Error` value now reaches the model as its string instead of `undefined`.

    The same sweep found the success path leaking too: `describe_stitch` quoted the configured
    endpoint verbatim in its `endpoint`, `pipeline` and `diagram` fields, so a `baseUrl` with
    userinfo (`https://svc:pass@host`) or a secret query pair written into the URL reached the
    model on a call that makes no request at all. Those fields are scrubbed the same way, and
    `list_stitches` returned a literal query pinned into a stitch's `path` (`/v1/{id}?sig=tok`),
    which is now cut: `path` is the route template, and a `{?limit}` operator stays. All three MCP
    tools are now cases in the `no-credential-leak` class guard that every URL-emitting surface must
    join.

- **A transport error's message carries no URL credential, on any surface.**
  ([#890](https://github.com/rejifald/StitchAPI/issues/890), the root cause behind the MCP bullet
  above) The leak was never specific to MCP. `@stitchapi/vercel-ai` hands a failed tool call to the
  AI SDK, which sends `getErrorMessage(error)` to the model as an `error-text` tool result, and
  `stitch serve`, the SSE host adapters, every trace sink, OTLP `status.message`, `@stitchapi/pino`
  and `@stitchapi/sentry` all read the same text. The engine now scrubs it once, where a thrown value
  becomes the error event: `StitchError.message` (awaited, `.safe()`, `.stream()`), the `error`
  event, and the `retry` progress detail that quotes the same message all read
  `…/v1/metrics?api_key=REDACTED` and never the key. The text a surface writes when it rejects a
  response (a GraphQL `errors` message that echoes a URL, an `interpret` verdict) is scrubbed the
  same way, on the `error` event and on the `interpret:` retry detail. It is the scrubber from the
  MCP bullet, so the denylist is the trace sinks' and the names `apiKey({ in: 'query', name })`
  registers are covered, and a relative or schemeless URL is scrubbed like an absolute one. The MCP
  boundary keeps its own scrub as defence in depth.

    **What does not change.** The error the transport threw is left alone: it rides on
    `StitchError.cause`, raw, so its `.code` and an undici cause chain stay readable. Its message is
    the transport's own, so user code that logs `err.cause` itself, or `console.error(err)` (which
    prints the cause chain), still shows the raw URL; so do the `onError` / `onRetry` hooks, which
    receive the error as thrown. `StitchError.url`, the final URL of a failing HTTP response, is
    likewise unscrubbed. Reading those is a decision to look at what the transport saw; scrubbing
    them belongs with `StitchError.toJSON()` in [#873](https://github.com/rejifald/StitchAPI/issues/873).

- **`cookieSession` replaces a same-named cookie instead of joining it.**
  ([#866](https://github.com/rejifald/StitchAPI/issues/866)) `apply` appended the session to any
  `Cookie` header the request already carried. On a stitch that declares an `input.headers` schema,
  a caller (on the MCP surface, the model) could send `SESSION=attacker`, and the vendor received
  `SESSION=attacker; SESSION=sess_live_…`. A vendor that reads the first occurrence then ran the
  call as the forger's session: session fixation. Each pair the session sets now replaces the
  same-named pair through `setCookiePair`, the rule `apiKey({ in: 'cookie' })` already followed. In
  jar mode (`cookie: '*'` / `jar: true`), every pair the login set replaces its twin. Unrelated
  cookies keep their place. The name match is case-insensitive: RFC 6265 calls cookie names
  case-sensitive, but a vendor on ASP.NET reads `session` and `SESSION` as one cookie, so
  `session=forged` must not sit beside the real `SESSION=…`. The wider match also replaces an
  unrelated cookie that differs from the session's name only in case, which is the safe side.

    `setCookiePair` itself replaced only the **first** same-named pair, so
    `sid=forged; theme=dark; sid=forged2` kept a forged `sid` for a vendor that reads the last
    occurrence. It now drops every later duplicate, for `apiKey({ in: 'cookie' })` and
    `cookieSession` alike.

- **A credential header or cookie in another case no longer slips past the strategies.**
  ([#866](https://github.com/rejifald/StitchAPI/issues/866)) The cookie fix above could be bypassed
  with a capital letter. Every auth strategy reads and writes `req.headers` by one key (`cookie`,
  `authorization`, the lower-cased `apiKey` name), so a caller's `Cookie`, `X-API-Key` or
  `Authorization` was a different key to it: the strategy's pair landed beside the caller's, and
  `fetch` joined the two on the wire. `input.headers: { Cookie: 'tracking=xyz; SESSION=attacker' }`
  reached the vendor as `Cookie: tracking=xyz; SESSION=attacker; SESSION=sess_live_…` with the forged
  pair first, and `X-API-Key: FORGED` as `X-API-Key: FORGED, REAL`. Jar mode and
  `apiKey({ in: 'cookie' })` behaved the same. `buildRequest` now folds every request header name to
  lower case once, after the last place a header can be authored (the config's `headers`, the call's
  `input.headers`, the surface) and before auth runs, so there is one spelling to collide on and the
  strategy's value replaces the caller's. Where two sources spell one header differently the later
  one wins: the call's input over the config's.

    The names a hook, a mock or an adapter reads are lower-case now: see the BREAKING CHANGE under
    Changed.

- **Outputs documented as safe to log no longer carry literal secrets — `JSON.stringify(err)`,
  `.report().config`, the JSONL file sink, `stitch run` stdout.**
  ([#873](https://github.com/rejifald/StitchAPI/issues/873)) Each was measured carrying a secret
  verbatim while its docs called it safe to log or echo. **Breaking** (`JSON.stringify(err)` loses
  `body`, and `__config` reads scrubbed values); rc channel, so a hard break with no alias.

    - **`StitchError.toJSON()`** — `JSON.stringify(err)` was `{ status, attempts, body, url, name }`:
      `message` missing (an `Error`'s own `message` is non-enumerable), `body` the unredacted
      upstream payload, and a `RateLimitError` added its raw `response`, `set-cookie` included. It
      is now a `StitchErrorResult`, `{ name, message, status?, attempts, url? }` (a
      `RateLimitErrorResult` adds `retryAfter`): `url` and any URL quoted in `message` — a transport
      error for a malformed URL quotes the whole request URL — are scrubbed of userinfo and secret
      query values, and optional keys are absent rather than `undefined`. `err.body`, `err.url`,
      `err.cause` and `err.response` are unchanged on the live error. **Migration:** read
      `err.body` directly. Not covered: a non-URL secret an adapter put in `message`, and a logger
      that bypasses `toJSON` (pino's `err` serializer).
    - **`__config` scrubs literal secrets.** `redactConfig` stripped live handles but kept literal
      values, so `headers: { authorization: 'Bearer …' }` and
      `url: 'https://user:pw@host/a?api_key=…'` reached `.report().config`, `stitch diagram`,
      `stitch export --openapi` and MCP `describe_stitch`. A string `url` / `baseUrl` / `path` now
      loses its userinfo and secret query values — whatever its shape: absolute, relative
      (`/a?api_key=…`), protocol-relative (`//user:pw@host/…`) or an RFC 6570 template
      (`{?page,token}`, `?api_key={apiKey}` keep their `{param}` slots) — and a secret header
      value reads `[REDACTED]`. The engine still sends the real values from `__rawConfig`, and
      `seam.invalidate(stitch)` reads its cache id from there too. `__config` is a snapshot taken
      when the stitch is built, so `secrets.register` applies to it only when called first. Query
      keys that `@stitchapi/query-core` / `@stitchapi/swr` derive from `__config` now carry the
      scrubbed form, so two stitches differing only by a secret in the URL share a key (#880).
    - **A nameless stitch's name no longer carries its URL secret.** `stitch('https://h/x?api_key=…')`
      stores the URL as `path` and used it as the display name, so every trace record, hook
      argument, console line, OTLP span name and `stitch run` line quoted it. The name is scrubbed
      for display; the store key a cache, throttle or circuit derives from it is unchanged (#845).
    - **One URL scrubber, `scrubUrl`, textual and free-text capable.** It rewrote a URL through
      `new URL`, which left a relative or protocol-relative URL untouched and re-encoded a
      templated one (`{?page,token}` became `%7B?page%2Ctoken%7D=REDACTED`), while the MCP/engine
      error scrub (#866/#890) was a second, `scheme://`-anchored function (`scrubUrls`). They are
      now one implementation, in `util.ts`, that every caller uses: the trace sinks, the OTLP
      `url.full`, `__config`, `StitchError.toJSON`, the engine's error text and the MCP tool
      results. It rewrites the string in place, so a clean URL comes back byte-for-byte, a
      `#access_token=` fragment pair is covered, and any URL in prose or JSON is scrubbed, not only
      one after a `://`: a schemeless or relative one (`//u:p@h/x?token=…`, `/v1?api_key=…`), a
      URL nested in a benign value (`next=https://o/?token=…`, rescanned), a raw `/`, `?` or `#`
      in a userinfo password (base64; a password of digits only reads as a port and is left),
      `;`-separated pairs, and a JSON-escaped `https:\/\/…` with Go's escaped ampersand between
      pairs. A value ends at whitespace, a quote, `}` or a `;k=` pair; only a TRAILING run of
      `) ] , . ;` is cut off (a JWT is dotted, so a credential can hold them inside), and a `{`
      still opens a template slot. It reads the one process-wide secret-key registry, is
      idempotent, leaves non-URL text alone, and is linear on hostile input. Known limits: a
      percent-encoded nested URL, and a secret that contains a raw `;k=`.
    - **The JSONL file sink scrubs secret-named payload fields.** It truncated bodies but never
      redacted them: a password-grant `password` / `client_secret` and a response `access_token`
      reached disk in full. Every key the shared `secrets` denylist matches — in the request body,
      GraphQL variables, the response `data` and each streamed `chunk` — is now `[REDACTED]`, before
      the size cap cuts a `preview`. A secret-named key redacts **every non-empty string beneath it**,
      at any depth and whatever the inner keys are called (`api_keys: ["A1"]`,
      `credentials: { pass: "P1", key: "K1" }`, `apiKeys: [{ key: "sk-…" }]`); over-matching is
      bounded to strings, so token counts (`usage.output_tokens`, `max_tokens`) and flags
      (`signature_valid`) survive, and the exact names `code`, `key` and `auth` are ordinary payload
      fields (they stay credentials in a URL query, in `url` and in `input.query`). A string under
      a name that merely contains a stem (`next_page_token`) is still redacted. A `Date` passes
      through as itself rather than `{}` — in this walker, in `secrets.redact` and in the `serve`
      stream.
    - **More header names are redacted** — in `__config`, the JSONL file, the `serve` / `stitch run`
      frames and the `@stitchapi/query-core` / `@stitchapi/swr` query keys: any name ending in
      `-key` (`api-key`, `Ocp-Apim-Subscription-Key`, `X-RapidAPI-Key`, `x-goog-api-key`) and any
      naming a session (`x-session-id`), on top of the five-name denylist and the secret stems
      (`x-auth-token`). `Idempotency-Key`, `Sec-WebSocket-Key`, `Surrogate-Key` and `X-Cache-Key`
      are not credentials and stay readable. A `-key` header that varies a response (say
      `x-partition-key`) now keys it by a constant until #880 hashes the redacted value.
    - **`stitch run` redacts its stdout the way `stitch serve` does.** It wrote the raw event, so an
      `--headers.authorization` or `--body.password` flag was echoed back on the `start` line. The
      response (`result`) is still printed as sent.

- **The six host adapters no longer send a `RateLimitError`'s raw message to the client.**
  ([#867](https://github.com/rejifald/StitchAPI/issues/867)) `@stitchapi/express`, `fastify`,
  `hono`, `next`, `nest` and `elysia` recognised a stitch failure with
  `err.name === 'StitchError'`. `RateLimitError` extends `StitchError` but keeps its own `name`
  (CONTRACT.md P10), so it was never mapped. On Fastify the audit probe got a 429 carrying the raw
  upstream message from the framework's default handler, which is the disclosure the generic
  `{ error: 'Bad Gateway' }` default exists to prevent. The other five likewise handed it to the
  framework's own error handling. Every host's `stitchError.is` now accepts what core's
  `isStitchError` accepts, plus any `Error` named `StitchError` or `RateLimitError`. The name check
  is the fail-safe half: an error from a copy of `stitchapi` older than the brand, or a lookalike,
  still gets the host's generic default body, because over-recognising only redacts more. Status
  codes and body shapes are unchanged.

- **BREAKING CHANGE: `stitch serve` withholds a failure's raw detail by default — opt back in
  with `disclose`.** ([#867](https://github.com/rejifald/StitchAPI/issues/867)) The JSON error
  body was `{ error: failure.message, status }`, the raw upstream message the host adapters
  withhold. `error` is now the standard reason phrase for the response status (`'Bad Gateway'`,
  `'Too Many Requests'`). The same rule covers the SSE stream and the last-resort `500` body: an
  `error` frame's `message` and the frame for a stream that throws carry the reason phrase, a
  `start` frame has no `url` or `template` (they name the upstream host and its route), a
  `progress` or `info` frame has no `detail` (on a retry it is the raw transport error text), a
  `drift` finding has no `detail` (for a failed output validation it is the validator's issue
  message, which can echo the value the upstream sent) but keeps its `level`, `path`, `change` and
  `sample`, and a `start` or `error` frame's `name` is the name the caller addressed the stitch by
  (the stitch's own name defaults to its `path`, which is the route again). The frames and event
  types are unchanged, and so is everything else the stream carries, including `delta` and `result`
  payloads. The status mapping is unchanged (#707). `ServeOptions.disclose` (a boolean, default
  `false`) and `stitch serve --disclose` restore all of it for trusted callers.

    Migration — a caller that read the upstream message from `error`, or the URL or retry detail
    from an SSE stream: start the server with `serve(registry, { disclose: true })` or
    `stitch serve --disclose`. There is no alias for an earlier spelling.

## [1.0.0-rc.8] — 2026-09-17 (never published)

### Added

- **`ApiKeyOptions` is exported from `stitchapi/auth`.**
  ([P14](docs/CONTRACT.md#p14--multi-field-envelopes-are-named-exported-and-may-shorthand-their-dominant-field)
  / [P16](docs/CONTRACT.md#p16--cross-surface--cross-package-parity)) `BasicOptions`,
  `OAuth2Options` and `CookieSessionOptions` are all exported; `apiKey`'s alone was module-private,
  so its three fields inlined into the emitted `.d.ts` as an anonymous shape a consumer could
  neither import nor extend. Its JSDoc defended that with "none of the auth option types are
  exported" — a sentence that had stopped being true of its three siblings, which is exactly the
  parity argument running the other way. Additive: no existing spelling moves.

- **`manualClock().advance()` takes a duration token — `advance('30s')`, not only `advance(30_000)`.**
  ([P17](docs/CONTRACT.md#p17--one-canonical-duration-form)) Every consumer-authored duration in the
  library already accepted the grammar; the clock that drives them did not, so a test reading
  `retry: { backoff: { base: '10s' } }` had to hand-convert the same window to `10_000` one line
  later.

    The parameter is `number | string` and the token is parsed **before** the arithmetic, which is
    the half of P17 that carries the weight: `current + '30s'` string-concatenates to `'030s'`
    rather than throwing, so widening the type without moving the parse would have been worse than
    not widening at all. A token the grammar cannot read lands on the field's default (`0`) and
    advances nothing.

- **A `stitchapi/testing` SSE fixture's `retry` takes a duration token — `retry: '3s'`.**
  ([P17](docs/CONTRACT.md#p17--one-canonical-duration-form)) `SseFixtureEvent.retry` is now
  `number | string`, parsed at the one write site in `frameSse`, so `'3s'` reaches the wire as
  `retry: 3000`. It matters more here than in most widenings because the SSE grammar **ignores** a
  non-numeric `retry:` value rather than rejecting it (see `applyFieldLine` in `sse.ts`): an
  unparsed token would have been framed as the dead line `retry: 3s` and silently dropped by the
  consumer, which is the silent collapse P17's parse clause exists to stop. A value the grammar
  cannot read now emits **no** `retry:` line at all — the field's default — instead of a line the
  reader discards.

- **`@stitchapi/download` — a batch downloader over the stitch resilience chain.** `downloadAll`
  for a fire-and-collect batch, `DownloadManager` for a live queue: FIFO admission, a `concurrency`
  ceiling, per-item settling so one failure never sinks the batch, cancel (one / queued / all),
  aggregate progress with an ETA, an `idle` timeout that fails a stalled transfer instead of waiting
  on it, and request dedupe so the same URL in flight twice is fetched once. Zero runtime
  dependencies and its own size gate. Every item is an ordinary stitch, so `retry`, `throttle`,
  `timeout` and tracing apply unchanged.

    **Documented** at [Integrations → Batch downloads](https://stitchapi.dev/docs/integrations/download)
    ([#460](https://github.com/rejifald/StitchAPI/issues/460)) — the whole surface on one page:
    `downloadAll` and `DownloadManager`, the `ItemResult` arms, FIFO admission against
    `throttle.concurrency`, the cancel-one/cancel-all split, the progress + ETA fields, the two
    clocks (`idle` vs wall-clock `timeout`), the retryable/terminal classification, and the
    dedupe caveat that a follower cannot be cancelled independently of the shared fetch.

- **`QUERY` is a first-class method — a read that carries a request body.**
  ([draft-ietf-httpbis-safe-method-w-body](https://datatracker.ietf.org/doc/draft-ietf-httpbis-safe-method-w-body/))
  `method: 'QUERY'` already sent its body and already cached correctly under
  `cache: { methods: 'QUERY' }`, because the cache key folds the body in. What it did **not** have
  was the engine's agreement that it is a read: "safe method" was spelled `=== 'GET' || === 'HEAD'`
  inline, so everything else was a write by default.

    One `isSafeMethod` predicate now answers that question in the two places that ask it — RFC 9110
    §9.2.1's safe set (`GET`, `HEAD`, `OPTIONS`, `TRACE`) plus `QUERY`:

    - **No `Idempotency-Key` on a safe method.** A stitch with `idempotency` configured no longer
      stamps a dedupe token on a `QUERY` — there is no side effect to collapse, and the header would
      have varied the cache key on every send. `OPTIONS`/`TRACE` stop being stamped too; they were
      only ever getting a key because they were not `GET` or `HEAD`.
    - **The construction nudge follows.** Declaring `idempotency` on a `QUERY` now logs the same
      "the key is sent on writes only" hint a `GET` gets, so the drop is never silent. Silenced by
      `idempotency.warn = false` as before.

    **A 301/302 no longer downgrades a `QUERY` to a bodyless `GET`** (default `fetch` transport).
    That downgrade is a historical exception granted to `POST`, and the draft rules it out by name
    for `QUERY`; applying it dropped the body, which silently turned a filtered read into an
    unfiltered one. `303` still redirects to a `GET` — for a `QUERY` that is what it means. `POST`,
    `PUT`, `PATCH` and `DELETE` redirect exactly as before.

    **Three method tests, not one.** `encodeRequestBody` still drops a body on `GET`/`HEAD` **only**
    and is deliberately not routed through the safety predicate: that branch enforces a transport
    constraint (`fetch` throws on a `GET` with a body), and widening it to "safe" would have deleted
    the payload of every `QUERY` — the one thing that already worked. The cacheable-method default
    is likewise untouched at `['GET','HEAD']`; `QUERY` is now documented as a valid `cache.methods`
    entry, opt-in like a GraphQL `POST`.

- **`makeLlmSurface` is exported from `stitchapi/llm`**, with its `LlmDefaults` argument. ([#699](https://github.com/rejifald/StitchAPI/issues/699))
  The exported `llmSurface` is only the `{ id: 'llm' }` identity — nothing to wrap — and the real
  factory, which closes over the provider and defaults, had no `export`, so layering behaviour over
  the llm surface ([P21](docs/CONTRACT.md#p21--every-contract-has-an-extension-seam)) meant forking core.

- **`throttle.concurrency` goes fleet-wide too, by lease.** ([ADR 0025](docs/adr/0025-fleet-wide-concurrency-by-lease.md))
  [ADR 0024](docs/adr/0024-the-fleet-wide-pacing-cell.md) made the rate budget fleet-wide and left
  the concurrency cap per-process, so `concurrency: 10` across eight workers was really a fleet cap
  of eighty — "attach a store to share the policy" was true of one of the two limits. With a store
  that leases, `concurrency: 10` now means ten calls in flight across every worker on it. Nothing
  to configure; the throttle uses the verbs when the store has them.

    **Why a counter could not do it.** A rate is a schedule — a function of time, which is why one
    shared cursor settled it. A concurrency slot is _ownership_: held for an unknown interval, by a
    specific holder, freed by news rather than by a clock. A holder that crashes never decrements, so
    a shared counter decays monotonically toward zero — a limiter that gets stricter every time
    something breaks, silently. A lease returns the slot when its holder stops renewing, alive or not.

    `StitchStore` gains a paired pair of optional verbs, implemented by `memoryStore`,
    `@stitchapi/redis` (a sorted set) and `@stitchapi/deno-kv` (compare-and-set):

    ```ts
    lease ? (key, token, concurrency, ttl, now) : Promise<boolean>; // take, renew, or refuse
    release ? (key, token) : Promise<void>; // idempotent
    ```

    The caller mints the token, so `lease` doubles as renewal and is idempotent — a retry extends
    a slot rather than silently consuming a second one. **Existing custom stores need no changes**;
    without the pair, `concurrency` stays per-process exactly as before, which is the path an
    eventually-consistent backend (`@stitchapi/cloudflare-kv`) takes, and which stays pinned in the
    test suite against a store with the verbs deliberately withheld.

    **One new knob, `throttle.lease`** (default 30s, `number | string`): how long a slot is held
    before it lapses. Think crash timer, not call timer. Too long strands a dead worker's slots; too
    short and a call still running has already lost its slot, so the fleet briefly exceeds the cap.
    Streaming holds no slot at all ([ADR 0005](docs/adr/0005-surfaces-and-the-authoring-model.md)
    Decision 12), so a `lease` above `timeout.total` cannot be outlived.

    **Two behaviours differ from the in-process limiter, inherently.** A blocked caller **polls**
    with full jitter instead of being handed the slot — no worker can be woken by another worker's
    release — so strict FIFO fairness is gone and contention costs store round-trips. And a release
    is fire-and-forget: a lost one costs the fleet a slot for at most `lease`, the same guarantee
    that already covers a crash, so awaiting it would buy promptness rather than correctness.

- **A fleet sharing a store now paces on ONE schedule, wherever in a window its workers start.**
  ([ADR 0024](docs/adr/0024-the-fleet-wide-pacing-cell.md)) [ADR 0023](docs/adr/0023-a-rate-is-a-minimum-spacing.md)
  fixed the store-backed throttle's cold-start burst with a per-process pacing cursor and recorded
  what that could not buy: a slot already in the past paces nobody, so N workers that all start
  mid-window emit at **N× the declared rate** until the slots catch up with the clock. Two workers
  measured 2×, three measured 3×.

    The reason a counter could never close it is worth stating, because it looks like it should:
    a counter allocates _positions_, and turning a position into a _time_ needs an origin. Every
    origin a caller can compute is either per-process (so each worker paces only itself) or fixed to
    a window (so a worker joining mid-window inherits slots that already elapsed). Both were tried,
    in that order, and each fix exposed the other.

    A **cursor** needs no origin — it is already an instant, it carries continuously, and
    `max(now, cell)` resets it after idle. So `StitchStore` gains one optional verb:

    ```ts
    reserve?(key: string, spacing: number, now: number, ttl?: number): Promise<number>;
    // atomically: at = max(now, cell ?? 0);  cell = at + spacing;  return at
    ```

    Implemented by `memoryStore` (the default), `@stitchapi/redis` (one Lua `EVAL`) and
    `@stitchapi/deno-kv` (its existing compare-and-set loop). **Nothing to configure** — the throttle
    uses the cell when the store has it.

    **Optional on purpose, and the fallback is not deprecated.** `@stitchapi/cloudflare-kv` is
    eventually consistent and has no atomic read-compute-write to build a cell from, so it keeps the
    ADR 0023 path — whose residues stay pinned in the test suite against a store with the verb
    deliberately withheld. `StitchStore` is also a contract _you_ implement, where adding a required
    member is a hard break in any channel
    ([P19](docs/CONTRACT.md#p19--the-alias-obligation-is-scoped-to-the-ga-channel)), so optional is
    the only additive shape. **Existing custom stores need no changes.**

    If you do implement it, `conformance.store` now checks it — but only when present, so
    omitting it is not a contract failure. The rule that matters is the atomicity one: 20 concurrent
    reservations must come back as 20 distinct, evenly spaced instants, because a non-atomic cell
    hands several callers the same instant, which is the exact burst the verb exists to remove.

- **`throttle.rate`'s denominator is now a full duration token — `'1000/h'`, `'100/15m'`,
  `'2/500ms'`.** ([ADR 0023](docs/adr/0023-a-rate-is-a-minimum-spacing.md)
  Decision 3) The grammar is `<count>/<duration>`, where the denominator is parsed by the one
  shared `parseDuration` and a bare unit means one of that unit (`'2/s'` ≡ `'2/1s'`). Every
  existing rate keeps parsing to exactly what it did — the new grammar is a strict superset.

    The old `<count>/<ms|s|m>` was a hand-copied subset of `parseDuration`'s scale table, and the
    truncation left **holes in the value space**: an ordinary 1000/hour quota is a 3600ms spacing,
    and no legal token denoted it (`60000/count = 3600` needs a fractional count, and counts are
    integers). The nearest spellings were `'16/m'` — 960/h, abandoning 4% of the quota — and
    `'17/m'` — 1020/h, i.e. the 429s the throttle was added to prevent. `'100/15m'` was in a hole
    too. You can now transcribe the limit your vendor publishes instead of converting it to a
    number the grammar can hold.

    **Equal ratios are one limiter, and that is the design:** `'2/500ms'`, `'4/s'` and `'240/m'`
    all declare a 250ms gap and behave identically, in-process and store-backed alike. `rate` is a
    pacer, not a token bucket — there is no capacity for a longer window to grant — so the window
    length is a way of spelling the ratio, not a burst allowance. Pinned across three window
    lengths in `store.spec.ts` rather than left as a doc sentence.

    Two values are rejected that the widening would otherwise have admitted, both for the reason
    `'0/s'` was rejected below — each would have meant _no limit at all_: a **non-positive window**
    (`'2/0s'`, `'2/-500'` — `parseDuration` returns those as a real `0` / `-500`, not `undefined`,
    so `spacing` would land at ≤ 0, which both limiters read as "no pacing configured"), and a
    **spacing past the ~24.8-day timer ceiling** (`'1/30d'` — `setTimeout` clamps any delay past
    2³¹−1 to 1ms). The ceiling rejects rather than clamps: clamping would silently pace _faster_
    than asked.

    `ThrottleOptions.rate` also gained TSDoc, so it stops rendering with a blank description on the
    reference page.

- **`parseRate` is exported from `stitchapi`, completing the house token grammars.**
  [P17](docs/CONTRACT.md#p17--one-canonical-duration-form) and
  [P25](docs/CONTRACT.md#p25--one-canonical-size-form) both make "one shared parser" part of the
  rule, and P25 spells out why it is public: so a peer package parses the grammar instead of
  mirroring it and drifting from it. `parseDuration` and `parseBytes` were already exported on that
  argument; `parseRate` — `'2/s'`, `'10/m'` → `{ count, per }` — was the third grammar and was
  module-private, so a peer building a distributed limiter had to re-derive it. All three are now
  pinned by the public-surface test, which held none of them before.

    Its JSDoc now also states the two things about a rate that were previously unwritten. It is a
    **string and only a string** — no `number | string` widening — because a rate is two quantities
    rather than a magnitude over a house unit, so a bare `2` would have to invent a default window to
    denote anything, and that invisible default is what P15/P20 exist to reject. And it **throws** on
    a bad token where the other two fall back to the field's default: for a cap the fallback is the
    safe failure, but `undefined` for a rate means _no limit at all_, so falling back would let a typo
    silently remove the limit rather than narrow it. Same goal as P25's "a typo can never widen a cap
    to unbounded", opposite mechanism, because the two value-spaces fail in opposite directions.

    No behaviour change — the parser, its grammar, and its throw are exactly as they were.

### Changed

- **BREAKING CHANGE: the `postMessage` builders are one `channel` namespace, and a channel's
  origin policy is one `origins` envelope.**
  ([CONTRACT.md P24](docs/CONTRACT.md#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope)
  / [P12](docs/CONTRACT.md#p12--envelope--scalar-shorthand)
  / [P16](docs/CONTRACT.md#p16--cross-surface--cross-package-parity))
  `windowChannel`'s `targetOrigin` and `allowedOrigins` were one dimension — the channel's origin
  policy — spelled as two fields, and the proof was in their own docs: one was documented as the
  other's default. They fold into `origins`, with the bare origin as the P12 shorthand.
  `channel()`'s `allowedOrigins` becomes `from` — the inbound half's own name, byte-identical to
  `OriginOptions.from` (P1/P16).

    ```ts
    -import { windowChannel } from 'stitchapi/postmessage';
    +import { channel } from 'stitchapi/postmessage';

    -const ch = windowChannel({
    +const ch = channel.window({
        target: iframe.contentWindow!,
    -   targetOrigin: 'https://app.example.com',
    +   origins: 'https://app.example.com', // ≡ { to: X, from: [X] }
    });

    // asymmetric: post to one frame, accept from several
    -const wide = windowChannel({
    +const wide = channel.window({
        target: iframe.contentWindow!,
    -   targetOrigin: 'https://app.example.com',
    -   allowedOrigins: ['https://app.example.com', 'https://widget.example.com'],
    +   origins: {
    +       to: 'https://app.example.com',
    +       from: ['https://app.example.com', 'https://widget.example.com'],
    +   },
    });

    -channel(transport, { allowedOrigins: ['https://app.example.com'] });
    +channel.over(transport, { from: ['https://app.example.com'] });

    -portChannel(port);
    +channel.port(port);
    ```

    | Was                                                        | Now                                         |
    | ---------------------------------------------------------- | ------------------------------------------- |
    | `windowChannel(opts)`                                      | `channel.window(opts)`                      |
    | `portChannel(port)`                                        | `channel.port(port)`                        |
    | `channel(transport, opts)`                                 | `channel.over(transport, opts)`             |
    | `WindowChannelOptions.targetOrigin: Origin`                | `origins.to` (or the bare `origins: X`)     |
    | `WindowChannelOptions.allowedOrigins?: string \| string[]` | `origins.from?: Origin \| Origin[]`         |
    | `ChannelOptions.allowedOrigins: string \| string[]`        | `ChannelOptions.from: Origin \| Origin[]`   |
    | —                                                          | `OriginOptions` (`{ to, from? }`), exported |

    **One namespace, three peers.** `channel`/`windowChannel`/`portChannel` repeated the subject
    noun and varied only the role word — the cluster shape `otlp.sink`/`exporter`/`json` replaced
    (`otlpSink`/`otlpHttpExporter`/`toOtlpJson`), and `secrets.register`/`has`/`redact` before it.
    The barrel states the rule above its token grammars: one name per dimension, the role named at
    the call site, rather than a barrel of verb-prefixed functions. `over` is this surface's own
    word — ADR 0009 already said "over any `MessageTransport`".

    **Not callable.** `channel(...)` is a compile error, deliberately. [P12](docs/CONTRACT.md#p12--envelope--scalar-shorthand)
    reserves a bare call for the DOMINANT case, and here the generic builder is the RARE one — its
    only in-repo callers are tests, while the README and every doc reach for the window builder.
    Making the rare member bare and the common one a property would invert that hierarchy, so all
    three are peers on a plain object, the shape `otlp` and `secrets` already have.

    **Bundle cost, stated rather than glossed.** A namespace pins all three members for anyone who
    uses any one of them: esbuild will not split an object literal to drop a dead half, the same
    effect `packages/core/scripts/bundle-size.mjs` already records for the `duration` facade.
    Method, so the figures reproduce rather than have to be trusted: bundled from
    `packages/core/src` with the settings `bundle-size.mjs` itself uses (esbuild `bundle`,
    `minify`, `treeShaking`, `format: 'esm'`, `platform: 'neutral'`), gzip level 9, from an entry
    importing exactly what that consumer imports. Old surface → new:

    | consumer uses      |     was |     now |  delta |
    | ------------------ | ------: | ------: | -----: |
    | the port builder   | 23551 B | 24281 B | +730 B |
    | the transport one  | 23939 B | 24281 B | +342 B |
    | the window builder | 24122 B | 24281 B | +159 B |
    | all three          | 24261 B | 24286 B |  +25 B |

    The "now" column is one number for any SINGLE builder, which IS the finding: the namespace has
    a flat floor, so what a consumer pays no longer depends on which builder it reached for. The
    all-three row reads 24286 rather than 24281 for a reason that is not library cost — its entry
    names three symbols instead of one, and the entry is in the bundle too.

    The port-only consumer pays most, and the specific consequence is worth naming: it now carries
    the origin-validation apparatus (`assertOrigin`, `new URL()`, the global `'message'` listener)
    that `portChannel` deliberately has none of, per the #795 change recorded below. The
    `postmessage` subpath is **not** budgeted by `bundle-size.mjs` (its three scenarios are the
    whole root entry, `import { stitch }`, and `stitchapi/auth`), so no gate moves — verified, not
    assumed. The trade was made knowingly: NAMES freeze at the stable tag, BYTES stay recoverable
    afterwards — split the subpath, or add a `stitchapi/postmessage/port` entry — so the reversible
    cost is the one to pay.

    **`channel()` takes `from`, not `origins`** — the one place this entry's own cross-surface-parity
    argument cuts against the envelope. `origins` on both builders would be a single token over two
    **incomparable** value-spaces: neither union is a superset of the other, so
    `origins: ['https://a', 'https://b']` is valid on `channel` and a compile error on
    `channel.window`, and the scalar shorthand `origins: X` would mean `{ to: X, from: [X] }` on one
    surface and `[X]` on the other. That is the P1/P16 collision an envelope exists to avoid, not to
    create, and P24 carve-out (b)'s **endpoint-slot** record is the governing precedent: it declined
    a dominant-field shorthand for `url` precisely because that "would mean two different things on
    the two surfaces". Under `from` the inbound half has ONE meaning and ONE value-space across the
    whole surface (`ChannelOptions.from` and `OriginOptions.from` are identical in name and type),
    and `origins` appears only where a second dimension actually exists. The differing **nesting
    level** is fine and carries the same precedent — that slot's members "do not share a level"
    either, with `baseUrl` as seam vocabulary beside per-endpoint `url`/`path`.

    Honest about severity: unlike the endpoint slot, this collision has **no silent failure mode**.
    Every divergence between the two builders is a compile error, so nothing was ever mis-gated by
    it. It is taken as surface hygiene because the API freezes at the stable tag, not because it
    was a defect.

    **The lint allow-list entry is deleted, not reworded.** It defended the flat pair on P22:
    `targetOrigin` is `window.postMessage()`'s own parameter name. It is — and that is not what the
    mirror carve-out protects. The value is passed **positionally**
    (`resolveTarget().postMessage(message, opts.targetOrigin, transfer ?? [])`), so no DOM code ever
    reads a property of that name off our object and renaming it adds **no** translation: there was
    no identity mapping to preserve. `XhrLike.responseType` is exempt because it is literally
    `xhr.responseType = …` on a foreign object; an IDL _parameter_ name is documentation, not a
    seam. Fifth instance of this reversal, after `AdapterRequest.responseType` and
    `AdapterRequest.arrayFormat` (both 2026-09-04), `DocSearchHit` (2026-09-09) and
    `OAuth2Options.client` (2026-09-14). The entry also grouped by the shared **prefix**, which is
    what the lint mechanically detects, where P24 treats a shared prefix as a _signal_ of an
    envelope rather than its boundary — so `target`, the transport handle, stays flat beside
    `origins`.

    **Both halves narrow from `string` to `Origin`,** which closes a live trap:
    `allowedOrigins: '*'` type-checked and then silently dropped **every** inbound message, because
    the gate is a literal `includes`, not a wildcard match — a channel that looked configured and
    received nothing. The `Origin` template literal cannot express the rest of that trap, so the
    construction-time guard that threw on `targetOrigin === '*'` now runs over **both** halves and
    rejects any authored origin that is not `new URL(x).origin`: `'https://*.example.com'`,
    `'https://app.example.com/'`, `'https://App.Example.com'` and `'https://app.example.com:443'`
    all satisfied the type and all matched nothing. The error names the corrected spelling, echoes
    the value the caller actually wrote, and names the slot they actually wrote it in — the P12
    shorthand reports `origins`, not the `origins.to` it normalises to internally, and `channel()`
    reports `from`, the only origin key that exists on `ChannelOptions`. A **missing** policy — the
    shape a stale `targetOrigin` / `allowedOrigins` call site produces once this alias-free break
    lands, reachable from JS, an `as any`, a stale `.d.ts`, or options parsed from JSON — is its own
    directed error naming the rename on each builder, rather than an undefined dereference two lines
    later. Failing loud at construction is only worth anything if the noise says what to fix.

    Narrowing to `Origin` also means a **dynamic** origin — `location.origin`, a value read from
    config, a plain `const ALLOWED = ['https://a', 'https://b']` that widens to `string[]` — must
    assert itself (`const ALLOWED: Origin[] = [...]`, or a `satisfies`) at the boundary. That is
    the intended cost, not a free win. It also rejects `'null'`, the origin a **sandboxed** iframe
    posts with: deliberate, since every sandboxed frame everywhere shares it — hand such a frame a
    `MessagePort` and use `channel.port`, which is gated by who you hand the port to. Hard break, no
    alias ([P19](docs/CONTRACT.md#p19--the-alias-obligation-is-scoped-to-the-ga-channel), `rc`
    channel).

- **BREAKING CHANGE: the four secret resolvers are now two namespaces — `optionalEnv`,
  `secretsFile` and `secretFrom` are replaced by `env.optional`, `credential.file` and
  `credential.from`.**
  ([ADR 0021](docs/adr/0021-auth-strategies-move-to-a-subpath.md)
  / [P1](docs/CONTRACT.md#p1--one-word-one-concept-one-value-space))
  Four verb-prefixed names on the `stitchapi/auth` subpath for what is really **two** decisions,
  which is the shape the token grammars, `secrets` and `otlp` already moved away from. Same
  reasoning, same fix: one name per dimension, the distinction named at the call site.

    | Was                        | Now                             |
    | -------------------------- | ------------------------------- |
    | `env(name)`                | `env(name)` — unchanged         |
    | `optionalEnv(name)`        | `env.optional(name)`            |
    | `secretsFile(name)`        | `credential.file(name)`         |
    | `secretFrom(source, name)` | `credential.from(source, name)` |

    **Two namespaces, not one, because there are two dimensions.** `env` and `optionalEnv` name
    the SAME source and vary only by **requiredness** — so requiredness becomes a modifier on one
    callable name, and `env` stays callable (`env('NAME')` throws, `env.optional('NAME')` resolves
    to absent) rather than growing a redundant `env.required`. `secretsFile` and `secretFrom` vary
    by **source**, so the source is named at the call site on a namespace grouping the sources that
    are not the process environment. Folding all four under one name would have put two unrelated
    distinctions behind one word.

    **The noun is `credential`, and `secrets` was rejected.** `secrets` is already the ROOT
    barrel's trace-redaction namespace (`secrets.register` / `has` / `redact`, `src/util.ts`).
    Reusing it on `stitchapi/auth` would put two different objects behind one name on two entry
    points — a P1 violation that no amount of subpath separation makes readable. `credential` is
    the noun the existing `Secret` type already describes, and it scans zero collisions repo-wide.

    **Behaviour is byte-for-byte what it was** — same resolution order, same `~/.stitch/secrets.json`
    → env-var fallback ladder, same empty-value rejection on both required resolvers, same
    `OptionalSecret` brand and `label`, same announced `info` event from `bearer`. Only the
    spelling moved, and the `Fix:` hint in the two thrown messages now names the new spellings
    (`missing env var X` / `missing secret X` are unchanged). `OptionalSecret`, `Secret` and
    `SecretSource` are unchanged and still exported as types; `EnvResolver` is newly exported as
    the type of the callable `env`.

    No aliases and no `@deprecated` shims: pre-GA, and keeping the old spellings would leave two
    ways to write one call on the subpath, which is the thing being removed (a `@deprecated` tag in
    published src is itself a contract violation — `check:contract` R7). All three removed names
    are pinned **absent** from `stitchapi/auth` so an alias cannot drift back, and both namespaces
    are pinned as wholes — `env` as a callable-plus-`optional` pair, `credential` as both members —
    because in each case the half with no caller inside core is the half that would vanish
    unnoticed.

    **`@stitchapi/nest` moves with it**: `fromNestConfig` delegates to `credential.from` instead of
    `secretFrom`. Its own public signature and behaviour are unchanged.

    The implementations stay plain module functions in `auth.ts` and the namespaces are thin
    facades over them, matching `secrets` and `fingerprinters`. `stitchapi/auth — whole surface`
    measures 5.21 → 5.28 KB gzip (13.51 → 13.58 minified, +72 B) for the two facade objects;
    headroom drops 0.14 → 0.07 KB and the budget is **not** raised. `stitchapi — whole entry`
    (24.60) and `import { stitch }` (21.80) are unchanged to the byte — the auth surface is not on
    either path (ADR 0021).

    **One tree-shaking cost, stated plainly.** `credential` is a bare object literal, so a bundler
    drops it whole and an import that does not use it pays nothing. `env` cannot be: making one
    name both callable and property-bearing requires mutating a function at module scope, and no
    bundler elides that — `Object.assign` is an opaque call, and a plain `env.optional = …`
    assignment is a side effect esbuild will not prove away either (measured: 848 B vs 871 B, so
    the alternative buys 23 B and costs a cast). A `/* @__PURE__ */` annotation does not rescue it
    because tsup minifies this module on the way to `lib/` and strips the annotation from the
    published artifact. Because the call is top-level, the cost lands on **every** importer of
    `stitchapi/auth`, not only one that touches `env`: an import of `bearer` alone grows 434 → 871 B
    raw, **267 → 472 B gzip (+205 B)**. Under the old four-function surface those two impls tree-shook
    for free. This is the price of `env` staying callable — the dominant case — rather than becoming
    an `env.required`/`env.optional` pair, and it is paid only on a subpath a consumer opted into by
    importing a strategy. None of the three budgeted scenarios move.

- **BREAKING CHANGE: `oauth2`'s `clientId`/`clientSecret`/`clientAuth` fold into one `client`
  envelope.**
  ([CONTRACT.md P24](docs/CONTRACT.md#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope)
  / [P18](docs/CONTRACT.md#p18--adapter-mirrors-keep-upstream-spelling-house-contracts-use-house-vocabulary))
  Three flat members shared the leading word `client`, which is the literal shape P24 folds. They
  stayed flat only because the lint allow-list carried a carve-out calling them an RFC 6749 mirror.

    ```ts
    auth: oauth2({
        tokenUrl: 'https://api.example.com/oauth/token',
    -   clientId: env('CLIENT_ID'),
    -   clientSecret: env('CLIENT_SECRET'),
    -   clientAuth: 'basic',
    +   client: {
    +       id: env('CLIENT_ID'),
    +       secret: env('CLIENT_SECRET'),
    +       via: 'basic',
    +   },
        scope: 'orders.read',
    }),
    ```

    | Was                             | Now             |
    | ------------------------------- | --------------- |
    | `clientId: Secret`              | `client.id`     |
    | `clientSecret: Secret`          | `client.secret` |
    | `clientAuth: 'post' \| 'basic'` | `client.via`    |

    **The carve-out was wrong twice over.** `clientAuth` is not an RFC 6749 parameter at all —
    §2.3.1 describes the client authentication _methods_ (`client_secret_post` /
    `client_secret_basic`) and defines no such request field; the nearest standardized one is RFC
    7591's `token_endpoint_auth_method`. So the rationale covered two of the three members it
    claimed. And `OAuth2Options` is not a mirror in the sense this repo uses: its sibling
    `OAuth2ClientCredentialsFlow` states the test in its own JSDoc — spelled "exactly as the spec
    spells it … so `stitch export --openapi` emits it as an identity mapping" — while
    `OAuth2Options` translates the very members it exempted: `clientId`/`clientSecret` are
    re-cased to `client_id`/`client_secret` where the token-request form body is built, and under
    `client.via: 'basic'` they leave the body altogether for an `Authorization` header. (`scope`
    and `audience` do reach the body under their own names, but they were never part of the
    exempted group, and most of the interface never becomes a body key at all.) A contract that
    already re-cases the RFC's own names is the translated house contract of P18's second half.
    The allow-list entry is **deleted**, not reworded; R8 now
    passes because the group is gone.

    **The envelope is `OAuth2ClientOptions`, exported** (P14), and the slot is a plain required
    `client: OAuth2ClientOptions` — **not** `AtLeastOne<…>`. That wrapper exists to make `{}` a
    compile error on an all-optional bag; here `id` and `secret` are required, so `client: {}`
    already is one (the `CacheOptions.ttl` reading of P15), and `AtLeastOne` would have been
    actively harmful — each of its arms re-optionalises the members it did not pick, so
    `client: { id }` would have started type-checking. No scalar shorthand either: `id` and
    `secret` are co-equal, so no field dominates (P12/P14). `tokenUrl` **stays flat** — the
    endpoint is a different subject from the identity calling it.

    **The third member is `via`, not `auth`.**
    ([P2](docs/CONTRACT.md#p2--dont-reuse-one-word-for-genuinely-different-concepts--rename-one))
    The obvious short spelling inside the envelope would have collided with `StitchConfig.auth`,
    which holds an `AuthStrategy` — a behaviour object with a required `apply` closure — against a
    closed `'post' | 'basic'` string union here. One token, two concepts, two value-spaces, and the
    two nest inside a single call expression: `auth: oauth2({ client: { auth: 'basic' } })`. P2
    forbids that even when each side is individually defensible, and locality is not a defence —
    it is the argument P2 exists to foreclose. `via` reads at the call site ("the client
    authenticates _via_ basic"), collides with nothing, and leaves the `'post' | 'basic'`
    vocabulary and the RFC mapping untouched.

    Nothing about the wire changes: `client_id`/`client_secret` still go in the form body under
    the default `client.via: 'post'` and into the Basic header under `'basic'`, still applied
    last so `params` can never shadow them. Redaction is unaffected — `secret` is matched as a
    stem. Hard break, no alias
    ([P19](docs/CONTRACT.md#p19--the-alias-obligation-is-scoped-to-the-ga-channel), `rc` channel);
    type-level tests pin all three old spellings, `client: {}`, each half-filled `client`, and
    `client.auth`, as compile errors.

- **BREAKING CHANGE: `AdapterResponse` is now `AdapterResult`, repo-wide.**
  ([CONTRACT.md P3](docs/CONTRACT.md#p3--one-suffix-system)) The suffix system reserves `*Response`
  for the platform object or a faithful mirror of it, and `*Result` for a shape the house coined.
  This one is house-coined in every member: `headers` is lower-cased and flattened to a plain
  record, `body` is already read (parsed JSON when possible, else text, or a live
  `ReadableStream<Uint8Array>`), and `url` is present only where the transport exposes one. Nothing
  on it is the platform type, so it was wearing the one suffix that promises it is.

    ```ts
    // a custom adapter, before → after
    -import type { Adapter, AdapterResponse } from 'stitchapi';
    +import type { Adapter, AdapterResult } from 'stitchapi';
    -const mine: Adapter = async (req): Promise<AdapterResponse> => { … };
    +const mine: Adapter = async (req): Promise<AdapterResult> => { … };
    ```

    A mechanical rename — every `AdapterResponse` becomes `AdapterResult`, with no shape change and
    no behaviour change. It reaches further than most because the type is threaded through
    `Adapter`, `Surface.interpret`/`classify`, `AuthStrategy.shouldRefresh`,
    `CookieSessionRefreshOptions.when`, `HookContext.res`, `RateLimitError.response` and
    `@stitchapi/shell`'s executor — but every one of those positions is inferred at an ordinary call
    site, so only code that **names** the type has to change. Hard break, no alias
    ([P19](docs/CONTRACT.md#p19--the-alias-obligation-is-scoped-to-the-ga-channel), `rc` channel);
    a type-level test pins the old name as gone, so no alias can quietly restore it.

- **BREAKING CHANGE: `stitchapi/testing`'s `FixtureResponse` is now `FixtureResult`.**
  ([CONTRACT.md P3](docs/CONTRACT.md#p3--one-suffix-system)) Same rule as `AdapterResult` above, and
  the tell is the same: the shape `conformance.fixture` produces carries a house-only `delay` the
  host is asked to honour, so it is a produced shape rather than a mirror of anything on the wire.
  Its JSDoc now states that rather than leaving the suffix to be read as a coincidence.

    ```ts
    -import type { FixtureRequest, FixtureResponse } from 'stitchapi/testing';
    +import type { FixtureRequest, FixtureResult } from 'stitchapi/testing';
    ```

    `delay` deliberately stays a raw-ms `number`. A duration the library **produces** is P17's
    complement, not its widening clause — the host reads this value, it does not author it.

- **BREAKING CHANGE (`@stitchapi/download`): `ItemResult` carries `data` and `error`, not `value`
  and `reason`.** ([CONTRACT.md P5](docs/CONTRACT.md#p5--one-success-field-one-failure-field)) The
  envelope borrowed `Promise.allSettled`'s **shape** — a `status` discriminator, plus a `cancelled`
  arm of our own — and borrowed its field names along with it, which made this the one StitchAPI
  runtime envelope where the success payload is not `data` and the failure payload is not `error`.
  P5 carves out exactly one exception, the Standard-Schema `ValidationResult`; the `allSettled`
  spelling is not on that list.

    ```ts
    for (const r of await downloadAll(items)) {
    -    if (r.status === 'fulfilled') save(r.value.blob, r.value.filename);
    -    else if (r.status === 'rejected') report(r.reason, r.retryable, r.code);
    +    if (r.status === 'fulfilled') save(r.data.blob, r.data.filename);
    +    else if (r.status === 'rejected') report(r.error, r.retryable, r.code);
    }
    ```

    `status`, `id`, `retryable`, `code` and the three arms are unchanged, and so is the `cancelled`
    arm's deliberate absence of a payload. `classifyFailure`'s first parameter is renamed
    `reason` → `error` to match; its positional signature is unchanged, so only a JSDoc reader
    notices.

- **BREAKING CHANGE (`@stitchapi/download`): `DownloadCancelledError` and `DownloadIdleTimeoutError`
  extend `StitchError`, and a stalled item settles with the idle-timeout instance itself.**
  ([CONTRACT.md P10](docs/CONTRACT.md#p10--error-class-taxonomy-parity)) Both were bare `Error`
  subclasses beside a `StitchError`-typed `ItemResult.error`, which is the parity `RateLimitError`
  closed in this same cycle. They now inherit `status?` / `attempts` / `body?` / `url?` and keep
  `name` as their own discriminator; `attempts` is the base default `0`, because the batch raises
  both outside the engine's attempt loop and has no attempt count to report.

    **The bug the second half fixes.** A stall used to settle with a _flattened_ base `StitchError`
    carrying the real instance on `.cause` — so `instanceof DownloadIdleTimeoutError` failed on the
    value the consumer was actually handed, and `idle` (the window that elapsed with no forward
    progress, the one number the error exists to report) was reachable only by walking `.cause`.
    That is precisely P10's "no field is reachable only through `.cause`". `#stalled` is now a
    `Map<DownloadId, DownloadIdleTimeoutError>` holding the instance the watchdog raised, used as
    both the abort reason and the settle error, so the item carries it in person:

    ```ts
    // before — the class and its window were one level down
    -if (r.status === 'rejected' && r.reason.cause instanceof DownloadIdleTimeoutError)
    -    warn(r.id, `stalled for ${(r.reason.cause as DownloadIdleTimeoutError).idle}ms`);
    // after — readable on the error you are handed
    +if (r.status === 'rejected' && r.error instanceof DownloadIdleTimeoutError)
    +    warn(r.id, `stalled for ${r.error.idle}ms`);
    ```

    Migration — **check the order of your `instanceof` arms**, the same hazard the `RateLimitError`
    entry below carries: a leading `instanceof StitchError` arm now swallows both download classes,
    so test the subclass first. `toStitchError`'s existing `instanceof StitchError` pass-through
    became load-bearing in the process (it is what stops the downgrade for anything that arrives
    raw, e.g. the throttle-acquire abort path), and its JSDoc now says so instead of describing the
    arm as an optimisation.

    `DownloadCancelledError` was checked for inertness in the same pass and **is** observable, so
    no de-export is owed: the `cancelled` arm deliberately carries no `error`, but the instance is
    the abort reason on the item's signal, so a `hooks.onError` supplied per item or under
    `defaults` receives it as `ctx.error` — verified end to end through `downloadAll` +
    `batch.cancel(id)`, and now documented on the class and in the README.

- **BREAKING CHANGE: `DriftOptions.severity` is now `DriftOptions.level`, and the `DriftSeverity`
  alias is removed.** ([CONTRACT.md P1](docs/CONTRACT.md#p1--one-word-one-concept-one-value-space))
  One knob was spelled two ways across one hop: you authored `severity` and read back
  `DriftFinding.level`, for the same value from the same value-space. `level` wins because it is
  the word on the side you cannot rename — the finding — and because the option's whole job is to
  set it.

    ```ts
    // before
    drift: { severity: 'warn' },
    drift: { severity: { coerced: 'info', defaulted: 'info' } },
    // after
    drift: { level: 'warn' },
    drift: { level: { coerced: 'info', defaulted: 'info' } },
    ```

    `DriftSeverity` is **deleted rather than renamed**: it re-declared `'warn' | 'info' | 'verbose'`
    by hand beside `DriftLevel`, so the two could drift apart the next time a level was added. The
    narrow type is now derived — `Exclude<DriftLevel, 'error'>` — and that is what `DriftOptions.level`
    accepts, so `error` stays what it always was: a hard validation failure, never something soft
    drift can be re-levelled into. Import `DriftLevel` and exclude, if you were naming the old alias:

    ```ts
    -import type { DriftSeverity } from 'stitchapi';
    +import type { DriftLevel } from 'stitchapi';
    +type DriftSeverity = Exclude<DriftLevel, 'error'>;
    ```

    Behaviour is unchanged: the three shapes (a single level, a bare list as an allowlist, a
    per-kind map as a re-leveller), the per-kind defaults (`undeclared` → `info`, `coerced` → `warn`,
    `defaulted` → `verbose`) and the interaction with `ignore` are all exactly as they were. Inside
    `drift.ts`, `resolveSeverity` is `resolveLevel` and the local narrow alias is `SoftDriftLevel`,
    so no helper speaks the old word either. `tsc` catches the migration — `NoUnknownNestedKeys`
    rejects a leftover `severity` at the `drift:` slot by name.

- **BREAKING CHANGE: `StitchStore.lease`'s third parameter is `concurrency`, not `limit`.**
  ([CONTRACT.md P1](docs/CONTRACT.md#p1--one-word-one-concept-one-value-space)) The verb is the
  fleet-wide half of `throttle.concurrency` (ADR 0025) and backs exactly that slot, but spelled its
  cap `limit` — so one cap read as two names across one hop, and `createStoreThrottle` held the
  seam together with `const limit = opts?.concurrency;`. That line is now the identity read
  `const concurrency = opts?.concurrency;`.

    ```ts
    // a custom store, before → after
    -lease(key, token, limit, ttl, now) { … held.size < limit … }
    +lease(key, token, concurrency, ttl, now) { … held.size < concurrency … }
    ```

    **A positional rename, so JavaScript callers are unaffected** and TypeScript only complains
    where the name is written down — an implementation's parameter list, or a caller using a named
    destructure. `memoryStore.lease`, the `vaultView` forwarder, `@stitchapi/redis`'s three bundled
    adapters and `redisStore`'s forwarding arrow, and `@stitchapi/deno-kv`'s `denoKvStore` all
    follow the same rename. Semantics, arity and argument order are untouched, and a store without
    the `lease`/`release` pair still falls back to the per-process limiter exactly as before.

- **BREAKING CHANGE (`@stitchapi/redis`): `RedisDriver.releaseLease` is now `RedisDriver.release`.**
  ([CONTRACT.md P18](docs/CONTRACT.md#p18--adapter-mirrors-keep-upstream-spelling-house-contracts-use-house-vocabulary))
  `RedisDriver` is a house contract — the seam you implement to put a custom client behind
  `redisStore` — so it speaks house vocabulary, and the house word for giving a lease slot back is
  `StitchStore.release`. The divergence had a defence in its JSDoc: that `close` already owned the
  connection-lifecycle sense of "release". But `StitchStore` carries `release` and `close` side by
  side without anyone confusing them, so the qualifier bought nothing and cost the driver seam its
  parity with the very interface it exists to implement. That JSDoc paragraph is replaced by the
  reasoning for the rename.

    ```ts
    // a custom driver, before → after
    -    async releaseLease(key, token) { … },
    +    async release(key, token) { … },
    ```

    The pair is still all-or-nothing — implement `lease` **and** `release`, or neither — and a
    driver with neither still leaves `concurrency` per-process. The three bundled adapters
    (`fromIoredis`, `fromNodeRedis`, `fromUpstash`) are unchanged in behaviour; only the member name
    and `redisStore`'s forwarding line moved.

- **BREAKING CHANGE (types only): `StitchConfig.extends` no longer accepts `{}`.**
  ([CONTRACT.md P20](docs/CONTRACT.md#p20--no-empty-object-config-enable-with-defaults-is-a-scalar))
  Both forms narrow from `Partial<StitchConfig>` to `AtLeastOne<StitchConfig>` — the single
  fragment and the list element alike — and `stitch.ts`'s `Fragment` alias mirrors the slot exactly
  so the spelling a consumer writes and the spelling core names cannot drift.

    ```ts
    // before: compiled, contributed nothing to the merge
    -stitch({ url, extends: {} });
    -stitch({ url, extends: [shared, {}] });
    // after: say what the layer contributes, or drop it
    +stitch({ url, extends: shared });
    ```

    An empty layer merges nothing, so it is indistinguishable from "I meant to configure this and
    forgot" — the case P20 exists to reject. Composition itself is untouched: a string, a `Stitch`,
    a one-element shorthand and deep-merge precedence all behave exactly as before. Internally
    assembled layers keep their own wider type (`seam()`'s shared fragment is legitimately empty
    when `seam()` takes no options), so the narrowing lands on the authored slot only, rather than
    being laundered through a cast at every internal call site.

- **BREAKING CHANGE (types only): `sse.bind({})`, `stream.bind({})`, `graphql.bind({})` and
  `llm.bind({})` are compile errors.**
  ([CONTRACT.md P20](docs/CONTRACT.md#p20--no-empty-object-config-enable-with-defaults-is-a-scalar))
  The config arm of each `bind` widens from `SeamConfig` to `AtLeastOne<SeamConfig>`. The opaque
  spelling was not merely uninformative here — `{}` failed the `isSeam()` guard, fell through to
  `seam({})`, and silently built a **second whole runtime**: its own store, its own vault, its own
  trace sink, its own lifecycle to close. The most opaque spelling available produced the most
  expensive outcome.

    ```ts
    // before — looked like "bind with defaults", built a second seam
    -const api = sse.bind({});
    // after — the all-defaults spelling says what it does
    +const api = sse.bind(seam());
    ```

    `bind(existingSeam)` and `bind({ baseUrl: … })` are unchanged, and so is the runtime
    discrimination (`isSeam(arg) ? arg : seam(arg)`). `download.bind` is **not** included: it was
    outside this pass and still takes a bare `SeamConfig`.

- **BREAKING CHANGE (types only): a `SecurityScheme`'s oauth2 arm must declare its flow.**
  ([CONTRACT.md P20](docs/CONTRACT.md#p20--no-empty-object-config-enable-with-defaults-is-a-scalar))
  `flows.clientCredentials` goes from optional to required, so `flows: {}` — a scheme that declares
  `type: 'oauth2'` and then describes no flow at all — is a type error.

    ```ts
    -scheme: { type: 'oauth2', flows: {} },
    +scheme: { type: 'oauth2', flows: { clientCredentials: { tokenUrl, scopes } } },
    ```

    `flows` itself stays inline rather than becoming a named interface: a single member is not a
    multi-field sub-object. `OAuth2ClientCredentialsFlow` keeps OpenAPI 3.1's own spelling
    (`tokenUrl` / `scopes` / `refreshUrl`,
    [P22](docs/CONTRACT.md#p22--a-standards-interop-contract-uses-the-standards-field-names)), so
    `stitch export --openapi` still emits it as an identity mapping.

- **BREAKING CHANGE (types only): the three postMessage verb option types no longer inherit
  `adapter`.**
  ([CONTRACT.md P24](docs/CONTRACT.md#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope)
  carve-out (b), closing clause) `RequestOptions`, `EmitOptions` and `EventsOptions` were each
  `Partial<Omit<StitchConfig, 'kind' | 'url'>> & { … }`. Every postMessage surface carries an
  `execute` hook and the engine resolves `cfg.kind.execute ?? rt.adapter`, so a caller's adapter is
  **never** consulted here — not even as a fallback. `channel.request(type, { adapter: myTransport })`
  typechecked while the transport sat inert, reading as "this call goes over my adapter" and being
  false. Same defect, same file, as the `allowedOrigins` `portChannel` lost above.

    ```ts
    -channel.request('ping', { adapter: myTransport, retry: { attempts: 3 } });
    +channel.request('ping', { retry: { attempts: 3 } });
    +// reach a different transport at the real seam: build the channel over a different
    +// MessageTransport (P21).
    ```

    The three now share **one** base alias — `PostMessageVerbConfig`, which is
    `Partial<Omit<StitchConfig, 'kind' | 'url' | 'adapter'>>` — so they cannot drift apart again.
    Everything else is unchanged: the resilience chain (`retry` / `throttle` / `timeout` / `circuit` / `trace` / `signal`) all
    applies through the engine exactly as it does on every other surface, and `kind` / `url` were
    already withheld (the surface owns one, the other is synthesised as a `postmessage:<type>`
    pseudo-endpoint).

- **BREAKING CHANGE (`@stitchapi/shell`, types only): `ShellOptions` no longer accepts `adapter`.**
  ([CONTRACT.md P24](docs/CONTRACT.md#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope)
  carve-out (b), closing clause) The omit widens from `Omit<StitchConfig, 'kind' | 'wire'>` to
  `Omit<StitchConfig, 'kind' | 'wire' | 'adapter'>`. Same engine rule as the postMessage entry
  above: the shell surface carries `execute`, so `shell({ command, adapter: fetchAdapter() })` used
  to typecheck with the caller's transport never consulted — not even when the command failed to
  spawn.

    ```ts
    -shell({ command: ['git', 'status'], adapter: fetchAdapter() });
    +shell({ command: ['git', 'status'] });
    ```

    The resilience keys stay, because they genuinely apply: `retry`, `throttle`, `circuit`,
    `timeout` and `trace` all wrap `execute`.

- **BREAKING CHANGE: `serveStdio()` returns an exported `StdioHandle`, and its `close` is
  `() => Promise<void>`.** ([CONTRACT.md P11](docs/CONTRACT.md#p11--asyncsync-signature-parity))
  It was the lone synchronous `close()` on the published API — `ServeHandle.close`,
  `StitchStore.close`, `Seam.close` and `PostMessageChannel.close` are all async — so a host
  awaiting a set of handles in a loop hit one that was not a promise. Detaching the stdin listener
  is itself synchronous, so the returned promise is already settled: awaiting it is the uniform
  spelling, never a wait.

    ```ts
    const handle = serveStdio(registry);
    -handle.close();
    +(await handle.close());
    ```

    The return shape is also promoted from an anonymous `{ server; close }` to a named, exported
    `StdioHandle` — the `ServeHandle` precedent — so a host that stores the handle on a field or
    passes it on can name its type. `server` is unchanged.

- **BREAKING CHANGE: `CookieSessionOptions.loginInput` is now `credentialsOf`.**
  ([CONTRACT.md P6](docs/CONTRACT.md#p6--key-is-a-string-keyof-is-a-function) /
  [P24](docs/CONTRACT.md#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope)) The
  derivation-function convention is `key` for a value and `keyOf` for a function that produces one:
  the `Of` suffix says it is a function, and the stem says what it returns. `loginInput` did
  neither — it named the _consumer_ of the value rather than the value, and its `login` prefix put
  it in a P24 group with `login` itself, which is a required `Stitch` rather than a callback. A
  shared leading word across two different value-kinds is what needed a lint carve-out to stay
  flat; renaming dissolves the group instead.

    ```ts
    auth: cookieSession({
        login: stitch({ url: '/login', method: 'POST' }),
    -   loginInput: (principal) => ({ body: credentialsFor(principal) }),
    +   credentialsOf: (principal) => ({ body: credentialsFor(principal) }),
    }),
    ```

    `login` itself is unchanged, and so is everything about when and how the callback runs: it is
    still resolved at call time, still receives the bound `principal` (`undefined` when none), and
    credentials still never originate from the caller. The implementation's local is renamed
    `loginInput` → `credentials` to match.

- **BREAKING CHANGE: `CookieSessionOptions.onAuthFailure` is now `onFailure`.**
  ([CONTRACT.md P1](docs/CONTRACT.md#p1--one-word-one-concept-one-value-space)) The envelope
  already names the subject — inside `CookieSessionOptions` the only observable failure is a login
  attempt, which is exactly what its sibling `onRefresh` watches — so the `Auth` stem restated what
  the container had already said. This is the same envelope-supplies-the-subject reading that lets
  an inner cap be spelled `chars` rather than `bodyChars`.

    ```ts
    auth: cookieSession({
        login,
        cookie: 'sid',
    -   onAuthFailure: (info) => metrics.count('login.failed', { phase: info.step }),
    +   onFailure: (info) => metrics.count('login.failed', { phase: info.step }),
    }),
    ```

    The payload type stays **`AuthFailureResult`**, deliberately: an exported type sits in a flat
    namespace where the subject has to be explicit, while a field sits inside an envelope that
    already supplies it — the same rule read at two levels, not an inconsistency. Nothing about when
    the hook fires changes: once per actual attempt, only when no cookie was captured, with a throw
    still caught and announced on the `auth` trace topic. No other auth strategy carries hooks, so
    there is no parity to keep.

- **BREAKING CHANGE (`@stitchapi/fastify`): `seamConfig` is merged into `seam` — one option carries
  the seam.**
  ([CONTRACT.md P20](docs/CONTRACT.md#p20--no-empty-object-config-enable-with-defaults-is-a-scalar))
  The plugin took a prebuilt seam on `seam` and a config to build one from on `seamConfig`, with
  each arm declaring the other `?: never`. Two option names for one slot, discriminated at the type
  level only — while core already exports `isSeam()`, which tells the two apart at runtime for
  free, and which is what every `bind` helper uses for exactly this.

    ```ts
    await app.register(stitchPlugin, {
    -   seamConfig: { baseUrl: 'https://api.example.com', retry: { attempts: 3 } },
    +   seam: { baseUrl: 'https://api.example.com', retry: { attempts: 3 } },
    });
    // passing a prebuilt seam is unchanged
    await app.register(stitchPlugin, { seam: existingSeam });
    ```

    | Was                                | Now                                                   |
    | ---------------------------------- | ----------------------------------------------------- |
    | `FastifyStitchPluginSeamOptions`   | `FastifyStitchPluginBorrowOptions`                    |
    | `FastifyStitchPluginConfigOptions` | `FastifyStitchPluginBuildOptions`                     |
    | `seamConfig: SeamConfig`           | `seam: AtLeastOne<SeamConfig>` (on the **build** arm) |
    | `seam: Seam`, `seamConfig?: never` | `seam: Seam` (on the **borrow** arm)                  |

    `FastifyStitchPluginOptions` **keeps its name** and stays the union of the two arms; the arms
    are renamed for what they do (borrow a seam the app owns, or build one) rather than for which
    field used to be set. The config form needs **at least one** field — `seam: {}` is a compile
    error, not a silent "build one with every default"; for an all-defaults seam, build it yourself
    and pass it prebuilt (`seam: seam()`), adding `closeSeam: true` if you still want the plugin to
    close it. Ownership is unchanged in substance: the plugin closes a seam it built, never a
    borrowed one, unless `closeSeam` says otherwise.

- **BREAKING CHANGE (`@stitchapi/fastify`): `logger` lives on the build arm only.**
  ([CONTRACT.md P13](docs/CONTRACT.md#p13--boolean-toggle-means-enable-with-defaults)) The Pino
  bridge is injected as the seam's `trace` at **build** time, so on a borrowed seam — whose runtime
  is already fixed — `logger: true` had nothing to switch on. It sat on the shared
  `FastifyStitchPluginCommon` base and was silently ignored there, which is exactly the toggle P13
  rules out. It moves to `FastifyStitchPluginBuildOptions`, and the borrow arm declares
  `logger?: never`:

    ```ts
    // before: compiled, did nothing
    -await app.register(stitchPlugin, { seam: prebuilt, logger: true });
    // after: a compile error — trace a seam you build yourself at build time
    +const prebuilt = seam({ trace: fastifyLoggerSink(app.log) });
    +await app.register(stitchPlugin, { seam: prebuilt });
    ```

    Its JSDoc also drops the narrow carve-out it used to claim — "ignored when a prebuilt `seam` is
    passed _and_ it already has its own `trace`" — which described a condition that was never the
    real rule. The rule it states now is the one the code follows: honoured only when the plugin
    builds the seam, and an explicit `trace` on that config wins. The default is unchanged
    (`true`, the cross-host canonical default) wherever the option is still representable.

- **BREAKING CHANGE (`@stitchapi/express`): `StreamStitchSseOptions` is the shared shape; the
  `req`-bearing one is `ExpressStreamStitchSseOptions`.**
  ([CONTRACT.md P9](docs/CONTRACT.md#p9--unique-by-shape-exported-types), ADR 0012 rule 6) Five
  hosts publish `StreamStitchSseOptions`, and on four of them it is core's bare `SseEmitOptions`.
  Express's was an `interface … extends SseEmitOptions` with an extra `req` — one exported
  identifier denoting two structural contracts, which is the thing P9 forbids. The divergent side
  takes the framework-qualified name; the shared name keeps the shared shape.

    ```ts
    // before
    -import type { StreamStitchSseOptions } from '@stitchapi/express';
    -const opts: StreamStitchSseOptions = { delta, req };
    // after
    +import type { ExpressStreamStitchSseOptions } from '@stitchapi/express';
    +const opts: ExpressStreamStitchSseOptions = { delta, req };
    ```

    `StreamStitchSseOptions` is still exported and is now a type alias of `SseEmitOptions`
    (`{ delta, error }`) — annotate a portable options object with it, and reach for
    `ExpressStreamStitchSseOptions` as soon as you pass `req`. `streamStitchSse`'s parameter is the
    qualified type, so **calls are unaffected**: only code that names the type has to change, and
    an options object without `req` keeps typechecking under either name. `req`'s behaviour is
    unchanged — Express normally fires `close` on the response, and passing `req` also listens on
    the request socket for proxies that signal disconnect there.

- **BREAKING CHANGE (`@stitchapi/next`): `SseResponseOptions` is now `StreamStitchSseOptions`.**
  ([CONTRACT.md P16](docs/CONTRACT.md#p16--cross-surface--cross-package-parity)) One capability,
  one name on the published surface: the other five SSE-capable hosts already ship
  `StreamStitchSseOptions`, and next was the outlier. The interface is otherwise untouched — it
  still `extends SseEmitOptions` and still adds next's own `headers` and `signal`, which is the
  sanctioned way to diverge (add members, keep the name), as against express's case above where the
  _shape_ under a shared name was the problem.

    ```ts
    -import type { SseResponseOptions } from '@stitchapi/next';
    +import type { StreamStitchSseOptions } from '@stitchapi/next';
    ```

    `streamStitchSse`'s `options` parameter takes the new name; no member moves, so only an
    explicit annotation has to change.

- **BREAKING CHANGE (`@stitchapi/vue`): `UseStitchOptions` is now `VueUseStitchOptions`.**
  ([CONTRACT.md P9](docs/CONTRACT.md#p9--unique-by-shape-exported-types), ADR 0012 rule 6) The bare
  name already denoted react's contract on **three** published packages: `@stitchapi/react` declares
  it with a react-only `deps` member (its explicit re-create trigger), and `@stitchapi/react-native`
  and `@stitchapi/expo` republish that declaration verbatim through `export *`. Vue's composable has
  no `deps` — its re-create trigger is watched off the reactive `input` / `options` themselves, so a
  `deps` passed here would be silently ignored. One name, two contracts; the divergent side takes
  the prefix and react keeps the bare name as the reference declaration. Follows the
  `VueUseStitchResult` precedent set in 1.0.0-rc.7.

    ```ts
    -import type { UseStitchOptions } from '@stitchapi/vue';
    +import type { VueUseStitchOptions } from '@stitchapi/vue';
    ```

    All seven internal uses move with it; no member changes, so a call site that never names the
    type is unaffected. The interface's JSDoc — which previously asserted nothing about the name —
    now records the qualification rationale, and vue's README gains an **Options** section (it
    documented the return shape but never the options type) naming `VueUseStitchOptions` and stating
    that react owns the bare name and the react-only `deps`.

- **BREAKING CHANGE (`@stitchapi/react-native`, `@stitchapi/expo`): the store's `now` is now
  `clock`.** ([CONTRACT.md P1](docs/CONTRACT.md#p1--one-word-one-concept-one-value-space))
  `AsyncStorageStoreOptions.now?: () => number` becomes `clock?: Clock`, defaulting to
  `systemClock`, and all three read sites call `clock.now()`. The token `now` is already an
  epoch-ms **number** on this contract — it is what the stored envelope's expiry is compared
  against — so one word was carrying two value-spaces, a number in the envelope and a function in
  the options.

    ```ts
    -asyncStorageStore(storage, { now: () => fakeTime });
    +asyncStorageStore(storage, { clock: manualClock() }); // from 'stitchapi/testing'
    ```

    The replacement is strictly more capable: a `Clock` is the same time seam (ADR 0010) that
    already drives a stitch's retry backoff and `@stitchapi/download`'s idle timer, so one
    `manualClock()` now expires a store entry with `advance('5m')` instead of needing a bespoke
    thunk. `ExpoSecureStoreOptions` inherits the change with no source edit of its own — it is a
    type alias of `AsyncStorageStoreOptions`, so it picks up `clock` and loses `now` automatically;
    a test now pins that pass-through rather than leaving it to be re-derived.

- **`circuit.failures` and `circuit.cooldown` resolve to house defaults — `5` and `'30s'` — instead
  of throwing.** ([CONTRACT.md P15](docs/CONTRACT.md#p15--required-fields-are-deliberate-and-get-a-namedpositional-shorthand--not-silent-defaults))
  `createCircuit` used to throw when either was missing, on the reading that a breaker with an
  invisible threshold fails silently. That reading was too wide. What P15 forbids is a knob whose
  effective value nobody can find out; a default stated on `CircuitOptions` and in the docs is found
  out by **reading**, exactly as `retry.backoff.base` (100ms) and `throttle.lease` (30s) already
  are. `circuit` itself stays opt-in, so declaring it at all — not picking the threshold — remains
  the decision a reviewer has to see.

    ```ts
    // now legal, and equivalent to the old { failures: 5, cooldown: '1m' }
    circuit: { cooldown: '1m' },
    circuit: { key: 'vendor-a' },
    ```

    Not a breaking change: every previously-legal config resolves to exactly what it did, the
    positional `[failures, cooldown]` shorthand is unchanged, and both fields were already optional
    at the type level. The opaque `circuit: {}` is **still** rejected (P20 — `AtLeastOne`): an empty
    envelope says nothing `circuit: [5, '30s']` does not say better. The two numbers live in named
    constants next to the resolver because the same pair is quoted in `CircuitOptions`' JSDoc, so
    the contract and the resolution have one place to disagree rather than four.

- **BREAKING CHANGE: `LlmResult.usage` is `{ input, output }`, not `{ inputTokens, outputTokens }`.**
  The envelope already says "usage", and the two vendors disagree about the wire spelling anyway —
  anthropic sends `input_tokens`/`output_tokens`, openai sends `prompt_tokens`/`completion_tokens`.
  Ours echoed anthropic's, camelCased, which made the **normalised** shape speak one vendor's
  dialect. Each provider's `parse` already converts at the edge; only the house name moves. Same
  reading that took `LlmOptions.maxTokens` to `tokens` (CONTRACT.md P4/P24: the envelope names the
  subject, the field names the dimension).

    ```ts
    - const inTok = res.usage?.inputTokens;
    + const inTok = res.usage?.input;
    ```

- **BREAKING CHANGE: `@stitchapi/docs-mcp`'s `DocSearchHit` speaks house vocabulary — `pageUrl` is
  `path`, `pageTitle` is `title`.** The Orama mirror exemption had been written against the type
  `searchDocs` _returns_, one layer above the boundary. What meets Orama is the persisted index
  document (Orama boosts and searches BY field name, so `FieldBoost.pageTitle` and the `properties`
  list key on it) — and that schema is **unchanged**, so no reindex, no bundle rebuild, no
  embedding regeneration. The MCP server was already converting to `title`/`url` at its own edge,
  so the tool output every consumer actually reads is byte-identical.

    `path` rather than `url` because the value is site-relative and composes with `anchor` into the
    absolute link; naming it `url` would promise a whole address and hand back half of one.

    The conversion also retires an `as unknown as Omit<DocSearchHit, 'score'>` cast that asserted
    the stored document and the published hit were the same object — the coupling that let the
    index's names leak onto the published type, and one that would have kept typechecking the day
    the schema changed. The stored shape is now a named internal `IndexedDoc`, mapped field by field.

    ```ts
    -hits.map((h) => ({ title: h.pageTitle, href: h.pageUrl }));
    +hits.map((h) => ({ title: h.title, href: h.path }));
    ```

- **`@stitchapi/download`'s opt-in `dedupe` keys off the RESOLVED request and ref-counts its
  sharers — a behaviour change to a shipped opt-in feature.**
  ([#455](https://github.com/rejifald/StitchAPI/issues/455)) Nothing moves unless you passed
  `dedupe: true`; if you did, both halves of what it does changed. v1 documented two limits, and
  these are them.

    **The key is the resolved target, not the spelling.** It was `item.url`, else an explicit `id`,
    else the enqueue index — so two `{ path: '/x' }` items sharing a `defaults.baseUrl` had two keys
    and made two requests, and only items given a whole `url` ever collapsed. The key is now
    `defaults` merged under the item and resolved: `baseUrl` + `path` (or a whole `url`), with the
    query string sorted. `{ path: '/x' }` twice under one `baseUrl` is one fetch, and so are
    `?a=1&b=2` and `?b=2&a=1`. An item's own `id` still wins where it has one — naming two items
    alike declares them one download whatever their URLs, and naming them apart keeps them apart.
    **More items collapse than before**, which is the point; give items you want fetched separately
    distinct `id`s. A thunked `baseUrl`/`url` is resolved once more per item to build the key.

    **Cancel is ref-counted.** Sharers used to hold a bare shared promise: cancelling a follower only
    detached it — the fetch ran on and the follower still settled `fulfilled` when it finished — and
    cancelling the leader aborted the one request everyone was waiting on, failing the followers.
    Each sharer now settles `cancelled` on its own, and the request on the wire is aborted only when
    the **last** sharer cancels. Cancelling the item that opened the request no longer fails the
    others: the fetch outlives it, and its byte progress and `idle` window pass to a survivor.

    **A settled group is no longer joinable.** Settling is what pumps the queue, and the key was
    dropped a microtask later — so the item admitted by a group's own settlement could still find
    that key and adopt its finished result, or its finished **failure**, without ever reaching the
    wire (a 404 for a request it never sent, which is how a batch quietly stops retrying). The key
    is dropped the instant the request settles. `dedupe` coalesces requests **in flight**; it is not
    a cache, and a just-finished blob is never replayed onto a later item.

    Unchanged: FIFO admission, the `concurrency` ceiling, per-item settling, `idle` semantics, and
    the default — `dedupe` is still `false`, every item still its own request. The package's bundle
    budget moves 2.65 KB → 3.05 KB gzip for the two mechanisms.

- **The hosted docs MCP (`stitchapi.dev/api/mcp`) moves to MCP SDK v2.** `mcp-handler` 1.x → 2.x,
  which swaps the peer from `@modelcontextprotocol/sdk` 1.x to `@modelcontextprotocol/server` 2.x.
  The endpoint now serves the **2026-07-28** MCP specification natively and falls back to stateless
  Streamable HTTP for 2025-era clients, from the one handler — so an agent on either protocol
  generation keeps working. The two tools, their schemas and their responses are unchanged.

    Nothing about the surface moved; the call sites did. The variadic `server.tool()` form is
    removed in favour of `server.registerTool()`, whose middle argument is a config object, and
    `inputSchema` now takes a full Standard Schema — `z.object({ … })` — rather than a raw Zod
    shape. `createMcpHandler` drops from three arguments to two, merging the server options and
    the handler config into one. The 1.x route and transport options (`basePath`, `maxDuration`,
    `redisUrl`, the SSE endpoint trio, `sessionIdGenerator`) are gone entirely — the handler is
    mounted by the route file's own path, which for this endpoint was always `/api/mcp`.

    **This route had no test at all**, in either direction: `mcp-e2e` covers the separate stdio
    library MCP (`stitchapi/mcp`), and the docs `e2e` suite only reaches the rendered site. It now
    has one — an initialize handshake plus a `tools/list` assertion driven through the real exported
    handler.

- **BREAKING CHANGE: `AdapterRequest.responseType` is now `response`.** CONTRACT.md pinned this
  to XHR's spelling in 2026-08 as "the XHR/fetch-facing contract". That read the wrong layer:
  `AdapterRequest` is StitchAPI's own **normalized** transport contract, the category P18 names
  beside `StitchStore` and `RedisDriver`. Its values already proved it —
  `ResponseType = 'json' | 'text' | 'arrayBuffer' | 'blob'` is camelCase `arrayBuffer` where XHR
  spells it `'arraybuffer'`, with no `'document'` arm — and every adapter already converts at its
  own edge (`xhr.responseType = 'arraybuffer'`). So the field was normalized in values, member set
  and authoring spelling, and foreign only in its name. It now matches `wire.response`, which is
  what a consumer writes and which is **unchanged**. The XHR spelling stays on `XhrLike` /
  `RnStreamingXhr` and axios's on `AxiosLikeConfig` — the duck-types that structurally meet those
  APIs. Only a **custom adapter** reading the field is affected.

    ```ts
    // a custom adapter, before → after
    - if (req.responseType === 'blob') { … }
    + if (req.response === 'blob') { … }
    ```

- **BREAKING CHANGE: `AdapterRequest.arrayFormat` is now `array`.** #591 renamed the authoring
  slot to `wire.array` but left the transport field spelled `arrayFormat`, so one capability was
  spelled two ways across one edge. The neighbouring `responseType` keeps XHR's spelling because
  an `xhr` adapter assigns it straight through (CONTRACT.md P24 carve-out (a) binds _the layer
  that meets the standard_) — but nothing takes an `arrayFormat`: the walker is ours, and the
  values `'indices' | 'brackets' | 'repeat'` being `qs`'s vocabulary pins the values, never the
  field name. Only a **custom adapter** that reads the field is affected; `wire.array`, the
  spelling every consumer actually writes, is unchanged.

    ```ts
    // a custom adapter, before → after
    - const fmt = req.arrayFormat;
    + const fmt = req.array;
    ```

- **BREAKING CHANGE: `portChannel()` no longer takes an `allowedOrigins` option.** It accepted one
  "for symmetry" with `channel()`/`windowChannel()` and threaded it into the gate — where it could
  never be read. The gate is `origin === '' || allowed.includes(origin)` and a `MessagePort` always
  delivers `''`, so the list short-circuited every time. An inert option is bad anywhere and worse
  when it is shaped like a security control: `portChannel(port, { allowedOrigins: ['https://ok'] })`
  gated nothing while reading as though it did. A port is gated by who you hand it to — it is
  already a private, capability-style channel. Drop the argument; there is no behaviour to replace,
  because there never was any.

    ```ts
    -portChannel(port, { allowedOrigins: ['https://app.example.com'] });
    +portChannel(port);
    ```

- **`@stitchapi/nest` supports NestJS 12.** `peerDependencies` widen to
  `^10.0.0 || ^11.0.0 || ^12.0.0` for both `@nestjs/common` and `@nestjs/core` — additive, so
  nothing changes for a host on Nest 10 or 11. The adapter itself needed no code change; all 65
  of its tests pass unmodified against Nest 12.

    The bump has to be taken as **one coupled decision** rather than per-package. `@nestjs/common`
    12 relocates the `interfaces` entry point that `@nestjs/core` 11 resolves against, so moving
    `common` alone leaves every suite failing at import with
    `Cannot find module '.../@nestjs/common/interfaces.js'`. `@nestjs/config` is pulled along for
    the same reason: its 4.x line peers on `@nestjs/common` `^10.0.0 || ^11.0.0` and so cannot see
    Nest 12 at all — the supporting line is `12.0.0`, which is where that package's versioning
    realigned with the framework's.

    Nest 12's own dependency moves ride along in the lockfile: `@nestjs/config` swaps `dotenv`
    16 → 17 with `dotenv-expand` 12 → 13, and replaces `lodash` with `es-toolkit`.

- **BREAKING CHANGE: `seam({ secretStore })` is now `vault`, an ordinary `StitchConfig` prop — and
  `SeamOptions` is gone (`seam()` takes a `SeamConfig`).** The hardened backend for the auth vault
  was declared on `SeamOptions = SeamConfig & { secretStore }`, which made it a **seam-only**
  capability: a standalone `stitch()` built its vault over `store` with no way to point it
  elsewhere, and the two host integrations that build a seam from config — fastify's plugin `seam`
  (spelled `seamConfig` at the time; see the merge entry above) and a `@stitchapi/nest` **feature**
  seam's `config` — type that slot as `SeamConfig` and so could
  not name it either. CONTRACT.md P16 says a config field is declared once on `StitchConfig` and
  projected; this one was re-declared per surface.

    ```ts
    // was — seam only
    const api = seam({ secretStore: expoSecureStore(SecureStore) });
    // now — anywhere a config goes, `stitch()` included
    const api = seam({ vault: expoSecureStore(SecureStore) });
    const me = stitch({ url: '…', vault: expoSecureStore(SecureStore), auth: cookieSession(…) });
    ```

    The name is the one the rest of the codebase already used for this thing (ADR 0002 §4,
    `AuthContext.vault`, the docs); `secretStore` was a third spelling for it. Behaviour is
    unchanged where it was reachable: the vault still defaults to a reserved, redacted namespace
    over `store`, the split is still by visibility rather than backend, and a seam still shares one
    vault across its members and closes a distinct backend on `close()`. `vault` is redacted from
    `__config` exactly like `store`. Hard break, no alias (P19, `rc` channel).

- **BREAKING CHANGE: the conformance kit on `stitchapi/testing` is now one `conformance` namespace
  — `verifyStoreContract`, `verifyAdapterContract`, `verifySinkContract`,
  `verifyFingerprintContract`, `assertConformance` and `adapterContractFixture` are replaced by
  `conformance.store`, `.adapter`, `.sink`, `.fingerprint`, `.assert` and `.fixture`.**
  Four identical `verify<Seam>Contract` shapes returning one `ContractReport`, read off one entry to
  make one decision — the shape the token grammars and the secret-redaction trio each moved away
  from. Same reasoning, same fix: one name per dimension, the dimension named at the call site.
  The dimension here is the **seam**, and `ContractReport.seam` was already the discriminator the
  export names refused to be.

    | Was                                       | Now                                     |
    | ----------------------------------------- | --------------------------------------- |
    | `verifyStoreContract(make, opts?)`        | `conformance.store(make, opts?)`        |
    | `verifyAdapterContract(adapter, baseUrl)` | `conformance.adapter(adapter, baseUrl)` |
    | `verifySinkContract(makeSink)`            | `conformance.sink(makeSink)`            |
    | `verifyFingerprintContract(fp, fixtures)` | `conformance.fingerprint(fp, fixtures)` |
    | `assertConformance(report)`               | `conformance.assert(report)`            |
    | `adapterContractFixture(req)`             | `conformance.fixture(req)`              |

    ```ts
    // was
    assertConformance(await verifyStoreContract(() => myStore()));
    // now
    conformance.assert(await conformance.store(() => myStore()));
    ```

    **Behaviour is byte-for-byte what it was** — same rules, same rule names, same independent
    rule-catching so one violation never masks another, same `ContractReport`, same per-run key
    namespacing, same `ttl` duration grammar, same browser-safe no-`node:*` guarantee. Only the
    spelling moved. No aliases: pre-GA, and keeping the old spellings would leave six verbose names
    on the entry beside the namespace, which is the thing being removed.

    **`adapterContractFixture` joins the namespace as `conformance.fixture`** rather than staying
    standalone. It is not a verifier, but it is not an independent capability either: it is the
    SERVER half of the adapter contract — the pure request-in/response-out function
    `conformance.adapter` verifies a transport against — and it cannot be used apart from it. Same
    call the token grammars made putting `format` beside `parse`. Leaving it out would have kept one
    loose `*Contract*`-spelled name beside the namespace that replaced the other five, which is
    precisely the drift the fold removes.

    **Free on the bundle, and structurally so.** `stitchapi/testing` is imported by specs and never
    reaches a production bundle, and the subpath is not size-gated; the gate was run on both sides
    anyway and all three scenarios it does measure are byte-identical (whole entry 24.60 KB gzip,
    `import { stitch }` 21.82 KB, `stitchapi/auth` 5.22 KB). The implementations stay plain module
    functions in `testing.ts` and the namespace is a thin `as const` facade over them.

- **BREAKING CHANGE: the six host adapters' error helpers are now one `stitchError` namespace —
  `isStitchError`, `stitchErrorHandler`, `stitchOnError`, `stitchErrorResponse` and
  `toHttpException` are replaced by `stitchError.is`, `stitchError.map` and
  `stitchError.handler`.** ([ADR 0012](docs/adr/0012-integration-symbol-naming.md),
  [CONTRACT.md §6](docs/CONTRACT.md))
  One concept — "a stitch failed, turn it into HTTP" — carried two or three verb-prefixed
  top-level names in each of `@stitchapi/express`, `/fastify`, `/hono`, `/elysia`, `/next` and
  `/nest`, and the mapper alone had **four spellings**. `hono` and `elysia` were otherwise
  perfectly parallel, down to an identically named `stitchOnError`, and diverged on exactly
  that. It is the defect ADR 0012's own Context section opens with; that sweep fixed the
  logger-sink family and never came back for this one.

    | Package | Was                                                       | Now                                    |
    | ------- | --------------------------------------------------------- | -------------------------------------- |
    | express | `isStitchError` · `stitchErrorHandler`                    | `stitchError.is` · `.handler`          |
    | fastify | `isStitchError` · `stitchErrorHandler`                    | `stitchError.is` · `.handler`          |
    | hono    | `isStitchError` · `stitchError` · `stitchOnError`         | `stitchError.is` · `.map` · `.handler` |
    | elysia  | `isStitchError` · `stitchErrorResponse` · `stitchOnError` | `stitchError.is` · `.map` · `.handler` |
    | next    | `isStitchError` · `stitchErrorResponse`                   | `stitchError.is` · `.map`              |
    | nest    | `isStitchError` · `toHttpException`                       | `stitchError.is` · `.map`              |

    ```ts
    // before
    import { isStitchError, stitchOnError } from '@stitchapi/hono';
    // after
    import { stitchError } from '@stitchapi/hono';

    app.onError(stitchOnError({ status: (e) => e.status ?? 502 }));

    app.onError(stitchError.handler({ status: (e) => e.status ?? 502 }));
    ```

    **Behaviour is byte-for-byte what it was** — same `502`-by-default mapping, same
    generic status-tied body, same `status` / `body` overrides, same pass-through for a
    non-Stitch error. Only the spelling moved. No aliases: pre-GA `rc`, and keeping the old
    spellings would leave the very names being removed on the barrel beside the namespace.

    **Not every host has all three members, and the missing ones stay missing.** A member that
    meant something different per package would re-create the drift this closes. `express` and
    `fastify` have no `.map` — their handler writes onto a mutable `res` / `reply` and returns
    no mapped artifact to hand back. `next` has no `.handler` — a route handler is its own
    `Request` → `Response` function, so there is no central error hook to register one on.

    **`StitchExceptionFilter` is unchanged and stays a top-level class** on `@stitchapi/nest`:
    Nest registers a filter _instance_ through DI (`useGlobalFilters`,
    `{ provide: APP_FILTER, useClass }`), the idiom ADR 0012 rule 1 blesses. It is pinned
    present as a class so a later tidy-up cannot sweep it into the namespace.

    **The plugin option slots are untouched** — `@stitchapi/fastify` still takes `errorHandler`
    (after Fastify's `setErrorHandler`) and `@stitchapi/elysia` still takes `onError`. CONTRACT.md
    P18's mirror clause binds a framework-hook _slot_, where the surrounding option bag supplies
    the framework context; a named import strips exactly that context, which is why it does not
    carry over to the exports.

    **The namespace is a thin facade.** The implementations stay plain module functions and each
    package's own call sites keep importing them directly, so nothing welds all three onto a
    consumer that reaches one. Measured with esbuild from source: importing only `stitch` /
    `streamStitchSse` bundles **none** of the error module, and a guard-only consumer pays
    +174–219 B gzip on express/fastify/hono/elysia (+13 B nest, +0 next) for now shipping the
    siblings. None of these six has a size gate and all are server-side, so the trade is accepted
    rather than budgeted.

    **Why it drifted.** ADR 0012's 2026-06-20 conformance sweep covered ten packages;
    `@stitchapi/express` (#207), `@stitchapi/elysia` (#208) and `@stitchapi/next` (#222) all landed
    2026-06-19, one day earlier, and appear in neither its conformance nor its migration table.
    Those three contributed `stitchErrorResponse` twice and half of both handler spellings. But
    adjudication alone would not have saved them: every one of these names is `Stitch`-branded, so
    all six pass ADR 0012's rules read one symbol at a time — and `toHttpException` proves it from
    the other side, since nest _was_ swept and its one genuinely bare export was missed anyway.
    Recorded as a dated addendum on ADR 0012 (its 2026-06-20 table is left intact) and in
    CONTRACT.md §6.

    Every old spelling is pinned **absent** in all six packages' specs — not only where it lived —
    so "one dimension, one name" is a property of the family, not of each package on its own.

- **BREAKING CHANGE: the query-key trio is now one `stitchKey` namespace — `deriveQueryKey`,
  `nameOf` and `keyInputFor` are replaced by `stitchKey.of`, `stitchKey.name` and
  `stitchKey.input`.** ([ADR 0012](docs/adr/0012-integration-symbol-naming.md))
  Three verb-prefixed names for one two-segment key, re-exported wholesale onto five barrels
  (`@stitchapi/query-core` and the React / Vue / Svelte / Angular bindings). Their own JSDoc
  already described them as parts of one thing — "the first segment of a derived query key",
  "the second segment" — and `deriveQueryKey` wore the exact `parseDuration` shape the house
  convention rejects. Same reasoning as the token grammars and the `secrets` hatch, same fix:
  one name per dimension, the segment named at the call site.

    | Was                             | Now                           |
    | ------------------------------- | ----------------------------- |
    | `deriveQueryKey(stitch, input)` | `stitchKey.of(stitch, input)` |
    | `nameOf(stitch)`                | `stitchKey.name(stitch)`      |
    | `keyInputFor(input)`            | `stitchKey.input(input)`      |

    **Behaviour is byte-for-byte what it was** — the same `[name, sanitised input]` tuple, the same
    `name ?? path ?? url ?? 'stitch'` fallback chain, the same dropped runtime-only
    `signal`/`onProgress`, the same header-value redaction layered over core's `secrets.has`
    denylist. Only the spelling moved. `stitchQueryOptions` is untouched and still keys through
    `stitchKey.of`. No aliases: pre-GA, and keeping the old spellings would leave three verbose
    names beside the namespace on all five barrels, which is the thing being removed.

    **`stitchKey`, not `queryKey`.** TanStack Query owns that word — `queryKey` is the field name
    on the options object this package builds _for_ them — so a bare `queryKey` export would put
    one word on two meanings on a single import path, the exact collision that made the adapter
    `stitchQueryOptions` rather than `queryOptions`
    ([ADR 0012](docs/adr/0012-integration-symbol-naming.md),
    [P22](docs/CONTRACT.md#p22--a-standards-interop-contract-uses-the-standards-field-names)). The
    **absence** of a bare `queryKey` is pinned too, so the shorter spelling cannot be added later
    for symmetry.

    **Measured on the bundle, both sides.** query-core has no size gate; measured anyway, esbuild
    tree-shaken + gzip, the method `packages/core/scripts/bundle-size.mjs` uses. query-core's own
    entry is free — 1598 → 1597 B gzip whole-entry, with the `createStitchQuery`-only and
    `stitchQueryOptions`-only scenarios not moving at all. The React and Vue **hook-only**
    scenarios grow 1876 → 1919 B and 1885 → 1928 B gzip (+43 B each): those two bindings sanitise
    their dep key through the grammar, and a namespace object does not tree-shake, so `of` now
    rides along with `input`/`name` for a consumer who never touches TanStack. `packages/core`'s
    gated budgets do not move at all (24.60 / 21.82 / 5.22 KB gzip, unchanged).

    The implementations stay plain module functions and query-core's own call sites (`of`'s body,
    `stitchQueryOptions`) keep calling them directly, so the namespace is a thin facade rather
    than an object that welds all three onto every consumer's path. `@stitchapi/solid` continues
    to re-export only `stitchQueryOptions` and to point callers at query-core for the key itself;
    that divergence from the other four bindings predates this fold and is left standing.

- **BREAKING CHANGE: the fingerprinter registry is now one `fingerprinters` namespace on
  `stitchapi/fingerprint` — `registerFingerprinter`, `getFingerprinter`, `listFingerprinters` and
  `clearFingerprinters` are replaced by `fingerprinters.register`, `.get`, `.list` and `.clear`.**
  ([ADR 0004](docs/adr/0004-standard-schema-fingerprint-for-cache-invalidation.md))
  Four verb-prefixed names over one `Map`, each repeating a subject the subpath already names —
  the shape `secrets` and the token grammars moved away from. Same reasoning, same fix: one name
  per dimension, the verb at the call site.

    | Was                         | Now                           |
    | --------------------------- | ----------------------------- |
    | `registerFingerprinter(fp)` | `fingerprinters.register(fp)` |
    | `getFingerprinter(vendor)`  | `fingerprinters.get(vendor)`  |
    | `listFingerprinters()`      | `fingerprinters.list()`       |
    | `clearFingerprinters()`     | `fingerprinters.clear()`      |

    **Behaviour is byte-for-byte what it was** — same process-local `Map`, same last-registration-
    wins, same `undefined` on an unregistered vendor, same unordered `list`, same `clear`. Only the
    spelling moved, so the one line each `@stitchapi/fingerprint-*` package's README asks you to
    write becomes `fingerprinters.register(zodFingerprinter)` and nothing else changes. No aliases:
    pre-GA, and `src/fingerprint.ts` **is** the subpath entry, so keeping an old spelling would put
    it straight back on the published surface with no barrel in between.

    **Free on the core gate**, measured both sides: all three budgeted scenarios are unchanged to
    the byte on min+gzip — whole entry 24.60 KB, `import { stitch }` 21.82 KB, `stitchapi/auth`
    5.22 KB, with the same 0.20 / 0.18 / 0.13 KB headroom. No budget raise. Nothing on the core
    path reaches the registry: the root barrel never re-exported it, and `resolveFingerprint` —
    which the cache does reach — still calls the module function directly rather than going through
    the namespace, so `import { resolveFingerprint }` is byte-identical at 2.73 KB min / 1.29 KB
    gzip. The namespace is a thin facade over four plain module functions for exactly that reason.

    **What it does cost** is on the subpath, which the gate does not budget: a consumer importing
    only `registerFingerprinter` (0.10 KB min / 0.11 KB gzip) now imports `fingerprinters` and gets
    all four members (0.23 / 0.18), because esbuild will not split an object literal to drop a dead
    property. That is ~70 B gzip on the one import line a vendor package asks for, and the whole
    subpath entry is slightly _smaller_ than before (2.94 → 2.90 KB min, 1.37 KB gzip either way).

- **BREAKING CHANGE: the OTLP trio is now one `otlp` namespace — `otlpSink`, `otlpHttpExporter`
  and `toOtlpJson` are replaced by `otlp.sink`, `otlp.exporter` and `otlp.json`.**
  ([ADR 0007](docs/adr/0007-composition-causality-and-run-identity.md))
  Three names on the barrel for one export path, each repeating the subject noun and varying only
  the role word — the same shape the token grammars and the redaction trio moved away from. Same
  reasoning, same fix: one name per dimension, the role at the call site.

    | Was                       | Now                    |
    | ------------------------- | ---------------------- |
    | `otlpSink(opts?)`         | `otlp.sink(opts?)`     |
    | `otlpHttpExporter(opts?)` | `otlp.exporter(opts?)` |
    | `toOtlpJson(spans)`       | `otlp.json(spans)`     |

    **The grouping says something the three names hid.** These are not three sibling helpers but
    three LAYERS of one pipeline, each the input to the next: `otlp.json` serializes spans to the
    OTLP/JSON wire shape, `otlp.exporter` POSTs that to a collector, and `otlp.sink` maps a
    stitch's events to spans and hands them to the exporter. `otlp.sink()` alone is still the
    whole common case; the other two are the seams for a second collector and for a transport core
    doesn't ship (gRPC, a queue, a file).

    **Behaviour is byte-for-byte what it was** — same span mapping, same OTel HTTP semantic
    conventions, same `OTEL_EXPORTER_OTLP_ENDPOINT` default, same fire-and-forget export, same
    `url.full` scrubbing. Only the spelling moved. `STITCH_EXPORT=otlp` is unaffected. No aliases:
    pre-GA, and keeping the old spellings would leave three names on the barrel next to the
    namespace, which is the thing being removed.

    **Effectively free on the bundle**, measured both sides: the whole entry is unchanged at
    24.60 KB gzip (minified actually drops, three exported names becoming one) and
    `import { stitch }` moves 21.82 → 21.83 KB (+10 B). No budget raise. The implementations stay
    plain module functions in `otlp.ts` and core's own call site (`stitch.ts`) keeps importing
    `otlpSink` directly, so the namespace is a thin facade rather than an object that welds all
    three onto a consumer's path.

- **BREAKING CHANGE (`@stitchapi/react-native`, `@stitchapi/expo`): the streaming-polyfill pair is
  now one `rnStreamingPolyfills` namespace — `assertStreamingPolyfills` and `hasStreamingPolyfills`
  are replaced by `rnStreamingPolyfills.assert` and `rnStreamingPolyfills.has`.**
  ([ADR 0012](docs/adr/0012-integration-symbol-naming.md))
  Two verb-prefixed names on the barrel for one question — are the three globals Hermes does not
  ship present? — which is the shape core's `secrets` namespace and the token grammars already
  moved away from. Same reasoning, same fix: one name per dimension, the verb at the call site.

    | Was                          | Now                             |
    | ---------------------------- | ------------------------------- |
    | `assertStreamingPolyfills()` | `rnStreamingPolyfills.assert()` |
    | `hasStreamingPolyfills()`    | `rnStreamingPolyfills.has()`    |

    **Behaviour is byte-for-byte what it was** — same three required globals in the same order,
    same `typeof === 'undefined'` test, same error text and install hint, same optional `scope`
    argument defaulting to `globalThis`. Only the spelling moved. No aliases: pre-GA, and keeping
    the old spellings would leave two verbose names on the barrel next to the namespace, which is
    the thing being removed. Both old names are pinned **absent** from the barrel so an alias
    cannot drift back and leave two spellings of one call.

    **The name gained its `rn` qualifier at the same time.** The old pair was bare and non-branded
    in an adapter package, which [ADR 0012](docs/adr/0012-integration-symbol-naming.md) rule 6
    rules out — the packages landed one day before that ADR's conformance sweep and were missed by
    it. `rnStreamingPolyfills` matches `rnStreamAdapter` in the same package, and the qualifier
    earns its keep on the re-export: `@stitchapi/expo` re-exports this barrel verbatim, so the
    namespace is reachable from a package that needs no polyfill at all (`expo/fetch` streams
    natively). A bare `streamingPolyfills` on an Expo import would be answering about a gap Expo
    does not have.

    The implementations stay plain module functions in `polyfills.ts` and `rnStreamAdapter` keeps
    importing `assertStreamingPolyfills` directly, so the namespace is a thin facade rather than an
    object welded onto the adapter's path. Non-streaming stitches still never reach the guard.

- **BREAKING CHANGE: the secret-redaction trio is now one `secrets` namespace — `registerSecretKey`,
  `isSecretKey` and `redactSecretsDeep` are replaced by `secrets.register`, `secrets.has` and
  `secrets.redact`.** ([ADR 0018](docs/adr/0018-inspect-raw-redaction.md))
  Three verb-prefixed names on the barrel for one denylist, which is the shape the token grammars
  had already moved away from one release earlier. Same reasoning, same fix: one name per
  dimension, the verb at the call site.

    | Was                            | Now                         |
    | ------------------------------ | --------------------------- |
    | `registerSecretKey(name)`      | `secrets.register(name)`    |
    | `isSecretKey(name)`            | `secrets.has(name)`         |
    | `redactSecretsDeep(v, extra?)` | `secrets.redact(v, extra?)` |

    **Behaviour is byte-for-byte what it was** — same denylist, same stems, same case-insensitive
    match, same process-wide additive registration, same deep non-mutating clone, same `extra`
    path grammar. Only the spelling moved. `apiKey({ in: 'query', name })` still registers its
    configured name automatically. No aliases: pre-GA, and keeping the old spellings would leave
    three verbose names on the barrel next to the namespace, which is the thing being removed.

    **The header caveat now has one home.** `secrets.has` answers about query params and body keys,
    not headers — `secrets.has('authorization')` is `false` even though every built-in sink redacts
    that header, which you widen with `redactHeaders` at the sink boundary instead. The old
    predicate's name invited that mistake at every call site and needed the warning repeated; it is
    stated once on the namespace's JSDoc and once in the reference page.

    **Effectively free on the bundle**, measured both sides: `import { stitch }` is unchanged at
    21.82 KB gzip and the whole entry moves 24.59 → 24.60 KB (+10 B; minified actually drops, three
    exported names becoming one). No budget raise. The implementations stay plain module functions
    in `util.ts` and core's own call sites keep importing them directly, so the namespace is a thin
    facade rather than an object that welds all three onto a consumer's path.

- **BREAKING CHANGE: the three token parsers are now `parse`/`format` pairs — `parseDuration`,
  `parseBytes` and `parseRate` are replaced by `duration`, `size` and `rate`.**
  ([CONTRACT.md P17](docs/CONTRACT.md#p17--one-canonical-duration-form) /
  [P25](docs/CONTRACT.md#p25--one-canonical-size-form))
  The house grammars only ever decoded. Making them public gave them callers who need the other
  direction too — a CLI printing the cap it enforced, a config round-trip, an error message
  quoting a limit in the grammar its author wrote — and each of those would have hand-rolled an
  encoder, which is the drift the export existed to prevent.

    Each dimension is now one namespace with both directions, following `bytes`'s shape
    (`bytes.parse` / `bytes.format`) rather than adding three more verb-prefixed names:

    | Was                | Now                 | Gained                                           |
    | ------------------ | ------------------- | ------------------------------------------------ |
    | `parseDuration(d)` | `duration.parse(d)` | `duration.format(90_000)` → `'1.5m'`             |
    | `parseBytes(s)`    | `size.parse(s)`     | `size.format(1_048_576)` → `'1mb'`               |
    | `parseRate(r)`     | `rate.parse(r)`     | `rate.format({ count: 2, per: 1000 })` → `'2/s'` |

    Behaviour of the decode direction is byte-for-byte what it was — same grammars, same 1024-based
    size units, same `undefined` fallback for a bad duration or size token, same throw for a bad
    rate. Only the spelling moved. A `Rate` type is now exported for the `{ count, per }` pair.

    **`format` is the exact inverse of `parse`, not a pretty-printer.** `parse(format(v))` returns
    `v` unchanged for every value `parse` can produce, pinned as a property over the whole numeric
    range rather than a table of cases. This is the one place the pair deliberately departs from
    `ms`, whose `ms(90_000)` is `'2m'` and reads back as 120_000: a lossy encode is fine in a log
    line and disqualifying in anything that writes a value back, and P25's "a typo can never widen
    a cap" only holds if the encode direction cannot widen one either. Where no unit divides a
    value cleanly the base unit wins — `90_001` is `'90001ms'`, and `1537` is `'1537b'` rather than
    the exact-but-unreadable `'1.5009765625kb'`.

    **Migration** is a rename at every call site; there is no alias
    ([P19](docs/CONTRACT.md#p19--the-alias-obligation-is-scoped-to-the-ga-channel) scopes the alias
    obligation to the GA channel, and this is `rc`). The old names are pinned **absent** from the
    barrel, so a stale import fails at build rather than resolving to something else:

    ```diff
    - import { parseDuration, parseBytes, parseRate } from 'stitchapi';
    - const ttl = parseDuration(opts.ttl);
    - const cap = parseBytes(opts.max);
    - const { count, per } = parseRate(opts.rate);
    + import { duration, size, rate } from 'stitchapi';
    + const ttl = duration.parse(opts.ttl);
    + const cap = size.parse(opts.max);
    + const { count, per } = rate.parse(opts.rate);
    ```

    One caveat worth naming: `size` no longer spells `Bytes`, so the `Bytes`/`Chars` distinction is
    no longer visible at the call site. `stream.buffer.chars` and `trace.body.chars` count UTF-16
    code units, not bytes, and still reject a token at compile time — but the name no longer warns
    you before the type does.

- **BREAKING CHANGE (types only): a `baseUrl`/`path` beside a `url` in ONE config literal is now a
  compile error.**
  ([CONTRACT.md P24 carve-out (b)](docs/CONTRACT.md#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope))
  The endpoint slot has two spellings — the atomic `url`, and the `baseUrl` + `path` pair — and the
  engine reads exactly one of them: when `url` is set it **is** the whole endpoint, no base is
  joined, and neither sibling is ever read. Pairing them in one literal was dead config that the
  type system nonetheless accepted.

    **The bug this fixes.** `stitch({ url: 'https://a.test/x', baseUrl: 'https://b.test' })`
    typechecked and silently discarded the base — the request went to `a.test`. The engine's own
    diagnostic fires only when the **joined** result is not absolute, so it caught the relative-`url`
    slip (`url: '/users'` alongside a `baseUrl`) and nothing else; the absolute-`url` case resolved to
    a perfectly fetchable URL aimed at the wrong host, with nothing said anywhere. Only the JSDoc
    recorded that `url` wins. `OneEndpointSpelling` now brands the inert sibling with a `ConfigError`
    naming it, on every surface that authors a stitch (`stitch`, `graphql`, `download`, and their
    `Seam` members).

    Migration — the rejected pairing had no working meaning, so there is nothing to preserve. Drop
    the field that was being ignored, or keep it and drop `url`:

    ```ts
    // before: compiled, silently ignored `baseUrl` — the request went to a.test
    stitch({ url: 'https://a.test/users', baseUrl: 'https://b.test' });
    // after: say which one you meant
    stitch({ url: 'https://a.test/users' });
    stitch({ baseUrl: 'https://b.test', path: '/users' });
    ```

    **Composition is unchanged.** The guard reads the config literal only, so across `extends`
    fragments the two spellings remain a last-writer-wins override: a seam's shared `baseUrl` with
    one member's absolute `url` — the ordinary way to point a single endpoint off-origin — still
    compiles and still behaves exactly as before.

- **BREAKING CHANGE: `RateLimitError` now extends `StitchError`.**
  ([CONTRACT.md P10](docs/CONTRACT.md#p10--error-class-taxonomy-parity)) The two classes were
  siblings, and P10 held them in parity by having `RateLimitError` re-declare `status` / `attempts` /
  `body` / `url` by hand — a rule enforcing exactly what `extends` gives for free. They are now one
  taxonomy rooted at `StitchError`.

    **The bug this fixes.** `SafeResult.error` is typed `StitchError`, so `.safe()` had to coerce a
    delegate-backoff `RateLimitError` into a bare one: the instance moved to `.cause`, the
    `instanceof` test stopped working, and **`error.body` came back `undefined`** — dropping the
    payload (`X-RateLimit-*` siblings, a vendor's cost envelope) an outer gate reads to pace itself.
    The mode whose whole point is handing back-pressure outward lost its signal on the path this
    codebase otherwise recommends. `.safe()` now returns the same instance `await` throws.

    Migration — **check the order of your `instanceof` arms**:

    ```ts
    // before: order was free, the classes were disjoint
    // after: a leading StitchError arm SWALLOWS the rate-limit signal
    if (e instanceof RateLimitError) gate.penalize(e.retryAfter ?? 1000);
    else if (e instanceof StitchError) report(e.status);
    ```

    Everything else is additive: `RateLimitError` keeps `name`, `retryAfter` and `response`, gains a
    `cause`, and a generic `catch (e instanceof StitchError)` now sees rate limits like any other
    failure. Serialising hosts (`@stitchapi/rtk-query`) are unaffected — they branch on `name` and
    project own fields, both unchanged.

- **BREAKING CHANGE: `timeout.perAttempt` is renamed to `timeout.each`.**
  ([CONTRACT.md P1](docs/CONTRACT.md#p1--one-word-one-concept-one-value-space) +
  [P4](docs/CONTRACT.md#p4--one-cap-vocabulary)) `timeout` already names the subject, so by
  [P24](docs/CONTRACT.md#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope)/[P25](docs/CONTRACT.md#p25--one-canonical-size-form)
  the member owes only its **scope** — and the opposite number of `total` is a scope, not an
  attempt counter. `each` is the one-word token P1 prefers and the natural pair for `total`.

    Migration — rename the key, nothing else:

    ```ts
    // before
    timeout: { total: '10s', perAttempt: '3s' },
    // after
    timeout: { total: '10s', each: '3s' },
    ```

    **Behaviour is unchanged**, including how the two compose: each attempt is clamped to
    `min(each, remaining total)`, so `total` still bounds the whole call across every retry and its
    backoff waits. `tsc` catches the migration — `NoUnknownNestedKeys` rejects a leftover
    `perAttempt` at the `timeout:` slot by name. Hard break, no alias
    ([P19](docs/CONTRACT.md#p19--the-alias-obligation-is-scoped-to-the-ga-channel), `rc` channel).

    _Why not `timeout.attempt`:_ P4 reserves singular `attempt` for the current attempt index —
    the engine emits it on every `progress` event — and plural `attempts` for the running count.
    Taking it here would have made one word mean both an index and a duration, which is the P1/P2
    collision the rename exists to avoid.

- **BREAKING CHANGE: the four cache fingerprint fields become one `cache.fingerprint` envelope.**
  ([CONTRACT.md P24](docs/CONTRACT.md#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope),
  [P25](docs/CONTRACT.md#p25--one-canonical-size-form)) `version`, `transformVersion`,
  `trustTransform` and `onUnfingerprintable` were four flat fields sitting among the cache's keying
  and lifetime options, but they are one capability: the whole of
  [ADR 0004](docs/adr/0004-standard-schema-fingerprint-for-cache-invalidation.md)'s ladder for
  detecting that a stored value has gone stale against its contract.

    Migration — every field moves into the envelope, and two shed a prefix the envelope now carries:

    ```ts
    // before
    cache: { ttl: '1h', version: 3 },
    cache: { ttl: '1h', transformVersion: 2 },
    cache: { ttl: '1h', trustTransform: true },
    cache: { ttl: '1h', onUnfingerprintable: 'revalidate' },
    // after
    cache: { ttl: '1h', fingerprint: 3 },                              // ≡ { version: 3 }
    cache: { ttl: '1h', fingerprint: { transform: 2 } },               // ≡ { transform: { version: 2 } }
    cache: { ttl: '1h', fingerprint: { transform: { trust: true } } },
    cache: { ttl: '1h', fingerprint: { fallback: 'revalidate' } },
    ```

    Two rules drive it. **P24** for `transformVersion`+`trustTransform`: a shared prefix across two
    flat fields is an envelope, and these were the two arms of one decision (name a version, or
    trust it) whose precedence — `version` wins, `trust` is then inert — lived only in the resolver
    and is now a within-envelope rule. **P25's envelope test** for the grouping: an envelope is
    licensed where it names an unambiguous subject, and every member here is a staleness-detection
    choice, so `fingerprint` is exhaustive over its contents the way `wire` is, while `ttl`,
    `tenancy`, `vary`, `methods`, `entries`, `coalesce` and `keyOf` answer a different question and
    stay outside.

    `onUnfingerprintable` becomes **`fallback`** because inside the envelope the subject is named
    once, and `on*` is this surface's handler convention — a policy string wearing it reads as a
    callback slot. A bare tag is the P12 dominant-field shorthand at **both** depths, so the common
    cases stay one word longer than before at most, and the manual override is now
    `cache: { ttl, fingerprint: 3 }`.

    `tsc` catches the whole migration — `NoUnknownNestedKeys` rejects every old key by name at the
    `cache:` slot, and none had a runtime fallback, so there is no silent path. Behaviour is
    unchanged end to end: the ladder, its rung order, the refuse-by-default for an un-versioned
    transform or an un-fingerprintable schema, and the generation token a given version produces are
    all exactly as they were. The refusal `reason` surfaced on the cache trace names the new
    spellings. `resolveFingerprint`'s read-view stays flat — it is a derived view, not an authored
    config — with `trustTransform` → `transformTrust` and `onUnfingerprintable` → `fallback` so the
    published `stitchapi/fingerprint` surface carries one vocabulary.

- **BREAKING CHANGE: `circuit.halfOpenAfter` is removed — `cooldown` is the one open→half-open
  boundary.** ([CONTRACT.md P1](docs/CONTRACT.md#p1--one-word-one-concept-one-value-space)) The two
  fields named the same instant: `createCircuit` resolved `halfOpenAfter ?? cooldown` into a single
  value, and `phase()` — the only place the open/half-open boundary is decided — compared against
  that one value. So `cooldown` had no effect of its own once `halfOpenAfter` was set, and the
  "probe on a different clock than the fast-fail window" the docs described was never possible: a
  call is either rejected or admitted, so there is no third phase for a second timer to gate.

    Migration — fold the value you cared about into `cooldown`:

    ```ts
    // before
    circuit: { failures: 5, cooldown: '30s', halfOpenAfter: '60s' },
    // after — '60s' was the effective boundary, so it is the cooldown
    circuit: { failures: 5, cooldown: '60s' },
    ```

    **`tsc` catches the migration** — but only as of the nested-key fix released alongside this
    entry. When this change first landed a leftover `halfOpenAfter` still typechecked at the
    `circuit:` slot, and the breaker silently switched to the `cooldown` boundary; `stitch()`
    therefore logs a one-time construction warning naming the stitch and the boundary it actually
    gets. With `NoUnknownNestedKeys` in place the slot rejects the key by name, and that warning is
    now a backstop for JS callers rather than your only signal.

- **`retry.respectRetryAfter` becomes `retry.respect`, and a `Retry-After` header is now honored by
  default.** The flag was opt-in, which meant the default retry behaviour ignored a number the
  server had explicitly provided in favour of a guessed backoff curve — on exactly the statuses the
  header exists for, since `retry.on` already defaults to `[429, 502, 503, 504]`. Every code example
  in this repository turned it on; the delegate-backoff path already parsed the header with no flag
  at all; and the delegate-backoff guide already described honoring it as baseline behaviour. The
  default was the outlier, not the preference.

    ```ts
    // before — every example in the docs looked like this
    retry: { attempts: 4, on: [429, 502, 503], respectRetryAfter: true },
    // after — that is now the default
    retry: { attempts: 4, on: [429, 502, 503] },
    // opt out and force the computed curve
    retry: { attempts: 4, on: [429, 502, 503], respect: false },
    ```

    The name loses its suffix because the envelope already supplies it: inside `retry`, the only
    thing there is to respect is the server's `Retry-After`. It stays a plain boolean, so it can
    never be misread as carrying a duration — and it is spelled differently from
    `RateLimitError.retryAfter` on purpose. That field's job is to **carry** the header's parsed
    value in ms ([P22](docs/CONTRACT.md#p22--a-standards-interop-contract-uses-the-standards-field-names),
    so it keeps the standard's name); this one is a house policy about whether to obey it. One token
    for both would put a magnitude and a boolean in one word — the collision
    [P2](docs/CONTRACT.md#p2--dont-reuse-one-word-for-genuinely-different-concepts--rename-one)
    renamed `reconnect.backoff` to avoid.

    **`tsc` catches the migration**: `NoUnknownConfigKeys` rejects a stale `respectRetryAfter:` by
    name. That is why this ships as a rename rather than a silent default flip — a change to how
    long your process sleeps should fail loudly, not quietly start behaving differently. Per
    [P19](docs/CONTRACT.md#p19--the-alias-obligation-is-scoped-to-the-ga-channel) this is a hard
    break on the `rc` channel, with no `@deprecated` alias.

    **There is deliberately no ceiling on an honored `Retry-After`.** `timeout.total` is already the
    one place a caller declares how long they are willing to wait, and it already bounds every
    backoff sleep in the attempt loop — a second limit inside `retry` would be two patience budgets
    for one question. A long `Retry-After` under a total budget fails with the timeout instead of
    parking the call, and the wait ends early on the request's `AbortSignal`. A stitch with `retry`
    and no `timeout.total` waits as long as the server asks.

- **`SurfaceOutcome`'s retry arm takes the canonical duration form: `after` widens to
  `number | string`.** It was raw ms only, so `after: '5s'` — the spelling every other authored
  duration in the library accepts — did not typecheck, and the value is now run through the shared
  `parseDuration` rather than used raw. `after` is authored by a surface, and `Surface` is a public
  extension seam ([P21](docs/CONTRACT.md)), so
  [P17](docs/CONTRACT.md#p17--one-canonical-duration-form)'s consumer-authored rule applies to it:
  raw ms **or** a token like `'5s'`, through the one shared parser.

    Worth knowing if you had cast around the old type: an unparsed token reached `setTimeout`, which
    coerces it to `NaN` and fires immediately — so the wait collapsed to ~0 instead of failing.
    Covered now by a test that asserts the elapsed floor, which fails at 14ms without the parse.

    Widening only, so per [P19](docs/CONTRACT.md#p19--the-alias-obligation-is-scoped-to-the-ga-channel)
    this is non-breaking and needs no alias — every existing `after: 1_000` keeps working unchanged.

- **`acceptStatus` folds into a `verdict` envelope, and response classification becomes one
  decision.** ([ADR 0022](docs/adr/0022-response-classification-merges-at-interpret.md)) The engine
  used to decide what a response _was_ in two places at two times: a status check inside the attempt
  loop that could retry or throw but never saw the body, and a surface's `interpret` that saw the
  body but ran after the loop had finished — so it could only say ok/not-ok, and never saw a status
  the first phase had already thrown on.

    `interpret` now runs **inside** the attempt loop, as the terminal verdict of each attempt, on
    every response including non-2xx. `httpSurface` gains a real `interpret` (it was the one surface
    with none, which is why its policy had nowhere to live), an omitted `kind` resolves to it, and
    the verdict becomes a named, composable function instead of an engine branch. **`verdictOf`**
    is the one new public export — the whole declarative verdict, what a surface composes in front
    of its own body rules. (It has two internal siblings at narrower and wider scope; the barrel
    deliberately carries one, so there is a single composition point rather than three names for
    one decision.)

    At the authoring site, the flat `acceptStatus` slot becomes `verdict`:

    ```ts
    // before
    acceptStatus: [404],
    // after
    verdict: { accept: [404] },
    ```

    `verdict.flag` is the new second member — a dot-path to a body flag that is explicitly falsy on
    failure, for the `{ ok: false, code }` envelopes older APIs answer `200` with. It is three-state
    and only one state is a verdict: a present-but-falsy value fails the call; `null` and an absent
    path are **silence** (the status verdict stands, plus an `info` drift finding), so an API that
    quietly drops its envelope cannot start failing every call.

    **`tsc` catches the migration.** A stale `acceptStatus:` is a compile error naming the slot —
    on a config literal, on a hoisted `const`, and through an `extends` fragment. That is thanks to
    the `NoUnknownConfigKeys` guard landing alongside this change; it reads `keyof C` rather than
    relying on excess-property checking, which `stitch`'s `const C extends Partial<StitchConfig>`
    generic suppresses. Without it the stale slot would have been silently ignored and the status
    would have quietly started throwing again.

    Also breaking for **surface authors**: an `interpret` hook now runs on responses it was
    previously guaranteed never to see, with no compile-time signal (the signature is unchanged).
    Compose `verdictOf` in front of your own rules, as the built-in `graphql` / `download` / `llm`
    hooks now do, or a `500` will be read as a successful payload. `SurfaceOutcome` also gains a
    retry arm (`{ ok: false, retry: true, message, after? }`), so a surface that has read the body
    can ask for another attempt within the `retry.attempts` budget — closing
    [#529](https://github.com/rejifald/StitchAPI/issues/529).

    Two smaller visible changes: `__config.kind` now reads `'http'` on a plain stitch instead of
    being absent (the default surface is selected, not implied), and the pipeline read-out
    (`stitch diagram`, the MCP teaching list) gains an `interpret` stage for **every** stitch — the
    discoverability gap #529 opened with.

- **`document` and `operationName` now require the graphql surface at compile time.** Both are
  read only by the graphql surface's `buildRequest`, so authoring either on any other surface
  was silently dead config — the document was dropped and a plain request went out with none of
  it:

    ```ts
    // before: typechecked, and quietly sent {"hello":"world"} with no GraphQL at all
    stitch({
        method: 'POST',
        baseUrl,
        path: '/probe',
        document: 'query Me { me { id } }',
    });
    ```

    It is now a type error naming the offending field. `graphql()` and `Seam.graphql()` are
    unaffected — they select the surface themselves and require `document`. The generic spelling
    still works with the surface named: `stitch({ kind: graphqlSurface, document })`.

    This is CONTRACT.md P24 carve-out (b) applied — a flat group must make its dead combinations
    unrepresentable — using the same `ConfigError` brand as the `wire.multipart` guard, so the
    error names the field instead of collapsing the config to `never`.

    **Known limit,** shared with the `wire.multipart` guard: the check reads the config literal,
    not the composed result, so a surface inherited through `extends` is invisible to it.
    `stitch({ extends: [gqlBase], document })` is rejected even though `gqlBase` supplies `kind`
    — spell the surface on the layer carrying the document, or use `graphql()`. Pinned as a tsd
    expectation so it is a decision on record, not a surprise.

    `graphqlSurface`'s exported type pins `id` to its `'graphql'` literal rather than widening to
    `Surface`'s `string`, which is what makes the surface visible to the guard.

- **BREAKING — every wire-format field moves into one `wire` envelope.** `bodyType`,
  `responseType`, `arrayFormat`, and `multipart` were four flat top-level slots describing one
  category, so they fold into a named envelope (CONTRACT.md P24):

    ```ts
    // before                          // after
    bodyType: 'form',                  wire: { body: 'form' },
    responseType: 'blob',              wire: { response: 'blob' },
    arrayFormat: 'repeat',             wire: { array: 'repeat' },
    bodyType: 'multipart',             wire: { body: 'multipart', multipart: 'dot' },
    multipart: 'dot',
    ```

    The envelope groups by **category**, not by request/response phase — every member is a
    wire-format choice, so the name is exhaustive over its contents. A `request`/`response`
    split could not be: `request` would hold two of the ~15 request-shaping slots while
    `headers`, `method`, and `body` stayed outside. Category grouping is also what lets
    `wire.array` sit truthfully in one place, since it governs the query string **and** a form
    body alike, and no body-scoped container could say that.

    No field dominates, so there is no scalar shorthand — `wire` is always the object form,
    like `input` (P14), and the opaque `wire: {}` is rejected (P20). `wire.multipart` keeps its
    own scalar shorthand one level down: `multipart: 'dot'` ≡ `{ nesting: 'dot' }` (P12).

    `AdapterRequest` is **unchanged** — it keeps flat `bodyType` / `responseType` /
    `arrayFormat` / `multipart`, and the engine converts when it builds the request. That is
    deliberate: `responseType` is the XHR/fetch spelling at the transport boundary, and P22
    says to follow the standard that governs each layer and convert at the edge. Custom
    adapters need no changes.

    **Migration:** a stale `bodyType:` / `responseType:` / `arrayFormat:` at a call site is a
    compile error naming the key, so `tsc` finds every one. That was not true when this entry
    was first written — `stitch`'s `const C extends Partial<StitchConfig>` generic captures the
    argument type, which suppressed excess-property checking, so the field was silently ignored
    and the body fell back to JSON. The `NoUnknownConfigKeys` guard (see **Fixed**) closed that
    gap; grepping for the old spellings is no longer necessary.

- **`wire.multipart` now requires `wire.body: 'multipart'` at compile time.** The slot is read
  only on a multipart body, so pairing it with `'json'`/`'form'` — or with no body encoding at
  all — was silently inert config that typechecked. It is now a type error naming the offending
  field, on `stitch`, `graphql`, `Seam.stitch`, and `Seam.graphql`.

- **`@stitchapi/shell` omits the whole `wire` envelope from `ShellOptions`.** A subprocess has no
  HTTP wire format: its `body` is argv rather than an encoded payload, and how stdout becomes a
  value is spelled `decode`. The surface already omitted the flat `responseType` for that reason,
  so it omits the envelope that field moved into — dropped whole rather than by its `response`
  member, since filtering one member would leave the other three inherited, typechecking and
  doing nothing. `shell({ wire: … })` is now a type error.

- **BREAKING — `wire.body` on a `graphql` stitch is now a compile error.** The `graphql`
  surface builds its own request body — a JSON `{ query, variables, operationName? }`
  envelope — so a `wire.body` authored alongside it was never read:
  `graphql({ …, wire: { body: 'multipart' } })` typechecked and silently sent JSON. A surface
  owns its shaping (ADR 0005 Decision 1), so the field is not a knob there, and it now says so
  at the authoring site rather than discarding the value:

    ```ts
    graphql({ baseUrl, document, wire: { body: 'multipart' } });
    //                                   ^ the `graphql` surface always sends a JSON
    //                                     `{ query, variables }` body — `wire.body` is ignored
    ```

    The guard binds every surface that authors a graphql stitch — `graphql()`,
    `graphql.bind(seam).stitch`, `seam.graphql()`, and `stitch({ kind: graphqlSurface })`
    (both the inferring and the fallback overload, or a rejected config would fall through
    to the loose one and typecheck after all). It also makes `wire.multipart` unreachable on
    graphql for free: `MultipartOnlyOnMultipartBody` already requires `wire.body: 'multipart'`
    before `wire.multipart` is legal, and that is exactly the spelling this rejects. The
    sibling slots stay legal — `wire.response` and `wire.array` are not body encodings.

    Like the other config guards, it reads the **composed** config (`Layers`), so a surface
    inherited through `extends` counts: `stitch({ extends: [gqlBase], wire: { body: 'form' } })`
    is rejected when `gqlBase` supplies `kind`. Note the polarity, which is the reverse of the
    sibling guards: finding the surface makes a config illegal rather than legal, so the
    existential scan can fail CLOSED here — a config that inherits graphql and then overrides
    `kind` back to a non-graphql surface is rejected despite its `wire.body` being live. That is
    a perverse config with an obvious workaround, and distinguishing it would need the last-wins
    resolution the existential scan exists to avoid; it is pinned as a tsd expectation so the
    tradeoff is on record.

    **Migration:** delete the field — there is no replacement and nothing to preserve, because
    it never did anything. No runtime behaviour changed: the surface sent a JSON body before
    and still does, so only configs that were already inert stop compiling. Breaking solely in
    the sense that a build which previously passed can now fail.

- **BREAKING — `method` / `wire.response` on a `download` stitch, and `method` / `wire.body`
  on an `llm` stitch, are now compile errors.** The same sweep, applied to the other two
  surfaces whose `buildRequest` overwrites a caller-authorable field.
  `downloadSurface.buildRequest` hardcodes `method: 'GET'` and a blob response; the live `llm`
  surface hardcodes `method: 'POST'` and a JSON body. All four were silently discarded:

    ```ts
    download({ url, method: 'POST' });
    //              ^ the `download` surface always issues a GET — `method` is ignored
    llm({ provider, model, wire: { body: 'form' } });
    //                             ^ the `llm` surface always sends a JSON body built by the
    //                               provider — `wire.body` is ignored
    ```

    For `download` the guard binds `download()`, `download.stitch`, `download.bind(…).stitch`,
    and `stitch({ kind: downloadSurface })` on both overloads. For `llm` it binds `llm()`,
    `llm.stitch`, and `llm.bind(…).stitch` — but deliberately **not**
    `stitch({ kind: llmSurface })`: the exported `llmSurface` is only the redaction identity
    and carries no `buildRequest`, so `method` really is honoured on that path.

    Note that these guards read the **authoring** spelling. `AdapterRequest` still carries flat
    `responseType` / `bodyType`, and that is exactly what both `buildRequest` implementations
    set — the guards close the config surface above them, not the transport contract below.

    Like the other config guards, these read the **composed** config (`Layers`), so an `extends`
    fragment that selects the download surface is seen and the same rejections apply through it.
    `RequestShapeFixedByDownload` shares `WireBodyFixedByGraphql`'s inhibitor polarity described
    above, and so its fail-CLOSED case too: inheriting the download surface then overriding `kind`
    away from it still rejects. Same tradeoff, same reasoning, also pinned in tsd.

    **Migration:** delete the field. As with graphql, no runtime behaviour changed — only
    configs that were already inert stop compiling. If you were reaching for
    `download({ method: 'POST' })` to download the result of a POST, that request is a plain
    `stitch({ method: 'POST', wire: { response: 'blob' } })`; the only thing it gives up is the
    `Content-Disposition` filename parsing.

- **BREAKING — `kind` on a `download()` preset stitch is now a compile error.** The last field
  in the same class, and the one the sweep above left behind. Both preset paths build their
  config as `{ ...config, kind: downloadSurface }` — spreading the caller's `kind` in, then
  overwriting it on the next line — so authoring one selected nothing:

    ```ts
    download({ url, kind: graphqlSurface });
    //              ^ the `download` preset always selects the download surface — `kind` is
    //                ignored. Before: compiled, and quietly returned a DOWNLOAD stitch.
    ```

    The guard binds `download()`, `download.stitch`, and `download.bind(…).stitch`, and
    deliberately **not** `stitch({ kind: downloadSurface })` — on the generic path `kind` is not
    dead config, it is the only thing selecting the surface, so guarding it there would reject
    correct code. That is why this is a separate `NoKindOnDownload` rather than a third arm of
    the `method` / `wire.response` guard, which the generic path shares.

    The redundant `kind: downloadSurface` is rejected on the preset too, for the same reason
    `method: 'GET'` is: the slot is never read, and letting through the exact value the preset
    forces would imply that it is.

    This closes on `download` the hole `llm` never had — `LlmOptions` is
    `Partial<Omit<StitchConfig, 'kind'>>`, and that structural spelling works there only because
    `llm()`'s parameter is non-generic, so excess-property checking catches a stray `kind`. The
    preset captures a `const C` to infer its call argument from `config.input`, and a generic
    constraint does no excess-property checking (the same migration gotcha the `wire` envelope
    documents above), so `Omit` would be satisfied by a config carrying the extra key. Hence a
    `ConfigError` guard here and a structural `Omit` there, for one rule.

    Reads the **composed** config like its siblings, and fails **open**: `kind` is the offending
    slot rather than an enabler here, so a layer the flattener cannot see costs a missed
    rejection, never a false one. A `kind` supplied only through an `extends` fragment still
    compiles; the literal spelling errors precisely. Pinned as tsd expectations.

    **Migration:** delete the field. No runtime behaviour changed — the stitch was already a
    download. To actually get another surface, use a plain `stitch({ kind })`.

- **BREAKING CHANGE: a multipart `type` no longer makes a value a file part.**
  ([#701](https://github.com/rejifald/StitchAPI/issues/701)) `isFileWrapper` accepted any object
  carrying a `type` key, so a domain object like `{ value: 100, type: 'refund' }` was encoded as a
  tiny Blob and its **siblings silently dropped** — a `200` with the money fields gone. A wrapper is
  now a file only when `value` is binary (Blob/File/Uint8Array/Buffer/ArrayBuffer) or an explicit
  `filename` names the part; `type` still sets a file part's content type, it just no longer creates
  one. **Migration:** a `{ value, type }` part whose `value` is not one of those binary types needs a
  `filename`, or pass `new Blob([value], { type })`.

### Fixed

- **`stitchapi/postmessage` — several same-origin frames on one page no longer hear each other.**
  A page that renders many frames of ONE origin with a `channel.window` per frame — a gallery of
  preview tiles, each a `blob:` document (which inherits its creator's origin) or a page off one
  CDN host — handed every frame's messages to every channel. Every window channel listens on the
  page's single global `'message'` event, and the gate checked the origin alone, which cannot tell
  same-origin frames apart. So tiles resized on each other's `content-height` and went ready on
  each other's `ready`; a responder answered requests its frame never sent and posted the answer
  to its own frame; and a frame's own channel accepted a sibling frame's message as if the host
  had sent it. Reproduced in Chromium against `1.0.0-rc.5` and against `main` before the fix.

    The fix is the peer binding described under **Security** below: a window channel accepts a
    message only when `event.source` IS its `target`, on top of the origin gate, in both
    directions (`iframe.contentWindow` on the host side, `window.parent` in the frame). Three
    properties of it are worth knowing if you depend on it:

    - **Navigation and reload keep the binding.** They keep the frame's `WindowProxy`, so a channel
      survives a reloaded document or a re-minted `blob:` `src` with no re-subscription. The origin
      gate still matters beside it: a frame navigated to a foreign origin keeps the same
      `WindowProxy`, and only the origin drops it.
    - **A remount does not.** A new `<iframe>` element is a new window. A `Window` passed directly
      stays bound to the discarded one; a thunk (`target: () => frame.contentWindow!`) is resolved
      on every post and every inbound message, so it follows the new element.
    - **A thunk that resolves to nothing accepts nothing.** `ref.current?.contentWindow` is
      `undefined` before mount, and a detached iframe's `contentWindow` is `null`. The check as
      first written, `source !== peer`, let a `null` source equal a `null` peer and deliver. It now
      drops the message whenever the target resolves to `null` or `undefined`. This is hardening
      rather than a demonstrated exploit: Chromium delivered no `null`-source window message in
      probing.

    `OriginOptions.from` is re-documented to match: it widens the **origins** accepted from
    `target` (a popup that finishes a sign-in hop on another origin), never the set of windows.
    The binding is now proven in a real browser as well as in the node suite
    (`packages/core/test/browser`, run with `pnpm --filter stitchapi test:browser` and in CI's `e2e`
    job), because the property it rests on, `WindowProxy` identity, is exactly what a node fake can
    only assume.

    **Upgrading from `1.0.0-rc.5`, `rc.6` or `rc.7`:** the window builder is also renamed in this
    release. `windowChannel({ target, targetOrigin, allowedOrigins })` is now
    `channel.window({ target, origins })` (the `channel` namespace entry under **Changed**). A
    jsdom-based test of a window channel now receives nothing (the migration notes under
    **Security**).

- **`@stitchapi/express` and `@stitchapi/fastify`: a mid-stream throw now ends the SSE response with
  an `event: error` frame instead of ending it silently.**
  ([CONTRACT.md P16](docs/CONTRACT.md#p16--cross-surface--cross-package-parity)) Both
  `streamStitchSse` helpers handled a surfaced `error` **event** and nothing else. An upstream
  generator that _threw_ mid-stream — the ordinary shape of a transport fault reaching a
  `.stream()` consumer — fell past the `while` loop into the `finally`, which closed the iterator
  and called `res.end()`. The client therefore saw a clean, complete stream: no error frame, no way
  to tell a finished response from a failed one. The throw then escaped the helper, rejecting the
  promise out of the route handler, where Express's and Fastify's own error paths can no longer do
  anything useful — the response is already ended and the socket hijacked.

    Both now carry the `catch` arm their peers already had: `error.observe?.(err)` fires, and while
    the connection is still live a named `event: error` frame is written — the generic
    `DEFAULT_ERROR_DATA` token by default, or `error.data(toErrorEvent(err))` on opt-in — before the
    existing `finally` ends the response. `@stitchapi/hono`, `@stitchapi/elysia`, `@stitchapi/nest`
    and `@stitchapi/next` were already doing this; express and fastify were the two gaps, and the
    frame they now write is byte-identical to the peers'.

    The secure-by-default rule is preserved end to end: the raw message is still withheld from the
    client unless `error.data` opts in, so a `getaddrinfo ENOTFOUND …` does not become a topology
    disclosure, while `error.observe` sees the real failure server-side. `observe` fires even when
    the client has already disconnected (only the frame write is gated on a live connection), so a
    failure that races a disconnect is still logged.

- **`@stitchapi/nest`: an anonymous request under `forFeatureScoped` falls back to the unbound base
  seam instead of being bound to a made-up id.**
  ([CONTRACT.md P16](docs/CONTRACT.md#p16--cross-surface--cross-package-parity))
  `StitchScopedFeatureOptions.principal` was typed `(req: any) => string`, so there was no way to
  say "this request has no principal" — the README's own example papered over it with
  `req.user?.tenantId ?? 'anonymous'`, which does not describe an anonymous caller so much as bind
  every anonymous caller to one shared synthetic tenant, pooling their sessions and tokens together.

    `principal` is now `(req: any) => string | undefined` and the request-scoped factory branches:

    ```ts
    const id = opts.principal(req);
    return id !== undefined ? base.as(id) : base;
    ```

    That is the fallback `@stitchapi/express`'s middleware and `@stitchapi/fastify`'s `onRequest`
    hook already document, so the anonymous path now reads identically on every host. A widening of
    a callback's return type, so an existing `(req) => string` resolver still typechecks and still
    behaves exactly as before. The JSDoc on the member and on `forFeatureScoped`, the inline factory
    comment, and the README example are rewritten to match, the last with a paragraph on the
    fallback.

- **`@stitchapi/redis`'s README no longer claims concurrency limits stay in-process.** It read
  "**Concurrency limits stay in-process** (a shared store distributes the rate budget, not the
  concurrency semaphore)", which
  [ADR 0025](docs/adr/0025-fleet-wide-concurrency-by-lease.md) made false in this same cycle: all
  three bundled adapters implement the driver's `lease` / `release` pair (a Lua-scripted sorted-set
  semaphore) and `redisStore` forwards it, so `concurrency: 10` over a redis store means ten calls
  in flight across the whole fleet rather than ten per worker. The sentence is corrected; the
  sustained-overload caveat about window edges, which is about the rate budget and is still true, is
  unchanged.

- **`@stitchapi/download`'s aggregate ETA tracks recent throughput, not the batch's lifetime
  average.** ([#456](https://github.com/rejifald/StitchAPI/issues/456)) `BatchProgress.ratePerSec`
  was `loaded / (now - firstByte)` — one average over everything the batch had ever done — and
  `eta` divided the remaining bytes by it. That answers "how fast has this batch gone overall?",
  which is not the question an ETA asks. A dead first minute stayed in the denominator forever, so
  the ETA kept reading minutes-too-long while every item was streaming at full speed; a fast first
  second did the same in reverse, holding out a rosy ETA long after the transfer had stalled.

    Each `snapshot()` now takes a reading — bytes delivered since the previous reading, over the
    time between them — and folds it into an exponentially-decayed average with a two-second
    half-life, so the rate forgets the distant past and `eta` becomes a projection of how the batch
    is moving _now_. The decay is a function of elapsed time rather than of how many readings were
    taken, which means an extra `snapshot()` call cannot skew the number and a burst of small
    chunks weighs exactly what the interval it covers is worth. Dropping an item still discards its
    partial bytes from `loaded`, and the rate baseline drops with them, so a cancelled sibling's
    byte cliff is never mistaken for the healthy siblings going backwards.

    No new option: the half-life is an internal constant. Time still comes from the injected
    `clock`, so the whole thing is driven by `manualClock()` with zero wall-clock. The aggregate
    `total` under-counting while items are still queued (sizes are unknown until an item starts) is
    a separate matter, tracked in
    [#461](https://github.com/rejifald/StitchAPI/issues/461).

- **An aborted stream no longer risks delivering one buffered delta too many.** The only thing
  that stopped `delta` delivery after a caller's `ctl.abort()` was the transport's own body read
  throwing `AbortError` — and under load, the next chunk is often already decoded off the wire
  before that abort reaches the transport, so a second `delta` event could still land after the
  caller had already cancelled. `runStreaming`'s per-chunk loop now checks the caller's `signal` at
  the very top, before the resume-token bookkeeping and before the chunk reaches either the
  awaited result or `.stream()`, and throws the caller's own abort reason the instant it finds the
  signal aborted — deterministically, instead of racing the transport for it. The throw flows
  through the existing mid-stream-error handling unchanged, so the outcome is exactly what it
  always was (`error` + `done: { ok: false }`); only the race is gone. A resumable stream
  (`sse.reconnect`) that drops this way is no longer reconnected either — the reconnect predicate
  now refuses an aborted signal outright, so cancelling a stream never reopens a connection the
  caller just asked to stop.

    The signal is checked **twice** per chunk, and the second check is not redundant: with an
    `output` contract set, validation is an `await` sitting between the loop-entry check and the
    point the chunk reaches `chunks`/`.stream()`, so an abort landing during that await would
    otherwise still deliver it — the same defect displaced by one await, reachable by any streaming
    stitch with an output schema. Review caught that after the first guard was written; both windows
    are now closed and each has a regression test that fails without its own guard.

- **A transport failure reaches the caller as a `StitchError` carrying the original on `.cause`.**
  ([#450](https://github.com/rejifald/StitchAPI/issues/450)) A socket reset, a DNS failure or an
  abort surfaced as whatever the transport happened to throw, so the awaited and `.safe()` paths
  handed back an error whose shape the engine never promised — and the undici `code` that says
  _which_ failure it was (`UND_ERR_SOCKET`, `ECONNRESET`, …) came with it or not depending on the
  adapter. Both paths now return a `StitchError` whose `cause` is the live transport error, so
  `err.cause` (and its `.code`) tells a socket reset from a generic "fetch failed". `cause` is
  non-enumerable, so it never serialises into a trace sink. An error the engine minted itself is
  still re-surfaced unchanged.

- **`stitchapi/download` refuses a partial or unresolved response instead of handing back a
  truncated file.** A buffered download resolves to a whole Blob, but only `200` and `204`
  definitionally carry a whole entity. A `206 Partial Content` — which `download` never asks for,
  since it sends no `Range` header — was accepted and returned as if it were the complete file, so
  a range-serving proxy or a resumed-and-mismatched cache silently truncated the download. A `3xx`
  the adapter could not resolve (hop cap reached, or no `Location`) became an empty Blob. Both now
  fail with the status in the message; `verdict.accept` is the documented way back in for a caller
  who genuinely wants one.

- **A cancelled call surfaces the caller's own abort reason, and is never reported as a retry.**
  ([#705](https://github.com/rejifald/StitchAPI/issues/705)) With a `retry` block configured, an
  abort that landed while the call was parked in a backoff sleep came back as a generic
  `Error('aborted')`: the same stitch, cancelled the same way, answered `user navigated away`
  without `retry` and `aborted` with it. The backoff `sleep` minted its own error rather than
  preferring the signal's `reason`.

    The same cancellation also read as a **retry**. The attempt-loop catch emitted a
    `progress: 'retry'` event and fired the `onRetry` hook before dying in the backoff — a phantom
    attempt, reported to every trace consumer, for a call the user deliberately cancelled. The catch
    now rethrows as soon as the caller's signal is aborted: no `retry` event, no `onRetry`, no
    backoff. `onError` still fires, because that attempt did end.

    "Which error does an abort surface?" now has one spelling — `abortReason` in `util.ts`, shared
    by `sleep`, the engine's abort paths and `withTimeout`'s signal link, replacing three hand-copies
    of which one had already drifted. The mocking kit follows the same rule, so the behaviour is
    observable under injected clocks: `manualClock.sleep` and `mockAdapter` reject with the signal's
    reason exactly as `systemClock.sleep` and real `fetch` do.

    **Timeouts are untouched** — the guard keys on the caller's own signal, so a per-attempt or
    total timeout still retries as before. The other two findings in
    [#705](https://github.com/rejifald/StitchAPI/issues/705) — an abort counting as a circuit
    failure even when it sent no request, and the coalescer's unreachable cancel path — are
    unchanged and remain open.

- **Breaking out of a `.stream()` loop cancels the response body instead of leaking the socket.**
  ([#686](https://github.com/rejifald/StitchAPI/issues/686)) The `'bytes'` (default) and `'json'`
  decoders released the reader lock without cancelling, so an abandoned stream stayed open and the
  vendor kept writing into it. Both now tear down on every exit path, as `'lines'`/`'ndjson'` did.
- **`@stitchapi/openapi` refuses to overwrite a file it did not generate.**
  ([#694](https://github.com/rejifald/StitchAPI/issues/694)) A re-run wrote every emitted file
  unconditionally at exit `0`, so `--out <a directory you already own>` silently discarded
  hand-written edits. It now reads back the previous run's `.stitch-gen.json` and refuses to touch
  anything that manifest does not claim — naming the files, exiting non-zero — with `--force` to opt
  in. That manifest also records the validator tier actually **emitted**, not the one requested.
- **`axiosAdapter(axios)` — the adapter's own documented snippet — now typechecks against real
  axios.** ([#708](https://github.com/rejifald/StitchAPI/issues/708)) `AxiosLikeConfig.responseType`
  was `string`, which axios types as its narrower `ResponseType` union, so passing `axios` (or
  `axios.create()`) failed with `TS2345` under `exactOptionalPropertyTypes`. The type-level test
  missed it by casting a client through `AxiosLike`; it now asserts against real `axios` types.
- **`axiosAdapter` now reports a response `url`.**
  ([#708](https://github.com/rejifald/StitchAPI/issues/708)) The axios path returned only
  `{ status, headers, body }` where `fetchAdapter` returns four keys, so `AdapterResult.url` was
  always absent on this transport — and with it `StitchError.url`, which was permanently `undefined`
  for every axios caller, and the `download` filename fallback (ADR 0005 Decision 8), which had
  nothing to read. Both failed silently. It now reports the url axios dispatched (`response.config.url`,
  falling back to the request url). Note the semantics differ from `fetch` by transport: axios hands
  back no final url, so a followed redirect makes this the REQUEST url rather than the url the
  response actually came from — documented on `AdapterResult.url`, and strictly better than
  reporting nothing.
- **A truncated LLM completion is no longer a silent success.** ([#699](https://github.com/rejifald/StitchAPI/issues/699))
  `finishReason` was lifted by both provider mappings and read by nothing, so a completion cut short
  at the token cap resolved `ok: true` with `findings: []`. It now sets a normalised `truncated` on
  `LlmResult` and emits a `warn` drift finding — non-fatal; failing the call is a follow-up.
- **An accepted non-2xx no longer becomes a cached absence.**
  ([#704](https://github.com/rejifald/StitchAPI/issues/704)) The store gate was `out.ok` alone, so
  `verdict: { accept: [404] }` cached the absence behind the `404` — masking a record created after
  it for the whole TTL, and (a hit replays without re-running `interpret`/`verdict`) letting that
  entry reach a reader whose own verdict rejects the status. The gate is now accept-blind (`< 400`),
  so only a status every reader counts as a success on its own merits is stored.

- **Adding `cache: { ttl }` no longer turns a handled vendor failure into a process exit.**
  ([#670](https://github.com/rejifald/StitchAPI/issues/670)) A cached stitch whose vendor returned
  `503` emitted an **unhandled promise rejection**, which under Node's default
  `--unhandled-rejections=throw` terminates the process — on a failure the caller had handled
  correctly, with `.safe()` returning an honest `ok: false`. The same failure with no `cache` block
  produced none.

    The coalescer's leader rejects one shared promise to release its waiters. With no concurrent
    caller there are no waiters, so nothing ever attached a handler and the rejection went
    unobserved. That made the bug **invisible in the shape a test takes and fatal in the shape
    production has**: a test exercises coalescing with a concurrent burst, and a follower's `await`
    catches the rejection by accident; a webhook backlog or retry drain arrives staggered, where
    every call is its own leader. Measured against a failing vendor, 20 staggered calls produced 20
    unhandled rejections; the same 20 as a burst produced none.

    The shared promise now carries a terminal no-op handler from the moment it is created, so being
    unobserved is never fatal. **A follower still receives the leader's failure unchanged** — same
    tick, same error identity — because the handler is attached to a derived promise and discarded;
    only the coalescer's own liability is retired. Failure is still not _shared_ (a follower re-runs
    independently, as before); [#653](https://github.com/rejifald/StitchAPI/issues/653) tracks
    whether it should be, and this leaves that channel intact for it.

- **`@stitchapi/aws-sigv4` stamps `x-amz-date` from the injected clock, so SigV4 is testable on
  virtual time.** ([#658](https://github.com/rejifald/StitchAPI/issues/658)) The signer called
  `amzDateOf(new Date())`, so 600 **virtual** seconds moved the shipped stamp **0** seconds and a
  default `manualClock()` (which starts at epoch `0`) produced a real-time stamp regardless. Every
  test that wanted to assert anything about signing time — skew handling, a signature's age across a
  throttle wait — had to inject its own clock-reading signer to measure it.

    [#664](https://github.com/rejifald/StitchAPI/pull/664) put the stitch's `clock` on `AuthContext`
    for `oauth2`; this is the companion package taking the same seam. The signing timestamp is
    control-flow time by ADR 0010's own definition — `x-amz-date` is inside the string-to-sign, and
    AWS refuses a stamp more than ~5 minutes out with `RequestTimeTooSkewed` — so it belongs on the
    clock that already drives retry, throttle, timeout, circuit and token freshness. It reads it
    through the identical `ctx.clock?.now() ?? Date.now()` fallback core's `auth.ts` uses, so a
    hand-built `AuthContext` in a custom strategy's unit test still type-checks.

    **Nothing changes on the wire.** The engine threads `systemClock` unless a clock was injected,
    and `systemClock.now()` _is_ `Date.now()` — pinned by a test that signs a request on the wall
    clock, reads back the instant it stamped, re-signs on a clock pinned to that instant, and
    asserts the `Authorization` header is byte-identical. Payload hashing and the `signBody`
    branches are untouched. The mocking guide's clock map moves the SigV4 row from wall-clock to
    **virtual** accordingly.

- **OAuth2 token expiry rides the injected clock, so "does my client refresh before expiry?" is
  finally a test you can write.** ([#650](https://github.com/rejifald/StitchAPI/issues/650))
  `oauth2` decided token freshness on the module-global wall clock, so 600,000 **virtual** ms past a
  60s `expires_in` refetched nothing. The test people actually want to write — advance past the
  expiry, assert the second token fetch — passed while asserting nothing, because the cached token
  was still fresh by a clock the test could not move.

    [ADR 0010](docs/adr/0010-injectable-clock.md) had already scoped this correctly — the clock owns
    **control-flow** time — and token freshness is control flow: it decides whether the next call
    fetches. It was simply out of reach. `auth.ts` contained zero occurrences of `clock` and
    `AuthContext` carried none, so this was never one line pointing at the wrong function; the seam
    did not extend that far.

    `AuthContext` now carries the stitch's resolved `clock`, threaded by the engine from the same
    place `Runtime.clock` comes from — the fifth injectable arriving the way `store`, `vault`,
    `principal` and `run` already do. Both halves of the freshness math (`expiresAt` at fetch time,
    and the `refresh.skew` window at read time) read it. **Nothing changes under the default
    `systemClock`**, which is ADR 0010's own guarantee; the capability activates only when a clock is
    injected. The field is optional, so a hand-built `AuthContext` in a custom strategy's unit test
    still type-checks and falls back to the wall clock.

    The mocking guide now carries the full map of which time-driven features `manualClock` drives and
    which read wall-clock, because ADR 0010 §4 and a `types.ts` JSDoc are not where someone writing a
    test looks. **`timeout.total`, event `at`/`done.ms` and store/cache TTL remain deliberately
    wall-clock** — decisions, not gaps — and are now documented as such where testers will find them.

- **`stubStitch(...).safe()` no longer throws when the stub's impl throws synchronously.**
  ([#650](https://github.com/rejifald/StitchAPI/issues/650)) `.safe()` is the never-throws accessor —
  that is the entire reason it exists — and a synchronous `throw` inside a function impl escaped it,
  while the async twin (`() => Promise.reject(e)`) correctly resolved `{ ok: false }` and the **real**
  stitch reported an adapter's synchronous throw as `ok: false`. The stub was the only one of the
  three that threw.

    `resolve()` evaluated `impl(input)` as an **argument** to `Promise.resolve`, so the throw escaped
    before there was a chain to catch it. It is now an `async` function, whose body turns the throw
    into a rejection. `.unwrap()` and the awaited call result are fixed by the same change;
    `.stream()` was never affected (an async generator already caught it).

- **`mockAdapter` honours an aborted signal on every route, not just delayed ones.**
  ([#650](https://github.com/rejifald/StitchAPI/issues/650)) `verifyAdapterContract(mockAdapter(…))`
  passed 8 of 9 rules and failed **"abort: a pre-aborted signal rejects"** — the mock answered a
  cancelled request. `req.signal` was consulted only inside the `delay` branch, so any route without
  a `delay` ignored a signal every real transport honours, and a cancellation test written against a
  delay-less route asserted the **opposite** of production behaviour.

    The signal is now checked before anything else happens. Nothing was sent, so a pre-aborted
    request records no spy entry and consumes no slot of a route's response sequence — `callCount()`
    keeps meaning "requests that reached the wire", which is what a cancellation test asserts on.

- **BREAKING — an `input` schema now SHAPES the request, not just gates it.**
  ([#648](https://github.com/rejifald/StitchAPI/issues/648)) `validateInput` awaited the validator,
  checked `r.ok`, threw on failure — and dropped `r.value` on the floor. Its return type was
  `Promise<void>`, so it structurally could not do otherwise, and the original **unparsed** input
  went to the transport. `validateOutput` had done the opposite since
  [ADR 0015](docs/adr/0015-schema-anchored-drift.md) — "on success returns the PARSED value —
  coerced, defaulted, stripped — so the result matches the declared contract" — which left the two
  halves of one feature behaving in opposite directions, and only the stripping half documented as
  doing so.

    Measured: a `query` validator that returned `{ limit: 10 }` still put
    `?tenant=globex&limit=10&include=internal_notes` on the wire, overwriting a `tenant=acme`
    pinned in the configured endpoint — and the vendor duly returned the other tenant's data.

    ```ts
    const getOrders = stitch({
        url: 'https://api.vendor.test/v1/orders?tenant=acme',
        input: { query: z.object({ limit: z.number() }) }, // strips by default
    });
    await getOrders({ query: { limit: 10, tenant: 'globex' } });
    // before: /v1/orders?tenant=globex&limit=10   after: /v1/orders?tenant=acme&limit=10
    ```

    Two properties compounded. A schema constrains **one slot**, so an undeclared slot is a full
    passthrough; and a pinned query pair is a **default**, not a pin (`{ ...predefined,
...input.query }`). The one mechanism a reader would reach for to close the second — declare a
    strict schema — silently did nothing, because stripping unknown keys is the DEFAULT in Zod,
    Valibot and ArkType alike. It bit hardest on the MCP surface, where `run_stitch` forwards a
    **model's** argument object, but nothing about it was MCP-specific.

    Every declared slot — `params`, `query`, `body`, `headers`, and GraphQL `variables` — now
    contributes its parsed value to the request, its cache key, and the events that echo it. The
    parsed values land in a **copy**, so the object a caller passed is never rewritten.

    **What did NOT change.** A slot with no schema stays the full passthrough it has always been:
    this filters, it does not lock down. And the graphql surface's `input.variables ?? input.body`
    fallback is intact — an absent optional slot parses to `undefined`, which is nullish.

    Migration — **a declared slot now sends only what its schema returns.** If a call relied on
    extra keys riding along beside a declared schema, name them in the schema, or use a passthrough
    shape (`z.object({…}).loose()` in Zod 4, `.passthrough()` in Zod 3) to keep the old behaviour
    for that slot. Coercions and defaults a schema declares now reach the wire, where they were
    previously computed and discarded.

- **`decode: 'json'` no longer buffers the array it is streaming.**
  ([#659](https://github.com/rejifald/StitchAPI/issues/659)) Streaming a top-level JSON array
  retained the **whole array text** — 19.48 MB held for a 21.5 MB body (0.90× the wire), growing
  linearly with the response — and then tripped the decoder's own 8 MB `stream.buffer.chars`
  default mid-stream. A 60,000-row array delivered **37,288 rows and then an `error` /
  `done(ok: false)`**, which a loop matching only `delta` never sees, under a message —
  _"a malformed or never-closing value was streamed"_ — that blamed the vendor for a
  perfectly well-formed body. Scanning was superlinear too: 43× the time for 10× the rows.

    **Emission was never the problem.** One delta per top-level element, correct under `,` `]` `}`
    inside string values, escaped quotes, embedded newlines, pretty-printed multi-line records, deep
    nesting and 1-character chunk boundaries — all of it already right, and now pinned by a test that
    feeds hard records **one byte per chunk** while compaction runs on every read.

    The window was. `compact()` floors on the start of the value in flight, and a top-level array
    recorded its opening `[` as that start and held it until the closing `]` — so for the array's
    whole lifetime the floor was byte zero and `compact()` was a no-op. But an array is **never
    emitted as a value**; only its elements are (`[{…},{…}]` is one delta per element, by design).
    It therefore needs no start recorded at all, and now records none: `elementStart` alone floors
    the window while an element is mid-flight, and between elements the floor is the scan cursor —
    exactly how the concatenated-value form (`{…}{…}`, the other shape this decoder accepts) has
    always released. The two shapes now measure alike: **0.11 MB flat for 100,000 rows either way**,
    against 19.48 MB for the array before, with time linear in the rows.

    **The cap keeps its teeth**, and its meaning sharpens: it bounds one **value**, so an array is
    now capped by its largest _element_ rather than by its _length_. A single element still in
    progress across reads still floors the window and still trips the cap — which is the case the
    cap exists for. Nothing about the public API changes; a stream that used to die at 8 MB now
    finishes, in bounded memory.

- **An unusable `backoff` throws at construction instead of vanishing.**
  ([#651](https://github.com/rejifald/StitchAPI/issues/651) §3) `backoff` takes a curve or the
  `{ curve, base, max }` envelope — never a function — so `backoff: () => 6000` is correctly a type
  error. Casting past it (which people do when they believe a feature exists) constructed clean and
  then did **nothing**: the function was never invoked, and the waits fell back to the default curve
  on the default 100ms base. Measured gaps of `100, 200`ms where the config asked for 6000, with no
  throw, no event, and nothing in the trace that reads as wrong.

    `expandShorthand` folds the bare form of the slot into `{ curve }` (P12), so every value a cast
    can let through — a function, a bare `6000`, a misremembered `'exponential'` — lands on `curve`,
    where `backoffDelay` matched neither `'fixed'` nor `'expo-jitter'` and fell through to the plain
    `expo` branch. It now throws `bad backoff` from `stitch()`, mirroring the
    `bad rate: …` an unparseable `throttle.rate` has thrown at construction since
    [#618](https://github.com/rejifald/StitchAPI/pull/618). Silently degrading a resilience policy is
    the one place a fallback is worse than a crash, and this one degraded in the **permissive**
    direction — a shorter wait than asked for, which is the half that hurts.

    The check sits at the fold itself, on the value it just produced, so one comparison over the
    dominant field covers every authoring form and names the offending **fragment** rather than the
    merged result. A `backoff` that sets `base`/`max` and no curve keeps the `expo-jitter` default,
    and all three curve names are unaffected in either spelling. **Not a semver break in practice**: only a value `tsc` already
    rejected can reach the throw, and its previous behaviour was to ignore what you wrote.

- **A `bigint` path parameter no longer vanishes from the URL.** `stitch({ path: '/v1/things/{id}' })`
  called with `{ params: { id: 1234567890123456789n } }` built `https://api.test/v1/things/` — the id
  simply gone, no error, no event, no drift finding. A request meant for one item silently addressed
  the **collection**; against a `DELETE` that is a different operation than the one the caller wrote.

    `expandTemplateVar` branched on `string | number | boolean`, so a bigint matched none of the
    scalar arms and fell through to the object arm, where `Object.entries(1n)` is `[]` and nothing was
    emitted. It hit **every scalar position**, not just the plain `{id}` case measured above: `{/id}`
    dropped the whole path segment (`/v1{/id}` → `/v1`), and `{+id}`, `{#id}`, `{.id}`, `{;id}`,
    `{?id}` and the `{id:4}` prefix modifier all rendered empty. Composite values were never affected
    — `[1n, 2n]` and `{ a: 1n }` route through `String()`/`stringifyLeaf` — so a bigint inside a list
    expanded correctly while the same bigint on its own disappeared, and the query builder rendered
    `?since=1234567890123456789` for a value the path builder erased.

    **The type said the same thing twice.** Path-only vars inferred as `string | number`, so the value
    was rejected at the call site as well as dropped at runtime; fixing either half alone still left
    the caller stuck. The folded `params` slot is now `string | number | bigint`, which is what
    `expandPath` has always stringified. A key named by an `input.params` schema still answers to its
    schema — widening the path-only fold does not punch through a declared shape.

    This lands on the people who had already done the right thing: parsing a 64-bit id into a `BigInt`
    is the standard repair for JSON's double-precision rounding, and handing that repaired value back
    to a path parameter was the moment it disappeared.

- **`sse.reconnect` no longer replays a stream that already finished.** ([#640](https://github.com/rejifald/StitchAPI/issues/640))
  Measured against an OpenAI-shaped completion — `data: {…}` frames with no `id:`, terminated by
  `[DONE]` — `sse: { reconnect: true }` opened the body **4×**, delivered 24 deltas where 6 were
  sent, handed the consumer `ABCDEABCDEABCDEABCDE` instead of `ABCDE`, and still ended
  `done(ok: true)`. Against a real model API those are three billed completions nobody asked for.
  It is now 1 open, 6 deltas, `ABCDE`. Two independent defects composed:

    **Resumability was read off surface _capability_, before a single frame arrived.** The engine
    asked "does this surface expose `resumeToken`/`applyResume`", and `sseSurface` exposes both
    unconditionally — so an id-less body qualified as resumable. At reopen there was no token to
    replay, the `applyResume` guard was skipped, and the request went out with **no
    `Last-Event-ID`**: a request for the entire completion, not a resumption. Capability is now
    necessary but not sufficient; the reconnect decision tests the token the stream actually
    produced, since whether a body carries `id:` is a property of the body, not of the surface.

    **A clean close was treated as a drop.** `'closed'` and `'error'` shared one path, so a body
    that simply ran out spent the whole reconnect budget — which is why a stream that never failed
    was reopened at all, and why a well-behaved id-carrying feed also opened 4× and replayed its
    last id each time. A body that ends is now the stream _finishing_: it finalizes with what it
    collected. Only a transport failure mid-flight reconnects, which is what
    [the docs](https://stitchapi.dev/docs/reference/surfaces#resumable-sse--ssereconnect) always
    said this option did.

    `sse: true` is shorthand for `{ reconnect: true }`, so the shorthand carried both and is fixed
    by the same change. Genuine drops are untouched: a mid-flight failure on an id-carrying feed
    still reconnects and still sends `Last-Event-ID`, server `retry:` pacing still wins over the
    fallback delay, and a drop before any delta was delivered still reconnects — nothing has been
    handed over yet, so there is nothing to duplicate. The surfaces reference now states both
    requirements, which it never did: the feed must emit `id:`, and the body must have dropped.

- **An uncontended fleet-wide acquire no longer reports a phantom wait.** Under
  [ADR 0025](docs/adr/0025-fleet-wide-concurrency-by-lease.md) leases, `acquire` set
  `waited = clock.now() - blockStart` whenever that difference was non-zero — but `blockStart` is
  read before the `lease` call, which is a store round-trip. A grant on the **first** attempt
  blocked nobody, yet any round-trip that happened to straddle a millisecond reported `waited: 1`
  and fired a spurious `progress.throttled` event, telling an operator their limiter was pacing
  calls it never paced. The gate is now "did it have to poll" — `takeLease` reports whether it went
  round the loop — so store latency alone can never register, which is what the code's own comment
  ("not incidental store or scheduling time") always claimed. A genuine block still measures its
  real elapsed wait, unchanged.

    This also fixes a flaky test: `store.spec.ts`'s `expect(first.waited).toBe(0)` failed whenever
    the machine was slow enough, reliably under `--coverage` (it blocked CI on #632 twice). The new
    pin injects 5ms of store latency into an uncontended grant, so it fails deterministically
    against the old behaviour instead of once every few runs.

    It fixes a **second** flake in that file too, which #635 recorded as having a different root
    cause: the shared-rate-budget test failed ~1 run in 12 with `expected 2 to be 1` because the
    phantom wait also reaches the path where no `concurrency` is configured at all — `takeLease`
    no-ops there, but is still `async`, so the microtask hop alone could straddle a millisecond.
    The **unpaced** caller reported `waited: 1` and fired a `throttled` event beside the paced
    caller's 1000. Shared rate budgeting was never implicated: `reserve` grants the first caller
    `at`, so its `wait` is never positive. That path is now pinned deterministically too.

- **`Surface.resumeRetry` takes the canonical duration form too: its return widens to
  `number | string`.** The sibling of the `SurfaceOutcome.after` fix below, found by sweeping the
  surface under the new [P17](docs/CONTRACT.md#p17--one-canonical-duration-form)/[P25](docs/CONTRACT.md#p25--one-canonical-size-form)
  widening clause and its **R9** gate (see _Notes_). `resumeRetry` reads the server-suggested
  reconnect backoff off an emitted `delta`; it was raw ms only, and — like `after` before #609 — the
  value was read straight into the reconnect wait, so a token returned through a cast reached
  `setTimeout`, coerced to `NaN`, and fired immediately, collapsing the wait to ~0 with no error.
  It is now parsed by the shared `parseDuration`, and an unparseable token falls through to the
  configured `reconnect.delay` rather than to zero. Verified by reverting the parse with the tests
  in place: 6ms elapsed against a 110ms floor.

    Widening only, so per [P19](docs/CONTRACT.md#p19--the-alias-obligation-is-scoped-to-the-ga-channel)
    it is non-breaking and needs no alias — every existing surface returning raw ms is unaffected.

- **A store-backed throttle no longer bursts when a process joins mid-window.**
  ([ADR 0023](docs/adr/0023-a-rate-is-a-minimum-spacing.md) Decision 2) The
  distributed limiter schedules the Nth slot of a window at `windowStart + (N-1)·spacing`. A
  process starting partway through a window claims slots whose scheduled times have **already
  elapsed**, and each was granted the moment it was claimed — draining every elapsed slot in one
  tick. The burst scaled with the **window**, not the declared rate: `'2/s'` and `'120/m'` both
  declare a 500ms spacing, but the one-minute window left up to 119 elapsed slots to drain against
  one for `'2/s'`. Measured mid-window, `'120/m'` granted five concurrent calls at the same
  instant where `'2/s'` granted two.

    This is a cold start — a rolling deploy, an autoscaler adding a worker, a lambda — not the
    sustained-overload window edge `createStoreThrottle` already documented as approximate. The
    slot schedule is now a **floor** applied on top of the same per-key pacing cursor the
    in-process limiter keeps, so each grant is `max(now, cursor, slot)`: the shared counter still
    allocates slots across the fleet, while no single process grants two calls closer than
    `spacing`. A store-backed `'2/s'` and `'120/m'` now produce byte-identical grant sequences,
    matching the in-process limiter. No config changes; a throttle that was silently bursting
    starts pacing.

    **The bound is per-process, and that is the limit of what it buys a fleet.** A slot already in
    the past paces nobody, so while the stale prefix lasts only each worker's own cursor holds the
    line and N workers emit at N× the declared rate — what the cursor converts is the _shape_, from
    one worker draining every unclaimed slot into a single instant, to N calls per instant spread
    at `spacing`. Starting at a window boundary (or once the slots catch up) the fleet does pace on
    one shared budget. Both halves are pinned in `store.spec.ts`; closing the mid-window case needs
    the atomic GCRA cell `store.ts` names and defers, and the residue assertion is written to fail
    when it lands.

- **`throttle.rate: '0/s'` is rejected instead of parsing to "no limit at all".**
  ([ADR 0023](docs/adr/0023-a-rate-is-a-minimum-spacing.md), _Found while
  implementing_) `parseRate`'s count was `\d+`, so a zero count parsed and produced a spacing of `per / 0` =
  `Infinity`. Under an injected `Clock` that reads as "block everything" — which is what the test
  suite saw — but `setTimeout` clamps any delay past 2^31−1 to **1ms**, so on the system clock the
  second acquire was granted after ~1ms and the throttle was unlimited, announced only by a Node
  `TimeoutOverflowWarning` on every wait. A config that validated clean, tested as a hard stop,
  and shipped as no limit.

    The count is now `[1-9]\d*` and `'0/s'` throws `bad rate` at stitch/seam **construction**,
    where every other malformed rate already threw. There is no safe reading being taken away: a
    limiter is not how you stop calling a stitch.

- **The same net now covers NESTED envelopes — `circuit`, `retry`, `wire`, and the rest — so a
  nested rename is mechanical too.** The guard below was scoped to a config's top-level keys on the
  reasoning that an envelope is checked against its _declared_ `AtLeastOne<CircuitOptions>` and so
  stays a fresh literal. It does not. `const C` is inferred from the **whole** config object, so
  excess-property checking is suppressed at every depth, not just at the root:

    ```ts
    // before: typechecked, and `totalNonsense` was silently dropped
    stitch({
        path: '/x',
        circuit: { failures: 1, cooldown: '30s', totalNonsense: 1 },
    });
    // before: typechecked — the `retry.backoff` rename in rc.5 had no compile-time net either
    stitch({
        path: '/x',
        retry: { attempts: 2, backoff: { curve: 'fixed', baseMs: 100 } },
    });
    ```

    Both are now type errors naming the key **and the envelope it was misspelled against**, so the
    report reads against the right vocabulary:

    ```
    `totalNonsense` is not a CircuitOptions slot — check the spelling
    ```

    **Why this looked closed for so long.** The type test pinning nested coverage carried _no valid
    sibling_, so weak-type detection did the rejecting and got the credit — the exact attribution
    error the same test file's preamble warns about. Add one valid sibling and the rejection
    vanished. The two assertions are rewritten, and every new one carries a sibling.

    **The first thing it caught was a stale key this repository had already shipped past.**
    `halfOpenAfter`'s removal (above) was written around this hole — it reasoned that a leftover
    spelling could not be flagged statically, so it added a construction-time warning instead. It
    then left a stale `circuit: { …, halfOpenAfter: '60s' }` behind in `circuit-breaker.spec.ts`,
    where nothing was watching: not the type tests, not the suite, not review. Turning the guard on
    failed the build on it within one CI run. That is the whole argument for the guard, made
    against real history rather than a constructed example — the class is not that people misspell
    keys, it is that a **removal** leaves working-looking call sites behind and nothing says so.

    Covers 17 slots across two levels: the 13 envelopes plus `wire.multipart`, `retry.backoff`,
    `stream.buffer`, `sse.reconnect`. The second level is not hypothetical — rc.5's
    `baseMs`→`base` / `maxMs`→`max` renames happened there.

    **The table is explicit, not derived, and that is a correctness requirement rather than a cost
    tweak.** A walk derived from `StitchConfig[K]` descends into `output`, whose `SchemaLike` Zod arm
    is the phantom `{ _output: unknown }`; a real `z.object(…)` carries dozens of keys beyond it, so
    every config that validates anything would fail with `safeParse` reported as a misspelling. The
    same holds for each pluggable seam (`adapter` / `store` / `clock` / `trace` / `kind` / `auth`),
    where an unknown key _is_ the extension point. Unknown-key rejection is correct only for closed
    house vocabularies.

    **Cost, measured** on core's 625-call-site typecheck project: +7% types, +12% instantiations,
    and no measurable check-time change (~1.1s either way). The docs' twoslash build, every
    downstream package, and the runtime bundle are unchanged. One subtlety is load-bearing: the
    guard maps over the table's **fixed** key set rather than `keyof C & keyof NestedEnvelopes`.
    Keying it on `C` makes the parameter type depend on the type being inferred, which costs
    contextual typing for callback slots (`adapter`, `transform`) and produces spurious
    `implicitly has an 'any' type` errors.

    **Still fail-open through `extends`,** at every depth — that is the cross-layer `Layers` axis,
    and a fragment's own declaration site is where its spelling is checked. The `NoUnknownKeys`
    JSDoc previously claimed an _inline_ fragment was covered by excess-property checking; it is
    not, for the same reason the root is not, and the limit is now recorded honestly and pinned.

    The ratchet grew a **second rule** to keep the table from going stale by omission: it walks every
    root bag rule 1 found (`StitchConfig` plus the four that intersect it) and every interface the
    table covers, failing on any field naming a house `…Options` / `…Schemas` bag with no entry, at
    any depth. The rest of the class was **swept rather than assumed** — every other
    envelope-consuming surface takes its bag as a direct annotation and keeps ordinary
    excess-property checking, verified by probe (with a valid sibling present) on `seam`, `serve`,
    `createTrace`, `mockAdapter`, `oauth2`, `serveStdio`, `deltaFrame`, and `@stitchapi/shell`'s
    nested `buffer` envelope.

- **An unknown config key is now a type error, so removing or renaming a slot has a compile-time
  safety net.** The authoring overloads infer `const C` from the config argument — that is what lets
  `InputOf` read RFC 6570 path vars off the literal — and that same inference SUPPRESSES TypeScript's
  excess-property check: the literal is compared against a `C` just inferred from it, so no property
  is ever "excess", and the `C extends Partial<StitchConfig>` constraint is then verified by ordinary
  assignability, which ignores freshness. A misspelled or dead slot therefore typechecked and was
  silently dropped at runtime:

    ```ts
    // before: typechecked, and the timeout was never applied
    stitch({ path: '/things', timeut: 500 });
    ```

    It is now a type error naming the key, via the same `ConfigError` brand as the sibling guards, so
    the message lands on the offending property instead of collapsing the config to `never`:

    ```
    `timeut` is not a StitchConfig slot — check the spelling
    ```

    The decisive consequence is for **migrations**: folding a flat slot into an envelope (ADR 0022's
    `acceptStatus` → `verdict.accept`) previously left every call site that still authored the old
    spelling typechecking. `#591` hit exactly this — 2 files found by typechecking, 30 by running the
    suite. Such a rename is now mechanical, and `tsc` finds the stragglers.

    Applied to **every** authoring surface that reaches an option bag through an inferred generic
    (P16), swept for rather than patched case by case: `stitch`, `Seam.stitch`, `Seam.graphql`,
    `graphql`, `download`, `sse`, `stream` and the `.bind(...)` binders (against `StitchConfig`);
    `llm` (against `LlmOptions`); and `postmessage`'s `request` / `emit` / `events` (against
    `RequestOptions` / `EmitOptions` / `EventsOptions`). Each names its own bag in the message, so
    `reply` — a `RequestOptions` member — is correctly rejected on `emit` and `events`.

    Deliberately **cheaper** than the sibling guards — one `keyof` and one `Exclude` per call site,
    with no `Layers` walk — because unknown keys are a per-layer spelling concern, and an inline
    `extends` fragment or a nested envelope is checked against its declared type, so it keeps
    ordinary excess-property checking.

    Ruled out by the same sweep, verified rather than assumed: the framework hooks
    (`react`/`vue`/`solid`/`svelte`/`angular`/`swr`/`query-core`/`rtk-query`/`vercel-ai`) bind their
    generic to the **stitch argument**, not to an option literal, and their options bags are
    non-generic — so those keep ordinary excess-property checking already. `all()`'s named-bag form
    takes caller-chosen keys, so it has no fixed vocabulary to misspell.

    **Partial cover that already existed, and why the tests look the way they do:** these bags are
    all-optional, so TypeScript's weak-type detection rejects a literal sharing _no_ property with
    the target. That is only partial — add one valid sibling key and the unknown one rides along. So
    every `expectError` in the type tests carries a valid sibling; without one the rejection would be
    attributable to weak-type detection rather than to the guard.

    **Stronger than excess-property checking** in one respect, and the reason the net holds
    repo-wide: EPC only fires on a fresh literal, so a config hoisted into a `const` escapes it
    entirely. Reading `keyof C` sees the binding's inferred type, so the hoisted spelling is rejected
    too.

    **Known limits,** both pinned as tsd expectations alongside the loose
    `string | Partial<StitchConfig>` escape hatch, which is unchanged:

    - An unknown key inside an `extends` fragment that is a `const` binding _and_ carries at least
      one real slot is not reported — the binding is not fresh, so EPC does not fire, and the real
      slot satisfies weak-type detection. A bound fragment of only unknown keys is still rejected.
    - `Stitch.with(partial)` is the one surface left **unguarded**, and the exception is structural
      rather than a matter of taste. It is the only signature whose return type reads `keyof P`, and
      `keyof (P & NoUnknownKeys<P, …>)` does not reduce to `keyof P` while `P` is unresolved.
      Intersecting the parameter rewrites `RelaxKeys<TIn, keyof P>` into a deferred union that the
      declaration rollup emits differently than source, so the published `Stitch` stops being
      structurally identical to the source one and every `S extends Stitch<unknown>` constraint in
      the package breaks. The F-bounded spelling that would keep the parameter bare is a circular
      constraint (TS2313). Guarding it would degrade the public `Stitch` type for every consumer,
      which costs more than the hole it closes.

    The class is now held closed by a **ratchet** rather than by having been swept once —
    `pnpm check:unknown-keys` ([`scripts/check-unknown-keys.mjs`](scripts/check-unknown-keys.mjs)),
    wired into `verify.yml` and `lefthook` pre-push beside `check:contract`. Every
    generic-inferred option bag must either carry the guard or be listed in
    `scripts/unknown-keys.baseline.json` **with a reason** — a bare `TODO` fails the gate — so a new
    unguarded surface forces a deliberate decision instead of passing by omission. It currently sees
    17 guarded surfaces and 4 baselined exceptions (`postmessage`'s three `channel()`-local impls,
    whose consumer-facing declarations are guarded, and `Stitch.with`). Documented in
    [docs/CONTRACT.md §7](docs/CONTRACT.md).

- **BREAKING (types only) — `llm()` is now generic, so it infers its call argument.** Its parameter
  was non-generic on purpose: excess-property checking was the only thing rejecting the removed
  `maxTokens` spelling (P4), and keeping it meant giving up `const C` inference entirely. Now that
  `NoUnknownKeys` supplies the rejection, the trade is gone and `llm` gets what every other surface
  has — `InputOf<C>` call-argument inference:

    ```ts
    const chat = llm({
        provider: anthropic,
        url: 'https://llm.example.com/{version}/messages',
    });
    chat(); // now a type error: the path template requires `params`
    chat({ params: { version: 'v1' } });
    ```

    Runtime behaviour is unchanged — the stitch is byte-identical. Breaking only in that a call
    argument that was previously the loose `StitchInput` is now checked against the config's `input`
    schemas and path template, so a call site that was silently under-specified now fails to compile.
    `llm.stitch` and `llm.bind(...).stitch` inherit it; the binder moves to the loose-impl-plus-cast
    idiom `download` already uses, because a generic impl cannot be checked against a member of its
    own guarded shape.

- **The config guards now read the composed config, so `extends` counts.** `wire.multipart` and
  `document`/`operationName` are gated on an enabler — a multipart body, the graphql surface — and
  both guards previously inspected only the config LITERAL. A config that inherited its enabler
  through `extends` was therefore rejected outright:

    ```ts
    const gqlBase = { kind: graphqlSurface, baseUrl };
    stitch({ extends: [gqlBase], document: `query { me { id } }` }); // was a type error
    ```

    Both now walk the same layer list `InputOf` uses (`Layers`), so an enabler from any layer
    counts. There is deliberately one flattener rather than a second copy — a private one would
    drift on depth budget and fragment normalisation, and the guards would disagree with `InputOf`
    about what a config is.

    The scan is **existential** ("is the enabler set anywhere?") rather than last-wins. Resolving an
    override chain at the type level is easy to get subtly wrong, and the two failure directions are
    not symmetric: a false positive rejects working code loudly, a false negative merely fails to
    catch something the compiler never caught before. Scanning existentially can only produce the
    second.

    Two limits are inherited from `Layers` and unchanged: an `extends` list widened to `Frag[]` (a
    `const` binding without `as const`) and the P7 single-fragment spelling (`extends: frag`) both
    read as empty, because the flattener destructures a tuple. `InputOf` has read `extends` that way
    since #76. Both are pinned as tsd expectations.

- **A `wire: { body: 'form' }` body no longer mangles nested objects and arrays.** ADR 0005
  Decision 6 named this bug — a nested value becoming `[object Object]` — and fixed it for
  `multipart` via `multipart.nesting`, but the urlencoded `form` arm was left on the broken
  path with no escape hatch: it flattened top-level keys with `String(v)`, so
  `{ page: { size: 10 } }` went on the wire as `page=%5Bobject+Object%5D` and
  `{ ids: [1, 2] }` was comma-joined regardless of the array format.

    Both `application/x-www-form-urlencoded` surfaces — the query string and a form body —
    now run **one** walker, so a single `wire.array` governs both and nesting expands
    `qs`-style on each:

    ```ts
    const search = stitch({
        method: 'POST',
        baseUrl,
        path: '/search',
        wire: { body: 'form' },
    });
    await search({ body: { ids: [1, 2], page: { size: 10 } } });
    // before → ids=1%2C2&page=%5Bobject+Object%5D
    // after  → ids%5B0%5D=1&ids%5B1%5D=2&page%5Bsize%5D=10
    ```

    **Wire-visible for form bodies carrying arrays.** They now default to `'indices'`,
    matching the query string, where previously they were comma-joined. The old behaviour was
    undocumented and untested; set `wire.array` explicitly to pick a different shape. Nested
    objects have no migration concern — `[object Object]` was never usable. A space in a form
    body is still `+`-encoded, and the query string still uses `%20`, exactly as before.

- **`race`'s docstring claimed a job only `any` can do.**
  ([#687](https://github.com/rejifald/StitchAPI/issues/687)) The `stitchapi/pipe` module header and
  `race`'s own docstring both sold it as "hedging a latency-sensitive call against a faster mirror".
  The mechanism sentence beside it was right and the purpose sentence was wrong: a hedge exists to
  beat a slow **success**, and `race` settles on the first result of any kind — so a fast **failure**
  wins, cancels the slower member that was about to answer, and destroys the very thing the hedge was
  protecting. Against a slow `200`, a fast `500` returns the error under `race` and the answer under
  `any`.

    Hedging now belongs to `any`, which waits past failures for a success. `race` is described by
    what it is actually for — a first-answer race, where a fast failure is itself a legitimate
    answer. Both docstrings now carry the trade-off in the other direction too: `any`'s guarantee
    costs latency and error detail, because every member failing means waiting for the **slowest**
    and then rejecting with an `AggregateError` whose `status` is `undefined` (the per-member
    statuses are one level down, in `.errors`), where `race` rejects with a `StitchError` carrying
    `status` directly. The parallel-combinator blog post repeated the same claim and is corrected
    with it.

    **Documentation only — no behaviour change.** This is §1 of
    [#687](https://github.com/rejifald/StitchAPI/issues/687); the issue's remaining sections are
    untouched and it stays open.

### Security

- **`stitchapi/postmessage` — the inbound origin gate no longer trusts the empty origin, and
  `channel.window` accepts only genuine events from its own peer.** One root cause and the two
  checks that finish the threat model it exposes. **Breaking** (`MessageTransport.subscribe`'s
  signature widens, and a window channel stops delivering from windows other than its `target`);
  rc channel, so a hard break with no alias.

    **The bypass.** The demux gate read `origin === '' || allowedOrigins.includes(origin)`. That
    `''` was the documented `MessagePort` exemption — but `''` is also
    `MessageEvent.origin`'s **default value**, so any script sharing the page's realm could run
    `window.dispatchEvent(new MessageEvent('message', { data: forgedEnvelope }))` and land a
    forged envelope in reply-correlation, the responder registry and the event fan-out with the
    `from` list **never consulted**. Reproduced end to end: a `respond('delete-account', …)`
    handler ran with the attacker's payload and posted a reply, an `events()` subscription
    delivered a forged delta, and a pending `request()` resolved with `{ pwned: true }`. The
    realistic actors are a third-party analytics or tag-manager script and an extension content
    script — both routinely on the page, neither supposed to be able to impersonate a trusted
    iframe.

    **Root cause: an in-band sentinel.** `''` was a fact about the _transport_ ("this one does not
    attribute origins") asserted by a value carried in the _data_ channel. The transport knows;
    the byte stream must not be the thing claiming it. The fix moves the assertion out of band:

    - `MessageTransport.subscribe` is now
      `(handler: (data: unknown, origin: string | null) => void) => () => void`. **`null`** means
      _this transport does not attribute origins_ — unspellable from data, because
      `MessageEvent.origin` is a `USVString` (`{ origin: null }` coerces to the _string_ `'null'`,
      `{ origin: undefined }` to `''`; no realm delivers a JS `null`). Every string, `''`
      included, is now an ordinary untrusted origin, and since `Origin` is
      `` `https://${string}` | `http://${string}` `` no allow-list can contain `''`.
    - The exemption is a decision about the **channel**, not about a message. `makeChannel`'s list
      is `string[] | null`, and the gate is
      `allowedOrigins === null ? true : origin !== null && allowedOrigins.includes(origin)`. So a
      transport's `null` is honoured only by a builder that declares **no** origin policy, and on a
      channel the caller gated it **fails closed**. This is deliberate: had `channel.over` honoured
      a per-message `null`, any transport could have rendered the caller's `from` — including the
      deliberately fail-closed `from: []` — incapable of changing one decision, which is verbatim
      the inert-security-control defect [#795](https://github.com/rejifald/StitchAPI/pull/795)
      removed from the port builder ([P24](docs/CONTRACT.md#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope)
      carve-out (b)). Strict `=== null`, never `== null` or `??` — if `undefined` also meant "no
      origins", a transport that merely _forgot_ the second argument would reopen the hole.
    - `channel.port` passes `null` and builds with no list at all.

    **The origin change alone does not close the threat model, and `channel.window` needed two
    more fixes.** `MessageEventInit.origin` is **author-settable** —
    `new MessageEvent('message', { origin: 'https://app.example.com' }).origin` is exactly that —
    so a same-realm script can spell any allow-listed origin and sail through a literal `includes`.
    The `''` sentinel was only the laziest variant of the attack. `channel.window`'s listener now
    drops any event whose `isTrusted` is **`false`**: the one bit a page script cannot forge
    (`[LegacyUnforgeable]` in the DOM — own, non-configurable, survives prototype patching; `false`
    on every constructed event, `true` only on user-agent delivery). It is written `=== false`, not
    `!e.isTrusted`, so a polyfilled or non-DOM environment that omits the property is not silently
    gated out of its own channel. A harness that must synthesise events uses `channel.over` with
    its own transport.

    **And `isTrusted` alone does not close it either, for a SAME-ORIGIN peer.** `isTrusted` stops
    `dispatchEvent(new MessageEvent(…))`. It does not stop the real
    `window.postMessage(forged, '*')`, which the user agent delivers as a genuinely trusted event
    stamped with the **calling document's own origin**. Against a cross-origin peer that is
    harmless — the attacker's origin is not on the list. Against a same-origin peer
    (`origins: location.origin`, which is what the scalar shorthand means when parent and frame
    share an origin) the forged origin **is** allow-listed and both checks pass. So the listener
    also compares **`e.source`** to the channel's own target: a message must come from the peer
    this channel talks to, not merely from an allow-listed origin. It holds in both directions
    (parent→frame `iframe.contentWindow`, frame→parent `window.parent`), it is the standard
    control (OWASP's postMessage guidance), and it is read in three states like the origin gate's
    own `null` — a matching window passes, `null` (a dead browsing context, or a DOM that does not
    attribute sources) **fails closed**, and an ABSENT property (a non-DOM global, an SSR pass, a
    polyfill) is tolerated, exactly as `isTrusted === false` is. The actor this buys the most
    against is the extension content script ADR 0009 names: it runs in an isolated world, so it
    cannot call the page's handlers directly, but its `postMessage` arrives with the page's origin
    and `isTrusted === true`. Against a same-realm script with arbitrary execution in that origin
    it is defence in depth, not a boundary that was not already gone — but the guarantee this
    surface publishes now matches what it enforces.

    **A further behaviour change falls out of that:** a `channel.window` no longer delivers a
    message from ANY window at an allow-listed origin — only from its own `target`. Two channels
    on one page whose peers share an origin stop seeing each other's traffic. A caller who relied
    on one window channel receiving from several frames should build one channel per frame (which
    is what `target` always meant), or use `channel.over` with a transport of their own.

    **The allow-list is now COPIED at construction.** `originList` returned the caller's own array
    when one was passed, so the gate closed over live state: `allowed.push('https://evil.example.com')`
    after the fact retargeted a running channel, and did it **past `assertOrigin`**, which only
    ever sees the elements present at build time — the gate honoured strings the constructor
    itself rejects (`allowed.length = 0` silently fail-closed a working channel the same way).
    Not wire-reachable; it takes the app mutating its own config array, the realistic shape being
    one `origins` array read from config and shared between channels. But this file's own header
    and `PostMessageChannel`'s docblock both promise the policy is bound **once, at construction**,
    and `[...list]` is what makes that true.

- **`channel.private(transport)` — a fourth namespace member, for a transport with no origin
  dimension.** Added _as part of_ the fix above, because `channel.over` is now always gated and
  something has to carry the legitimate origin-less case: an Electron `ipcRenderer` bridge, a Web
  Worker bridge, a native host bridge, a test fake. It takes **no origin policy at all**, exactly
  as `channel.port` takes none, and that structural absence is the point — an option shaped like a
  security control that cannot change a decision is worse than an asymmetry. `channel.port` is
  this builder with the `MessagePort` wiring supplied. Bundle cost, re-measured in one pass with
  the method the `#818` entry above states (the three figures previously quoted here were taken
  against two different baselines and could not all be true): the namespace floor moves
  24281 → 24363 B (+82) for the whole fix, of which `private` itself is +25 (24338 → 24363) and
  the rest is the widened gate plus `channel.window`'s two listener checks.

    **Migration — the sharp edge, stated plainly.** A hand-rolled `MessageTransport` that passes
    `''` to mean "no origin dimension" — which is what `subscribe`'s **previous JSDoc explicitly
    taught** — now has every inbound message **dropped** on a gated channel. It still typechecks,
    so this is a _silent runtime_ break, and it is the one to look for. Pass `null`, or move the
    channel to `channel.private`. The type widening itself is essentially non-breaking and is
    pinned in `test-d`: `subscribe` is declared in method position, so parameter checking is
    bivariant, and the inner handler is contravariant — an implementor annotating
    `origin: string` still satisfies `MessageTransport`. The one residual _type_ break is a
    consumer who reads `Parameters<MessageTransport['subscribe']>[0]` and dereferences `origin`,
    now possibly `null`.

    **Second behaviour change:** a **Worker realm using `channel.window`** receives parent messages
    with `origin === ''` and will now **drop** them. Use `channel.port` or `channel.private`. The
    case is narrower than it sounds and is stated here rather than buried: it is _inbound-only_,
    because `DedicatedWorkerGlobalScope.postMessage` has no target-origin parameter, so
    `channel.window`'s `post` throws there and no worker ever had a working round-trip — only an
    `events()`-style inbound subscription with the target cast past its `Window` type was ever
    live.

    **Third, and the one most people will actually hit: a `jsdom` test environment.** jsdom's
    `window.postMessage` delivers the message event with `isTrusted: true` but `origin: ''` (and
    no `source`) — it does not attribute origins at all; its `Window.js` carries a literal
    `// TODO: event.origin`. Verified on the `jsdom@30` this repo resolves. That event clears the
    `isTrusted` guard and is then **dropped by the origin gate**, because no `Origin`-typed
    allow-list can contain `''`. Before this change the in-band sentinel delivered it. So a
    consumer running `environment: 'jsdom'` in vitest or jest, whose iframe-integration test was
    green against `channel.window({ target, origins: 'https://app.example.com' })`, now sees
    **nothing** arrive: no `respond` handler runs, no `events()` delta lands, and a `request()`
    hangs until the engine's `timeout`. Nothing throws and nothing is logged, which is exactly why
    it is called out here. The fix in a test is not `channel.over` — that builder is now **always**
    gated, so it drops `''` too — it is **`channel.private`** with a transport of your own, which
    is the seam that exists for a primitive with no origin dimension, and a jsdom window is
    precisely that. The same applies to any DOM test double that does not attribute origins; check
    yours rather than assume.

    [ADR 0009](docs/adr/0009-postmessage-surface.md) carries the full argument (2026-09-15
    amendment), and [CONTRACT.md P24](docs/CONTRACT.md#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope)
    carve-out (b) — whose applied instance quoted the old gate verbatim as its proof — is restated:
    the port exemption stands, but as a structural absence rather than a short-circuit.

- **`@stitchapi/swr` redacts caller-registered credential headers from the cache key.**
  `swrKey` forks query-core's key derivation rather than importing it — swr is one of the three
  stream-less adapters that deliberately carry no `@stitchapi/query-core` dependency
  ([P9](docs/CONTRACT.md#p9--unique-by-shape-exported-types)) — and the fork had drifted: its
  `isSecretHeader` checked the static header denylist and the `*-token` / `*-api-key` suffix rules,
  but omitted query-core's closing `|| secrets.has(k)` clause. That clause is what pulls in core's
  secret **stems** and, crucially, anything a host widened via `secrets.register`.

    The effect was a redaction gap that only opened where a host had registered its own credential
    name: `secrets.register('x-acme-cred')` redacted that header from the query key on
    react/vue/svelte/solid/angular (all query-core-backed) while `@stitchapi/swr` wrote it into the
    SWR key **in cleartext** — and SWR keys are persisted by cache providers and shown in devtools.
    It contradicted `@stitchapi/query-core`'s documented guarantee ("plus core's `secrets.has`
    names — including anything widened via `secrets.register`") and its own JSDoc claim that every
    binding, "the swr key builder" included, derives from one implementation.

    The clause is restored, so the two spellings agree again. `stitchapi` was already a peer
    dependency and a tsup external; it is now imported for a value (`secrets`) rather than only a
    type — exactly what query-core does — which adds no bundled runtime. Headers that were already
    redacted are unaffected, since the clause only widens: a key changes only for a host that had
    registered a name the static list missed, which is the leak being closed.

    **Both parity tests now actually pin the behaviour.** query-core's fixture was
    `x-querycore-spec-credential`, which contains the built-in `credential` stem — it passed via the
    stem whether or not it was ever registered, so the test meant to guard `secrets.register` would
    not have caught this drift in either package. Both suites now use a neutral `x-acme-cred`,
    matched by no static entry, no suffix rule and no stem, so only the registration can redact it;
    an unregistered `x-acme-region` asserts benign headers still vary the cache.

    **The docs now state the reach.** `secrets.register`'s reference page listed only the trace
    scrubbers it feeds (`start.url`, OTLP `url.full`, `input.query`, the traced body) and never
    mentioned cache keys — true of query-core since it gained the clause, not just of swr. It now
    names the query bindings, and the `secrets.has` anti-pattern callout ("headers are widened with
    `redactHeaders`, not with `secrets.register`") is scoped to the trace-sink boundary, with the
    query-key path called out as the place the two denylists meet. The
    [swr integration page](https://stitchapi.dev/docs/integrations/swr) now documents what `swrKey`
    drops and redacts, rather than describing it as just "the cache key".

- **Five Dependabot alerts closed by `pnpm.overrides` — `fast-uri` and `ip-address`.** Both are
  transitive-only: no manifest in the workspace names either one, so Dependabot could not open a
  PR for them — a transitive fix needs a parent release that pulls the patched version, and none
  had shipped. The override block is the mechanism here, and it already carried a `fast-uri` floor
  from the previous round of this same advisory.

    **`fast-uri`** ([GHSA-7p8r-x3mc-p8w7](https://github.com/advisories/GHSA-7p8r-x3mc-p8w7) —
    host confusion via a backslash authority introducer, CVSS 7.5). Both majors were in the tree
    and both were vulnerable. The existing `<3.1.4` floor becomes `<3.1.5`, and a second entry
    covers the 4.x line (`>=4.0.0 <4.1.2` → `^4.1.2`), mirroring the two-entry `brace-expansion`
    shape already in the block. The 3.x copy is reachable at runtime through `ajv` →
    `@modelcontextprotocol/sdk` and `@stitchapi/sandbox`; the 4.x copy only through fastify, which
    is a dev dependency.

    **`ip-address`** (three alerts, one High and two Medium: leading-zero octets decoded as decimal
    where resolvers decode them as octal; a CIDR suffix suppressing special-use classification; and
    IPv4-mapped/NAT64 IPv6 misclassification). All three are one failure wearing three hats — an
    address parser disagreeing with the resolver about what an address _means_, which is precisely
    what makes an SSRF allowlist lie. A single floor at `<10.3.1` clears the set. Runtime, via
    `express-rate-limit` → `@modelcontextprotocol/sdk`.

    `pnpm audit` reports no known vulnerabilities after the bump.

### Notes

- **CONTRACT.md no longer contradicts itself about `responseText`.**
  ([CONTRACT.md P24](docs/CONTRACT.md#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope))
  Carve-out (a)'s exemption list named the protected pair as "the XHR `responseType`/`responseText`
  pair on `XhrLike` (and its React Native mirror)", while the migration record 25 lines below it
  said "StitchAPI has no `responseText`". Both could not be true, and neither was quite right.

    `responseText` belongs to `@stitchapi/react-native`'s `RnStreamingXhr`, which reads it
    incrementally to stream; core's `XhrLike` declares `responseType`/`response` and reads a buffered
    `arraybuffer`, exactly as its own JSDoc says. So the exemption list mis-assigned a member to the
    wrong type, and the negative claim below it was false repo-wide. The lint allow-list had it right
    all along — it carries `XhrLike.response` ("responseType/response") and `RnStreamingXhr.response`
    ("responseType/responseText") as two separate entries that merely share a prefix group key, which
    is precisely the distinction the prose collapsed.

    The list now names the pair each duck-type actually declares, and the migration record's claim
    is narrowed to the interface that paragraph is about: `AdapterRequest` declared neither sibling,
    so the fold the carve-out prevents (`response: { type, text }`) was never live there. The
    argument is preserved in force; only the over-broad supporting claim changed. Prose only — no
    type, no runtime byte. The gate never parses CONTRACT.md prose, so it could not have caught this.

- **P24 carve-out (b)'s obligation binds the authoring layer, not the transport contract below
  it — recorded, with no guard added to `AdapterRequest`.**
  ([CONTRACT.md P24](docs/CONTRACT.md#p24--a-shared-field-name-prefix-in-a-house-contract-is-an-envelope))
  `AdapterRequest.body`/`bodyType` keeps being re-raised as an un-discharged (b) obligation: its
  JSDoc says `multipart` is "only read when `bodyType: 'multipart'`", which is prose sitting where
  a type guard appears to belong, and `{ bodyType: 'json', multipart: {…} }` does typecheck and sit
  inert. The obligation does not reach it, and the reason is now written down in the rule itself
  rather than rediscovered each time.

    (b) is about **authored config** — its stated harm is a tag/option pairing that typechecks
    while the option is inert, which needs a consumer who supplied the inert half. Nobody supplies it
    here. `buildRequest` derives every member from the authored `wire` envelope, and the six surfaces
    that shape a request patch the engine's `base` (`{ ...base, bodyType: 'json' }`) instead of
    composing one from scratch. A consumer writing a custom adapter, surface or `AuthStrategy` reads
    these fields; the one genuinely authored position — calling an `Adapter` directly with a literal,
    which the published OAuth2 rotation scenario does — supplies a live combination, never a dead
    one. That is the mirror image of the layering carve-out (a) already states.

    Two facts made it a ruling rather than a preference. The pairing is **not symmetric**: `array`
    carries the same "only read when `bodyType: 'form'`" prose but is SPENT config, not dead — the
    query string is serialised with it before any body exists and it is then forwarded
    unconditionally, so `{ bodyType: 'json', array: 'repeat' }` is the engine's own correct output
    and a symmetric guard would outlaw it. And a guard is **not additive**, which both discharged
    precedents (`MultipartOnlyOnMultipartBody`, `OneEndpointSpelling`) were: the narrowest
    R8-recognised mutual-exclusion shape breaks `buildRequest` in the engine and in two surfaces,
    because `{ ...base, bodyType: 'json' }` cannot prove `multipart` is absent from a spread. It
    would tax the one consumer-authored position it exists to protect.

    No type, no runtime byte and no JSDoc changes. The gate's `AdapterRequest.body` allow-list
    entry previously said only "carve-out (b), the canonical case"; it now records that the
    obligation is discharged one layer up, which is the omission that kept the question open.

- **The core ↔ deno-kv backoff divergence is now declared on both sides.**
  ([CONTRACT.md P8](docs/CONTRACT.md#p8--same-concept--same-default-across-packages))
  `@stitchapi/deno-kv` resolves core's exported `BackoffOptions` envelope to **`base` 5ms / `max`
  250ms** against core's **100ms / 10s**. That was a defensible divergence stated nowhere: core's
  JSDoc gave its own two numbers as though they were the only ones, and deno-kv's mentioned its two
  in passing without saying they differed.

    Both halves now carry a DELIBERATE DIVERGENCE paragraph naming the other package, its numbers
    and the reason. Core's defaults pace the retry of a failed **network** call, where the remote is
    the thing that needs time to recover and the waiting is the point. A lost compare-and-set is the
    opposite situation: nothing failed and nothing needs to recover — another isolate simply
    committed first, so the value the loop must re-read is already in place, and the delay exists
    only to de-phase racers. Its natural unit is one KV round trip, not one recovery window; core's
    `base` would idle a caller three orders of magnitude longer than the read it is redoing, and
    core's `max` would park one for longer than the whole `attempts` budget is meant to span.

    The **envelope stays shared** rather than forking into a `DenoKvBackoffOptions`: one grammar,
    one parser, one set of field names — only the resolved defaults differ, which is exactly what
    P8 asks to be declared rather than discovered. deno-kv's README says so too, in place of burying
    the two numbers in a parenthetical after "the same words as core's `retry`".

- **The duration/size rule is now stated over the value rather than the slot, and gated.**
  [P17](docs/CONTRACT.md#p17--one-canonical-duration-form) and
  [P25](docs/CONTRACT.md#p25--one-canonical-size-form) already required every consumer-authored
  duration and byte cap to accept `number | string`, but framed it as a property of end-user
  **config** — which is why the 2026-07 sweep skipped `SurfaceOutcome.after` (authored by a
  `Surface`, not an end user) and it shipped taking raw ms. Both rules now read forwards as one
  test — **if a position accepts a duration or a byte size at all, it must also accept a
  `string`** — over all four authoring positions: an `*Options` field, a tuple element of a
  positional shorthand, a function parameter, and the return value of a hook you implement on an
  extension seam. The complement is stated just as firmly: a duration or size the library
  **produces** stays a bare ms/byte `number`, and a `chars` code-unit cap must **not** grow a
  string arm, since a size token on decoded text is a category error.

    Lint **R9** in `check:contract` enforces both directions, and both halves of the rule are held:
    R9 pins the type, while the requirement that the value actually reach `parseDuration`/`parseBytes`
    is pinned by test — a widened type over an unparsed read site is the silent-collapse bug, which is
    worse than never widening at all. Nothing else on the published surface needed changing.

- **`sse`, `stream`, and `postmessage` were checked in the same pass and deliberately left
  alone.** `sse` and `stream` have no `buildRequest`, so their `method` is genuinely honoured;
  their `wire.response` is inert, but because the _engine_ sets `stream: true` and the adapter
  returns the live body before consulting it — one rule about the streaming path that applies
  to any surface with a `stream` hook, third-party ones included, rather than a per-surface
  override. `postmessage` ignores most HTTP knobs, but through a custom `execute` that replaces
  the transport outright; the honest fix there is narrowing what its option types admit, which
  is a larger separable change. See ADR 0005 Decision 1's addendum.

- **GraphQL file uploads remain unsupported, now explicitly.** `wire.body: 'multipart'` was
  the closest thing to a spelling for them, and it never worked: a GraphQL upload is not the
  JSON body multipart-encoded, it is the
  [GraphQL multipart request spec](https://github.com/jaydenseric/graphql-multipart-request-spec)'s
  separate `operations` / `map` / file-part envelope, which the surface does not implement.
  Rejecting the flag keeps the gap honest instead of silently sending JSON. To upload
  alongside a GraphQL API today, POST the file with a plain
  `stitch({ wire: { body: 'multipart' } })` and pass the resulting handle as a GraphQL
  variable. See ADR 0005 Decision 1's addendum for why this was deferred and what implementing
  it would take; relaxing the guard later is non-breaking.

- **The bundle-size gate's externals now match what the build actually emits.**
  ([#709](https://github.com/rejifald/StitchAPI/issues/709)) `check:size` externalised `node:*`, but
  `tsup` strips the prefix — `lib/` emits bare `from"fs"` — so the pattern matched nothing, and
  measuring a builtin-using entry failed outright with `Could not resolve "fs"`. No measured or
  advertised number moves; the fix is repo tooling only.

## [1.0.0-rc.7] — 2026-08-01

### Added

- **`parseDuration` is now exported from `stitchapi`.** The one shared duration parser
  (`5_000`, `'5s'`, `'1m'` → ms) that CONTRACT.md P17 requires every consumer-authored
  duration to go through. It was already the parser core used internally; exporting it
  lets a peer package accept `number | string` without mirroring the grammar and drifting
  from it. Additive — nothing else changes.

- **`parseBytes` is exported from `stitchapi`, and byte caps now take a size token.** The size
  analogue of `parseDuration` (CONTRACT.md **P25**): `4096`, `'64kb'`, `'1mb'` → bytes, in
  **powers of 1024** (`'1mb'` = 1_048_576 — the npm-`bytes` convention, and the base the house
  defaults are already written in). `'kib'`/`'mib'`/`'gib'` are accepted spellings of the same
  values; parsing is case-insensitive.

    ```ts
    serve(registry, { body: 4 * 1024 * 1024 }); // a raw byte count
    serve(registry, { body: '4mb' }); // equivalent
    ```

    Every byte cap accepts `number | string`. An unparseable token resolves to `undefined`
    and lands on the field's default cap, so a typo can never widen the bound to "unbounded".

    It does **not** apply to the char-count caps (`stream.buffer.chars`,
    `trace.body.chars`): those count UTF-16 code units of decoded text, where a byte token
    would be a category error — which is why their type has no string arm at all (see the
    size-envelope entry below).

- **`apiKey` takes its secret positionally — `apiKey(env('API_KEY'))`.** Per CONTRACT.md
  P15 the envelope's one required field names its own scalar shorthand, matching
  `bearer`'s positional secret: `apiKey(env('X'))` ≡ `apiKey({ secret: env('X') })`. The
  envelope form remains for `in` / `name` customization.

- **`SecurityScheme`'s oauth2 flow shape is named: `OAuth2ClientCredentialsFlow`** (P14).
  A type-only extraction of the previously anonymous `flows.clientCredentials` object —
  structurally identical, so nothing breaks; the fields keep the OpenAPI/RFC spellings
  (`tokenUrl` / `scopes` / `refreshUrl`, P22). The shape is now importable and extendable.

### Changed

- **BREAKING — the flat size caps are envelopes: `serve`'s `body`, trace's `body`, and
  `stream`'s `buffer`** (CONTRACT.md **P25**, amended). Each names its subject once and
  takes its dominant field's scalar as shorthand (P12):

    ```ts
    // before                                      // after
    serve(registry, { maxBodyBytes: '4mb' });      serve(registry, { body: '4mb' });
    trace: fileSink(path, { maxBodyChars: 4096 })  trace: fileSink(path, { body: 4096 })
    stream: { maxBufferChars: 8_000_000 }          stream: { buffer: 8_000_000 }
    ```

    Byte ceilings are a bare `max` inside their envelope and accept `number | string` size
    tokens; char-count ceilings are `chars` and accept `number` only — the `Bytes`/`Chars`
    distinction the old suffixes spelled is now carried by the field names and enforced by
    the type grammar. The envelope word `buffer` matches `@stitchapi/shell`'s existing
    `buffer` slot (P16). New exported envelopes: `ServeBodyOptions`, `TraceBodyOptions`,
    `StreamBufferOptions`.

    **Watch the trace `false`.** Full capture (no truncation) was the one-word
    `maxBodyChars: false`; it is now the deliberate long spelling
    `body: { chars: false }`. The bare `body: false` means the opposite — never persist a
    payload, keep only the `{ truncated, chars, preview }` marker. The
    `STITCH_TRACE_MAX_BODY` env variable's semantics are unchanged (`full` still means
    full capture). No `@deprecated` aliases (P19, `rc` channel).

- **BREAKING — `apiKey`'s credential field is `secret`, not `value`** (P5). `value` is
  reserved surface-wide for the Standard-Schema success payload — the same overload that
  renamed `SchemaFingerprint.value` to `token` — and `ApiKeyOptions` is inlined into
  `apiKey`'s emitted `.d.ts`, so the field is published surface. OpenAPI's `apiKey`
  security scheme carries no credential field, so no upstream spelling was owed (P22
  covers only `name` / `in`):

    ```ts
    // before
    auth: apiKey({ in: 'query', name: 'api_key', value: env('API_KEY') });
    // after
    auth: apiKey({ in: 'query', name: 'api_key', secret: env('API_KEY') });
    // header default, with the new positional shorthand:
    auth: apiKey(env('API_KEY'));
    ```

    The `stitch gen openapi` and from-curl scaffolders emit the new spelling. No
    `@deprecated` alias (P19, `rc` channel).

- **BREAKING — `stream.maxBufferBytes` never counted bytes; the cap is now the `buffer`
  envelope's `chars`.** Every guard it feeds compares `.length` on a string the `TextDecoder`
  has already produced (`line-reader.ts`, `json-stream.ts`, `sse.ts`), so it measures
  characters of the decoded text — UTF-16 code units — not bytes off the socket:

    ```ts
    // before
    stream: { decode: 'json', maxBufferBytes: 8 * 1024 * 1024 }
    // after
    stream: { decode: 'json', buffer: { chars: 8 * 1024 * 1024 } }
    // or the scalar shorthand for the dominant field:
    stream: { decode: 'json', buffer: 8 * 1024 * 1024 }
    ```

    Default and behaviour are unchanged; the name, its JSDoc, and the thrown error text
    (`… exceeded the stream.buffer.chars cap (…)`) are all that move. The old name mattered
    because it understated the guard it exists to be: 8M code units of CJK is ~24 MB of UTF-8
    on the wire and ~16 MB of string memory, so an OOM bound that read as "8 MB" was 2–3×
    looser than it looked. Per P1, `Bytes` denotes bytes elsewhere on the surface and cannot
    also denote code units — and the new type (`number`, no string arm) makes a `'8mb'` token
    on decoded text a compile error. See the size-envelope entry below for the envelope shape
    shared with `serve` and `trace`.

    No `@deprecated` alias: P19 scopes that obligation to the GA channel and this lands on `rc`.

- **BREAKING — `retry`'s backoff fields fold into one `backoff` envelope.**
  `RetryOptions.backoff` / `baseDelay` / `maxDelay` were three flat members configuring a
  single concept, two of them sharing a `Delay` suffix. They are now one envelope:

    ```ts
    // before
    retry: { attempts: 3, backoff: 'expo', baseDelay: 200, maxDelay: '10s' }
    // after
    retry: { attempts: 3, backoff: { curve: 'expo', base: 200, max: '10s' } }
    ```

    `backoff: 'expo-jitter'` still works — a bare curve is the shorthand for `{ curve }`, so
    the common case is unchanged. Only configs that set `baseDelay` or `maxDelay` need editing:
    move them under `backoff` as `base` / `max`. Inside the envelope the `Delay` suffix is
    redundant — there is only one thing there to measure. `backoff: {}` is a compile error;
    pass a curve, or set at least one bound.

    `@stitchapi/deno-kv`'s `retry.backoff` folds identically in the same release, so the
    store's compare-and-set policy and a stitch's retry policy keep spelling the same
    concept the same way.

- **BREAKING — `sse.reconnect.backoff` is renamed to `delay`.** It is a flat fallback
  duration, while `retry.backoff` is a curve policy — one token meaning two things, and since
  both accept strings, `backoff: 'expo'` and `backoff: '1s'` were indistinguishable by shape.
  `backoff` now means "the curve policy" everywhere; the reconnect fallback is a `delay`:

    ```ts
    sse: { reconnect: { attempts: 5, delay: '1s' } }
    ```

    Behaviour is unchanged — a server-sent `retry:` still wins, and with no `delay` the stitch's
    `retry.backoff` still supplies the wait.

    Neither carries a `@deprecated` alias: P19 scopes that obligation to the GA channel and this
    lands on `rc`.

- **BREAKING — `@stitchapi/deno-kv`'s `maxIncrRetries` becomes `retry`.** The
  compare-and-set budget for `increment` is now `retry?: number | AtLeastOne<DenoKvRetryOptions>`,
  speaking core's `retry` vocabulary rather than a second private spelling. A bare number
  is the attempts shorthand; the envelope adds a backoff curve the loop never had:

    ```ts
    denoKvStore(kv, { retry: 20 }); // ≡ { attempts: 20 }
    denoKvStore(kv, { retry: { attempts: 20, backoff: 'expo-jitter' } });
    ```

    Two things to know when migrating, beyond the rename:

    - **`attempts` counts total attempts, not retries.** `maxIncrRetries: 3` allowed four
      reads (the first plus three retries); `retry: 3` allows three. Add one to preserve the
      old budget exactly. The default moves from `100` retries to `100` attempts — one fewer
      read in the worst case, which no realistic contention notices.
    - **`{}` is a compile error.** The object form is `AtLeastOne<DenoKvRetryOptions>` per
      P20, so `retry: {}` (which reads as a no-op but would silently mean "defaults") is
      rejected; write `retry: 100` for the all-defaults case.

    `backoff` is **off by default**, preserving today's behaviour — the loop re-reads
    immediately on a lost race. Set `'expo'`, `'expo-jitter'` or `'fixed'` — or the
    `{ curve, base, max }` envelope, `base` 5ms and `max` 250ms — when many isolates contend
    on one key. No `@deprecated` alias:
    P19 scopes that obligation to the GA channel and this lands on `rc`.

- **BREAKING — the store contract speaks whole words: `incr` is now `increment`, and
  `RedisDriver.del` is now `delete`.** `StitchStore` — the interface every store
  implements — renames its atomic counter to `increment(key, ttl?)`, and
  `@stitchapi/redis`'s `RedisDriver` follows for both verbs. The house contracts are
  the vocabulary a consumer implements against, not bytes on a socket, so they use
  whole words (CONTRACT.md P18); the Redis **commands** are untouched — the Lua still
  calls `INCR`, and the `IoredisLike`/`NodeRedisLike`/`UpstashLike` mirrors still
  expose `del`, because a mirror keeps its SDK's spelling. Shipped **without
  `@deprecated` aliases** — CONTRACT.md P19 scopes the alias obligation to the GA
  channel, and this lands on `rc`. (They could not have carried one anyway: on an
  interface the consumer implements and core calls, an alias means typing both
  spellings optional forever and letting a store satisfy the type while implementing
  neither verb.)

    _Migration:_ rename the method on any custom store or driver — `incr` → `increment`,
    and on a `RedisDriver`, `del` → `delete`. The bundled stores (`memoryStore`,
    `@stitchapi/redis`, `@stitchapi/deno-kv`, `@stitchapi/cloudflare-kv`,
    `@stitchapi/react-native`, `@stitchapi/expo`) are already updated, so you only act
    if you hand-rolled one. TypeScript names every site.

- **BREAKING — `ttl` is now optional on `increment`.** `StitchStore.increment(key, ttl?)`
  and `RedisDriver.increment(key, ttl?)` match `set`: an absent `ttl` means **no
  window**, so the counter accumulates and never expires. Previously `ttl` was
  required on the counter but optional on `set` — the same parameter with two
  optionalities. Widening, so existing call sites are unaffected; an implementor whose
  signature typed `ttl` as required should relax it and handle the absent case.

- **Docs — every example points at `api.example.com`.** The README, the npm landing page
  and the docs site advertised `demo.stitchapi.dev` as a **live** API across 153
  references. It was not one: DNS resolved to Vercel with no deployment attached, and TLS
  aborted before any response, so every copy-paste quickstart failed with an SSL error.

    Samples now use `api.example.com` — which this repo already used 511 times as its
    illustrative host, so this collapses two hosts into one rather than inventing a third.
    The playground's simulator follows the rename, so the samples stay runnable there;
    point them at your own API to run them anywhere else. No API change.

- **BREAKING — the auth surface moved to the `stitchapi/auth` subpath** (ADR 0021). The
  strategies (`bearer`, `apiKey`, `basic`, `oauth2`, `cookieSession`, …) and their option
  types are no longer on the root barrel, so a project that never authenticates does not
  pay for them in its bundle.

    ```diff
    - import { stitch, bearer } from 'stitchapi';
    + import { stitch } from 'stitchapi';
    + import { bearer } from 'stitchapi/auth';
    ```

- **BREAKING — one word, one concept: five renames** (CONTRACT.md P1/P2). Each token
  denoted two concepts or two value-spaces; the pre-GA window is the only place these are
  free, so they land now rather than costing a deprecation cycle after 1.0.

    ```diff
    - cache: { ttl: '60s', scope: 'app' }          // vs OAuth2Options.scope, the permission string
    + cache: { ttl: '60s', tenancy: 'app' }        // matches OAuth2/CookieSession's tenancy axis

    - validator.source                             // vs Inspection.source, which is provenance
    + validator.schema

    - fingerprinter.supports = '^4'                // vs AdapterCapabilities.supports, a LIST
    + fingerprinter.range = '^4'

    - onProgress: (p) => p.phase === 'upload'      // a direction, not a phase
    + onProgress: (p) => p.direction === 'upload'

    - onAuthFailure: (info) => info.phase          // vs ProgressPhase on StitchEvent
    + onAuthFailure: (info) => info.step
    ```

    `event.phase` on a `progress` event is **unchanged** — `ProgressPhase` keeps the word.

    ⚠️ **`scope` → `tenancy` does not fail to compile.** `AtLeastOne<CacheOptions>` is a
    union of intersections, and TypeScript's excess-property check does not fire through
    it, so a leftover `scope: 'app'` is silently ignored and the entry falls back to
    principal-scoped. Grep for it rather than trusting the build.

- **BREAKING — `llm`'s token cap is `tokens`, not `maxTokens`** (P4: a count cap is a bare
  plural noun). The wire is unchanged — each provider's `buildBody` still emits the
  vendor's `max_tokens`; only the house name moved.

    ```diff
    - llm({ provider: openai, model, maxTokens: 512 })
    + llm({ provider: openai, model, tokens: 512 })
    ```

- **BREAKING — vue's hook result is `VueUseStitchResult`** (P9). React and vue each
  declared an exported `UseStitchResult<T>` with mutually unassignable shapes (raw values
  vs `ComputedRef<…>`). The divergent side is framework-qualified, as with
  `SolidStitchStore` / `SvelteStitchStore`; react keeps the bare name.

- **BREAKING — `stitchapi/mcp`'s `StdioOptions` uses `stdin` / `stdout`** (P2). `input` and
  `output` are the request **schema** slots everywhere else on the surface; here they are
  Node streams. Node and the MCP SDK spell them `stdin`/`stdout`.

    ```diff
    - serveStdio(registry, { input: myReadable, output: myWritable })
    + serveStdio(registry, { stdin: myReadable, stdout: myWritable })
    ```

- **BREAKING — `mockAdapter`'s `respond: {}` is now a compile error** (P20). The opaque
  empty bag silently meant "default 200"; say so instead. A per-call **sequence** entry is
  unaffected — inside an explicit list, a default slot is a positional statement.

    ```diff
    - mockAdapter({ respond: {} })
    + mockAdapter({ respond: { status: 200 } })
    ```

- **BREAKING — solid and svelte no longer accept `streaming`** (P16). Both hard-set it, so
  passing it did nothing; react/vue/angular already `Omit` it. Type-only — the value was
  already ignored at runtime.

- **Fixed — `AtLeastOne<T>` no longer leaks `| undefined`.** The mapped type was
  homomorphic (`[P in K]` over `keyof T`), so it preserved the optionality of every source
  property — and since the envelopes it wraps are all-optional by construction, indexing
  `[K]` yielded `… | undefined`. `{}` was always correctly rejected, so P20 held, but the
  stray `undefined` leaked into every consumer that narrowed one of these unions. Fixed
  with `-?`, at the source, for every slot.

- **BREAKING — `@stitchapi/shell`: positional command, `decode`, and a `buffer` envelope.**
  The one required address goes first, as with `stitch(url)`; the byte cap is an envelope
  with a scalar shorthand taking a raw count or a size token.

    ```diff
    - shell({ command: 'git', env: { PATH } })
    + shell('git', { env: { PATH } })

    - shell(NODE, { decode: 'json', maxBuffer: 4096 })
    + shell(NODE, { decode: 'json', buffer: '4kb' })   // ≡ { buffer: { max: '4kb' } }
    ```

- **BREAKING — the `@deprecated` aliases from the rename waves are gone.** The pre-GA
  window is for alias-free breaks (D5), and every shim shipped during the P3/P4/P17 sweeps
  has been deleted. `R7` now fails the build if a `@deprecated` tag reaches a published
  surface, so the surface stays shim-free.

    ```diff
    - retry: { baseMs: 100, maxMs: 10_000 }       // P17: ms is the house unit
    + retry: { backoff: { base: 100, max: '10s' } }

    - cookieSession({ ttlMs: 60_000 })
    + cookieSession({ ttl: '1m' })

    - circuit: { failureThreshold: 5, cooldownMs: 30_000 }
    + circuit: { failures: 5, cooldown: '30s' }

    - import type { CacheConfig, OAuth2Opts, SignV4Params } from 'stitchapi';
    + import type { CacheOptions, OAuth2Options, SignV4Options } from 'stitchapi';

    - cache: { maxEntries: 500 }                  // P4: a count cap is a bare plural noun
    + cache: { entries: 500 }
    ```

- **BREAKING — top-level `rateLimit` is removed; it is a `throttle` mode.** `delegate` and
  `on` became fields of the one envelope, so "delegate makes the rate inert" is legible
  within a single object instead of a cross-key interaction (P14).

    ```diff
    - rateLimit: { delegate: true, on: [429] }
    + throttle: { delegate: true, on: [429] }
    ```

- **BREAKING — the OTLP trace sink is `otlpSink`, not `otlpTrace`** (P16: every sink is
  `*Sink`).

    ```diff
    - import { otlpTrace } from 'stitchapi';
    + import { otlpSink } from 'stitchapi';
    ```

- **BREAKING — the bare `RequestSeam` alias is gone; the per-request seam is
  ecosystem-qualified** (P9). Six hosts exported one name for six different shapes.

    ```diff
    - import type { RequestSeam } from '@stitchapi/express';
    + import type { ExpressRequestSeam } from '@stitchapi/express';
    ```

    Likewise `ElysiaRequestSeam`, `FastifyRequestSeam`, `NestRequestSeam` — all extending
    hono's `HonoRequestSeam`.

- **BREAKING — `@stitchapi/sentry` folds `captureErrors`/`captureDrift` into one `capture`
  envelope** (P24).

    ```diff
    - sentrySink({ captureErrors: true, captureDrift: false })
    + sentrySink({ capture: { errors: true, drift: false } })
    ```

- **BREAKING — `@stitchapi/elysia`'s plugin option is `onError`, not `errorHandler`.** A
  host adapter's slot for a framework hook takes that framework's word for it (P18):
  Elysia registers via `.onError`, so the option matches. `@stitchapi/fastify` keeps
  `errorHandler` because that is _its_ hook (`setErrorHandler`) — the two differ on
  purpose, and the shape behind both is identical.

    ```diff
    - stitch({ seam, errorHandler: { status: (e) => e.status ?? 502 } })
    + stitch({ seam, onError: { status: (e) => e.status ?? 502 } })
    ```

## [1.0.0-rc.6] — 2026-07-23

### Changed

- **BREAKING — the `unwrap` config key is renamed to `pick`.** The response-shaping
  key that pulls a nested payload out of an envelope (`{ data: … }` → the value it
  wraps) is now spelled `pick`, the verb the guides already used for it, leaving
  `unwrap` to mean only the throwing call twin (`stitch.unwrap()`). Rename
  `unwrap: '<path>'` to `pick: '<path>'` in every stitch config — there is no
  deprecated alias. (#481)

- **BREAKING — `@stitchapi/next`'s `stitchErrorResponse` now returns
  `Response | undefined`.** It returns `undefined` for anything that is not a
  `StitchError` (previously it always produced a `Response`), so it composes inside
  a `catch` that must also rethrow non-stitch failures untouched:

    ```ts
    const mapped = stitchErrorResponse(err); // default status 502
    if (mapped) return mapped; // undefined → not a StitchError
    throw err;
    ```

    Callers that assumed a non-null `Response` must handle the `undefined` branch. (#475)

### Added

- **`throttle` string shorthand.** `throttle: '1/s'` is now accepted as shorthand for
  `throttle: { rate: '1/s' }`, matching the ergonomics of the other rate-shaped
  options. The object form is unchanged and is still required when you also set a
  `pool` (or any other throttle field). (#480)

## [1.0.0-rc.5] — 2026-07-08

### Changed

- **BREAKING — run-identity fields renamed to the OpenTelemetry names.** The
  `RunContext` struct and the `start` event now carry **`spanId`** and
  **`parentSpanId`** instead of `runId` and `parentId` (`traceId` is unchanged).
  The names now match what the OTLP exporter already emits, so the mapping is an
  identity and there is no translation seam. Custom trace sinks reading
  `ctx.runId` / `ctx.parentId` (or `event.runId` / `event.parentId`) must read
  `ctx.spanId` / `ctx.parentSpanId`. The `@stitchapi/sentry` integration now
  reports the failing run's id under a `spanId` tag. See
  [ADR 0017 Decision 7](docs/adr/0017-outbound-trace-context-propagation.md) and
  the new `concepts/run-identity` page.

### Added

- **Idempotency misuse nudges.** A stitch now logs a one-time construction
  warning when `idempotency` is set on a read (the key is sent on writes only —
  almost always a missing `method: 'POST'`) or with the random default key and no
  `retry` (it only dedupes the call's own retries). Both are respectful hints with
  an out — set `idempotency: { warn: false }` to silence them — and fire only on
  the default HTTP surface. New `IdempotencyOptions.warn` field.

- **`@stitchapi/docs-mcp` — local/offline docs search over MCP stdio.** The
  offline counterpart to the hosted `stitchapi.dev/api/mcp` server: the same
  `search_docs`/`get_doc` tools, with the docs corpus and embedding index bundled
  at build time so there is no per-query network call. For air-gapped or
  strict-egress environments.

## [1.0.0-rc.4] — 2026-06-29

### Added

- **GraphQL `operationName`.** The `graphql` surface now sends `operationName`
  alongside `{ query, variables }`, derived from the first named operation in
  the document (anonymous documents omit it, matching `graphql-request`). A new
  `operationName` config key overrides the derived value for multi-operation
  documents, or suppresses the field entirely with `''`. This restores parity
  with conventional GraphQL clients so servers, logs, APM, and request mocks
  that key on the operation name see it again.

## [1.0.0-rc.3] — 2026-06-21

### Added — the integration ecosystem

The first wave of `@stitchapi/*` ecosystem adapters — a stitch now drops into the
framework, runtime, and store you already use, each a thin typed seam over the
same core runtime (no new concepts; streaming-first where it applies):

- **Server frameworks:** `@stitchapi/elysia`, `@stitchapi/express`,
  `@stitchapi/fastify`, `@stitchapi/hono`, and `@stitchapi/next` — a
  request-scoped seam on the context/`req`, an SSE bridge for a streaming
  stitch, and `StitchError`→HTTP mapping. The Fetch-only adapters (`hono`,
  `elysia`, `next`) stay edge/multi-runtime safe.
- **Client & UI bindings:** `@stitchapi/react`, `@stitchapi/vue`,
  `@stitchapi/svelte`, `@stitchapi/solid`, and `@stitchapi/angular` —
  tearing-free `useStitch`/`useStitchStream` (and the framework-native
  equivalents) that re-render as `delta` chunks arrive, over the new shared
  `@stitchapi/query-core` reactive store, plus an optional TanStack Query
  `queryOptions` helper. `@stitchapi/react-native` adds the streaming XHR
  transport bare RN lacks and an AsyncStorage `StitchStore`, and
  `@stitchapi/expo` layers `expo/fetch` streaming and a secure-store token
  store on top.
- **Data-fetching libraries:** `@stitchapi/swr` (`useStitchSWR`) and
  `@stitchapi/rtk-query` (`stitchQueryFn` + `stitchStreamUpdater`) hand
  caching/revalidation to the host library while the stitch stays typed,
  validated, and traced.
- **State stores:** `@stitchapi/cloudflare-kv` (Workers KV) and
  `@stitchapi/deno-kv` (atomic `incr` for distributed throttle) join
  `@stitchapi/redis` as edge-/runtime-native `StitchStore` backends.
- **Auth:** `@stitchapi/aws-sigv4` — an `AuthStrategy` that signs each request
  with AWS SigV4 over edge-safe Web Crypto (AWS APIs, S3-compatible stores, any
  SigV4-protected endpoint).
- **Observability:** `@stitchapi/pino` and `@stitchapi/sentry` `TraceSink`s map
  the stitch event stream to structured logs and breadcrumbs/error capture —
  metadata-only, safe on a secret-bearing seam.
- **AI:** `@stitchapi/vercel-ai` exposes a stitch as a Vercel AI SDK `tool()`
  the model can call — it gets validated data, never the credential.

Each ships `publishConfig.access: public`, a README, and a LICENSE. A new package's
first publish is a one-time bootstrap (OIDC cannot publish a brand-new name); it
rides the OIDC publish workflow thereafter — see [`docs/RELEASING.md`](docs/RELEASING.md).

### Added — a published testing story

- **Mocking kit on `stitchapi/testing`:** helpers for testing your own stitches
  and the code that calls them, alongside the existing vendor conformance kit.
  `mockAdapter(routes)` injects a fake transport — status sequences (retry),
  abortable latency (timeouts), function responders (pagination), streaming
  bodies, and a request spy (`calls`/`callCount`/`lastRequest`) — so the real
  runtime runs against canned responses with no global-`fetch` monkeypatching.
  `stubStitch` / `failStitch` stand in for a real stitch when unit-testing
  calling code (a conformant `Stitch` with a call spy; pairs with a Nest
  `overrideProvider`). `streamOf` / `sseStream` / `streamThenError` /
  `gatedStream` / `streamAdapter` build streaming bodies, and
  `collectStitchEvents` drains a `.stream()` into its parts. Browser-safe.
  (GAP-AUDIT §2.9)
- **Injectable `Clock` (ADR 0010):** a stitch/seam `clock` makes retry backoff,
  throttle pacing, the per-attempt timeout, and circuit cooldown deterministic.
  Defaults to `systemClock` (no behaviour change); inject `manualClock()` from
  `stitchapi/testing` and drive time with `advance(ms)` — no real waiting, no
  fake-timer library. `Clock` + `systemClock` are exported from the main entry.
  (`timeout.total` and event timestamps stay on wall-clock.)

## [1.0.0-rc.2] — 2026-06-18

A pipeline release — **no library changes**. `1.0.0-rc.1` was bootstrapped with a
hand-run publish; `rc.2` is the first version published automatically through the
**OIDC trusted-publishing** workflow, so every tarball now carries a signed npm
**build-provenance** attestation. The library code is identical to `rc.1`.

## [1.0.0-rc.1] — 2026-06-18

The first **v1.0 release candidate** — the library, the interactive playground, and
the docs site as one public moment. It bundles the whole post-`0.7.0` cycle (the
former in-development `0.8.0` work plus the playground and docs reconciliation) into
the first published `1.0` line, and ships the `@stitchapi/*` companions (`nest`,
`redis`, `shell`, `fingerprint-*`) for the first time. Published under the `rc`
dist-tag — `latest` stays on `0.7.0` until `1.0.0` is promoted. See
[`docs/RELEASE.md`](docs/RELEASE.md) for the checklist.

### Added — agent adoption, streaming completion & release tooling

- **Agent-recommendation surfaces:** a `describe_stitch` MCP teaching tool,
  teaching-grade validation errors, an npm discovery signal, zod-default docs, an
  `llms.txt`, and **`stitch init`** (alias `stitch rules`) — which writes the
  canonical consumer rule ("declare a typed stitch, don't hand-roll `fetch`/`axios`")
  into the files an AI coding agent reads (`--format agents|cursor|claude|all`,
  default `all`: `AGENTS.md`, a Cursor `.cursor/rules/stitchapi.mdc`, and a marked,
  idempotent `## Using StitchAPI` section in `CLAUDE.md`; `--force` rewrites). (#175)
- **Resumable SSE:** an `sse()` stitch reconnects on `Last-Event-ID`, honoring the
  server's `retry:` backoff hint. (#180)
- **Structural streaming-JSON decoder (`decode: 'json'`):** decode an unframed JSON
  stream into typed `delta`s without SSE framing. (#179)
- **Compile-time typed `delta`:** the streamed `delta` element type is inferred from
  the `output` schema. (#178, #115)
- **Bundle-size budget gate:** a tree-shaken min+gzip budget enforced in CI
  (`pnpm size` / `check:size`), with the zero-deps/size numbers advertised across the
  READMEs and docs. (#170, #176)

### Security

- Eliminated 6 polynomial-ReDoS ("super-linear runtime") code-scanning alerts by
  rewriting the affected parsers to linear-time matching. (#177)

### CI / release hardening

- The npm publish workflow now waits on the real-browser Playwright e2e suite (sandbox
  CSP + Worker egress + trace→DAG) before publishing. (#171)
- Unbroke the frozen-lockfile install (an `esbuild` override floor drifted the
  lockfile) and added a lockfile-drift gate. (#172)
- A hermetic MCP-subprocess e2e exercises `run_stitch` round-trips over stdio. (#174)
- `check:release` now also asserts every publishable package ships a `LICENSE` and a
  `README.md`.

### Added — playground & release hygiene

- Playground: the trace DAG is back, rendered as a Mermaid SVG wired to real
  ADR 0007/0008 causality (dependency edges from `dependsOn`/`parentId`, retry and
  page annotations, shell `$ command` labels).
- `CHANGELOG.md` and a runnable, offline `examples/` demo (a typed `stitch` with an
  `output` schema, run against an injected mock adapter).
- `@stitchapi/sandbox-sim` now has a `test` script, so `pnpm -r test` covers its
  simulator suites.
- Release guardrails (`pnpm check:release`): version lockstep across the publishable
  packages, prerelease-aware peer-range checks, scoped `publishConfig.access`,
  dist-tag safety (a prerelease never lands on `latest`), and a CHANGELOG entry —
  enforced in the verify + publish workflows and each package's `prepublishOnly`.

### Changed

- Documentation reconciled with the shipped reality (READMEs and the docs
  banner flipped to an honest release-candidate (`1.0.0-rc.1`) framing —
  feature-complete and in real use, candid that stable 1.0 isn't stamped yet;
  ADRs 0002 / 0005 / 0006 / 0007 promoted from
  _Proposed_ to _Accepted_; OVERVIEW and RELEASE counts and status refreshed). (#173)

### Notes

- Deferred to v1.1 (non-blocking): pagination presets (`cursor()` / `offset()` /
  `linkHeader()`) with async iterators, and a published record/replay mock adapter.

### Added — library (the former in-development `0.8.0`)

The non-HTTP surfaces, composition causality, and the OpenAPI export, on top of the
surfaces and authoring model that landed earlier in the cycle:

- **Non-HTTP surfaces (ADR 0008):** `llm` and `shell` as symmetric kinds, plus the
  `pipe()` primitive to compose heterogeneous stitches into one chain. A shell
  stitch maps a non-zero exit to `status >= 400`; an `llm` stitch carries a chat
  request. `pipe()`'s trace is a step→step chain under one run identity. (#165)
- **Composition causality (ADR 0007):** a run-identity OTLP span tree
  (`runId` / `traceId` / `parentId`). A retry attempt and a page are each child
  spans with their own start/end/latency/outcome; a coalescing follower is neither;
  streaming `delta`s are values within the run span. (#163)
- **Response streaming surfaces (ADR 0005, stages 5–7):** `sse()` and `stream()`
  surfaces with per-`delta` `output` validation; the fetch adapter hands back the
  live `ReadableStream`; the engine emits a `delta` per chunk; `stitch serve`
  forwards deltas over SSE. The `xhr` and `axios` adapters reject streaming by
  design. A buffered binary `download` surface returns `{ blob, filename }`.
  Every surface and the `xhr` adapter became a subpath export. (#99, #100, #101, #118)
- **`stitch export --openapi`:** emit an OpenAPI 3.1 spec from the registry
  (paths/methods, RFC 6570 path & query params, body/response presence), with real
  body schemas via a bring-your-own `toJsonSchema` converter (`--schema-module`). (#126)
- **`stitch diagram`:** render a Mermaid flowchart of a stitch's pipeline. (#128)
- **`stitch drift generate`:** write snapshot baselines deliberately; drift
  `readonly` mode detects without writing. (#132, #140, #160)
- **Auth:** OAuth2 `client_credentials` (token endpoint, cached access token,
  single-flight refresh, opt-in per-principal tenancy); `apiKey({ in: 'query' })`
  placement; `cookieSession` lifecycle hooks (`onAuthFailure` / `onRefresh`);
  optional credentials via `bearer(optionalEnv())` with info events; a
  `secretFrom()` resolver, and `env()` now rejects empty values. (#129, #139, #151, #153)
- **Engine / adapter:** `acceptStatus` (treat non-2xx as a result) and a richer
  `StitchError` carrying `{ body, url }`; `safe()` / `unwrap()` call variants;
  a delegate-backoff rate-limit mode that surfaces `429` / `Retry-After` instead of
  retrying internally; per-stitch undici dispatcher/`Agent` passthrough in the
  fetch adapter. (#144, #150, #154, #158)
- **Type inference:** call-argument types now infer across `extends` fragments,
  from RFC 6570 path-template vars, and from a GraphQL `input.variables` schema. (#114, #117, #122)
- **`@stitchapi/redis`:** a Redis-backed `StitchStore` (`get`/`set`/`incr`/`close`)
  with `fromIoredis` + `fromNodeRedis` driver adapters and even-spaced distributed
  throttling, passing the store conformance kit. (#119)
- **`@stitchapi/nest`:** first-class NestJS integration (ADR 0006) — `seam` as a DI
  primitive, a logger sink bridged to Nest's `Logger`, optional injection tokens,
  an exception filter, SSE, and multi-tenant scoping. (#103, #130)
- **Logger-agnostic `loggerSink(logger, opts?)`** with per-instance `level` and
  `format` hooks. (#143)

### Changed — library

- `StitchResult` exposes `.catch` / `.finally` and runs exactly once. (#141)
- The call argument accepts `params` / `query` when a sibling slot is declared. (#142)

### Removed / Breaking

- **`seam` is the multi-endpoint primitive (ADR 0002):** `defineStitch`, `preset`,
  and `keychain` were removed in favor of `seam` + principal-scoped auth; the
  principal boundary was hardened and `SeamConfig` narrowed. (#66, #92)
- The fluent `Builder` was removed; authoring standardizes on the config-object
  model. (#90)

## [0.7.0] and earlier

Foundational work that established the runtime before the 0.8.0 surface and
causality push:

- **Surfaces & authoring model (ADR 0005, stages 0–4):** a pluggable Surface plugin
  model replacing the closed `kind` union; nested multipart; the streaming-body +
  `onProgress` adapter contract; GraphQL reimplemented as a surface. (#89, #93, #96, #97, #98)
- **Response cache (ADR 0003) + Standard-Schema fingerprint (ADR 0004):** a
  derived-key response cache with in-process request coalescing, with the schema
  fingerprint folded into the cache generation for zero-revalidation. (#74, #80, #81, #85)
- **End-to-end type inference:** `Stitch<T>` from the `output` schema and
  call-argument types from `config.input`. (#72, #77)
- **No side effects by default:** tracing (console / JSONL / OTLP) is off until
  opted in, with safe-by-default sink hardening (header denylist, URL credential
  scrub, body/result truncation). (#58)
- **Engine foundations:** RFC 6570 Level-4 templates, nested query encoding,
  pluggable HTTP adapters, and `url` as an atomic alternative to `baseUrl`/`path`. (#35, #46)
- **Conformance kit:** store / adapter / sink conformance contracts under
  `stitchapi/testing`. (#50, #59)
- **Playground:** the browser Worker runner, handler registration, incremental
  streaming, and the trace → Mermaid DAG wiring.

[Unreleased]: https://github.com/rejifald/StitchAPI/compare/v1.0.0-rc.9...HEAD
[1.0.0-rc.9]: https://github.com/rejifald/StitchAPI/compare/v1.0.0-rc.7...v1.0.0-rc.9
[1.0.0-rc.8]: https://github.com/rejifald/StitchAPI/compare/v1.0.0-rc.7...8233e8d3
[1.0.0-rc.7]: https://github.com/rejifald/StitchAPI/compare/v1.0.0-rc.6...v1.0.0-rc.7
[1.0.0-rc.6]: https://github.com/rejifald/StitchAPI/compare/v1.0.0-rc.5...v1.0.0-rc.6
[1.0.0-rc.5]: https://github.com/rejifald/StitchAPI/compare/v1.0.0-rc.4...v1.0.0-rc.5
[1.0.0-rc.4]: https://github.com/rejifald/StitchAPI/compare/v1.0.0-rc.3...v1.0.0-rc.4
[1.0.0-rc.3]: https://github.com/rejifald/StitchAPI/compare/v1.0.0-rc.2...v1.0.0-rc.3
[1.0.0-rc.2]: https://github.com/rejifald/StitchAPI/compare/v1.0.0-rc.1...v1.0.0-rc.2
[1.0.0-rc.1]: https://github.com/rejifald/StitchAPI/compare/v0.7.0...v1.0.0-rc.1
