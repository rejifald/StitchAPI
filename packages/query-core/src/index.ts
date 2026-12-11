// @stitchapi/query-core — a tiny, framework-agnostic reactive store wrapping a
// StitchAPI call.
//
// A `stitch` (from `stitchapi`) is a typed declarative call: invoking it returns
// a `StitchResult<T>` that is BOTH awaitable (`PromiseLike<T>` → the validated
// output) AND streamable (`.stream()` → an `AsyncGenerator<StitchEvent<T>>`
// carrying `delta` chunks and a terminal `result`/`error`). This package turns
// that one-shot call into a SUBSCRIBABLE store: a `getSnapshot()` / `subscribe()`
// handle that drives React's `useSyncExternalStore` (see `@stitchapi/react`) and,
// later, the equivalent primitives in Vue / Svelte / Solid. It imports NO
// framework and NO `node:*` — its only runtime import is its `stitchapi` peer
// (for the shared secret-key predicate) — so it is browser- and edge-safe.
//
// The store owns the lifecycle the engine deliberately leaves to a host: it runs
// the call under an `AbortController`, publishes status transitions to listeners,
// `cancel()`s by aborting, and `refetch()`es by re-running. For a streaming
// surface it consumes `.stream()` and pushes a state update as each `delta`
// arrives — the reactive differentiator over plain request/response query libs.
import { secrets } from 'stitchapi';
import type { Stitch, StitchEvent, StitchResult } from 'stitchapi';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** The lifecycle status of a query. `'streaming'` is entered when a streaming
 * surface has emitted at least one `delta` but not yet its terminal `result`. */
export type StitchQueryStatus =
    'idle' | 'pending' | 'streaming' | 'success' | 'error';

/**
 * A snapshot of a query's reactive state. Stable by identity between
 * notifications: the store only ever hands out a NEW object when something
 * actually changed, so `useSyncExternalStore` (and `===` checks elsewhere) never
 * tear or loop.
 */
export interface StitchQueryResult<T> {
    readonly status: StitchQueryStatus;
    /** The validated output (unary) or the latest streamed value (streaming). */
    readonly data: T | undefined;
    /** The thrown reason on failure (a `StitchError` from core, or any throw). */
    readonly error: unknown;
    /** Accumulated `delta` chunks, in arrival order. Empty for a unary call, or
     * when `mode: 'replace'` (only the latest chunk is kept on `data`). */
    readonly chunks: readonly unknown[];
    /** `status === 'pending'` — a convenience flag for the common render branch. */
    readonly isPending: boolean;
    /** `status === 'error'`. */
    readonly isError: boolean;
    /** `status === 'success'`. */
    readonly isSuccess: boolean;
    /** `status === 'streaming'`. */
    readonly isStreaming: boolean;
}

/** How a streaming query folds its `delta` chunks into `data`. */
export interface CreateStitchQueryOptions<T> {
    /**
     * Drive the call through `.stream()` and update state per `delta`. Off by
     * default — a unary `await` is the simplest correct path. When a stitch uses
     * a streaming surface (`sse` / `stream`), set this so chunks render as they
     * arrive.
     */
    readonly streaming?: boolean;
    /**
     * For a streaming query, how `data` reflects the stream. `'append'` (default)
     * collects every chunk into `chunks` and sets `data` to the running array.
     * `'replace'` keeps only the latest chunk as `data` (and an empty `chunks`).
     * Ignored for a unary call.
     */
    readonly mode?: 'append' | 'replace';
    /** Run the call immediately on creation. Default `true`. Set `false` to start
     * `idle` and fetch lazily via `refetch()`. */
    readonly enabled?: boolean;
    /** Called with the validated value on success (unary or stream terminal). */
    readonly onSuccess?: (data: T) => void;
    /** Called with the thrown reason on failure. */
    readonly onError?: (error: unknown) => void;
}

/** A subscribable query handle — the shape `useSyncExternalStore` consumes. */
export interface StitchQuery<T> {
    /** Register a listener; returns an unsubscribe function. */
    subscribe(listener: () => void): () => void;
    /** The current immutable state. Identity-stable between real changes. */
    getSnapshot(): StitchQueryResult<T>;
    /** Abort the in-flight run (if any) and re-run from scratch. */
    refetch(): void;
    /** Abort the in-flight run, if any. Leaves the last state in place; the run
     * settles as an `error` carrying the abort reason. */
    cancel(): void;
    /** Abort and drop all listeners — call when the owner unmounts. */
    destroy(): void;
}

// ---------------------------------------------------------------------------
// The structural call contract
// ---------------------------------------------------------------------------

// We accept anything that, when called, returns a `StitchResult`-like value: a
// thenable that also exposes `.stream()`. This is exactly the real `Stitch`
// callable, but stated structurally so a plain fake (a function returning an
// async-iterable-bearing thenable) drives the store in tests without the engine.

/** The minimal streaming surface the store consumes off a call result. */
export interface StreamableResult<T> {
    stream(): AsyncIterable<StitchEvent<T>>;
}

/** A value the store can both await and stream — core's `StitchResult<T>`. */
export type StitchCallResult<T> = PromiseLike<T> & StreamableResult<T>;

/** A callable that produces a {@link StitchCallResult}. Core's `Stitch` satisfies
 * this; so does a hand-written fake in a test. `Input` defaults to `unknown` so
 * an input-less stitch is callable with no argument. */
export type StitchLike<T, Input = unknown> = (
    input?: Input,
) => StitchCallResult<T>;

// ---------------------------------------------------------------------------
// Output/Input inference helpers — recover a stitch's types
// ---------------------------------------------------------------------------

/** The output type of a stitch (or stitch-like callable). */
export type QueryOutput<S> =
    S extends Stitch<infer O, infer _I>
        ? O
        : S extends StitchLike<infer O, infer _I2>
          ? O
          : unknown;

/** The call-argument type of a stitch (or stitch-like callable). */
export type QueryInput<S> =
    S extends Stitch<infer _O, infer I>
        ? I
        : S extends StitchLike<infer _O2, infer I2>
          ? I2
          : unknown;

// ---------------------------------------------------------------------------
// Store implementation
// ---------------------------------------------------------------------------

// `NoInfer` keeps `data` from driving `T`'s inference (so a `data: undefined`
// branch does not collapse `T` to `undefined`). TS ships it as of 5.4.
interface Core<T> {
    status: StitchQueryStatus;
    data: NoInfer<T> | undefined;
    error: unknown;
    chunks: readonly unknown[];
}

const IDLE: StitchQueryResult<never> = freeze<never>({
    status: 'idle',
    data: undefined,
    error: undefined,
    chunks: [],
});

function freeze<T>(partial: Core<T>): StitchQueryResult<T> {
    const { status } = partial;
    const state: StitchQueryResult<T> = {
        status,
        data: partial.data,
        error: partial.error,
        chunks: partial.chunks,
        isPending: status === 'pending',
        isError: status === 'error',
        isSuccess: status === 'success',
        isStreaming: status === 'streaming',
    };
    return Object.freeze(state);
}

/**
 * Create a reactive store around a single stitch call.
 *
 * @param stitch a `Stitch` from `stitchapi` (or any stitch-like callable).
 * @param input  the call argument; pass `undefined` for an input-less stitch.
 * @param options streaming / lifecycle behaviour — see {@link CreateStitchQueryOptions}.
 */
export function createStitchQuery<S extends StitchLike<unknown, never>>(
    stitch: S,
    input: QueryInput<S>,
    options?: CreateStitchQueryOptions<QueryOutput<S>>,
): StitchQuery<QueryOutput<S>>;
export function createStitchQuery<T, Input = unknown>(
    stitch: StitchLike<T, Input>,
    input: Input,
    options?: CreateStitchQueryOptions<T>,
): StitchQuery<T>;
export function createStitchQuery<T>(
    stitch: StitchLike<T>,
    input: unknown,
    options: CreateStitchQueryOptions<T> = {},
): StitchQuery<T> {
    const {
        streaming = false,
        mode = 'append',
        enabled = true,
        onSuccess,
        onError,
    } = options;

    const listeners = new Set<() => void>();
    let state = IDLE as StitchQueryResult<T>;
    let controller: AbortController | undefined;
    // A token guards against a stale run resolving after a newer refetch/cancel:
    // every run captures the token live at start, and only the current run may
    // publish.
    let runToken = 0;
    let destroyed = false;

    function setState(next: StitchQueryResult<T>): void {
        state = next;
        for (const l of listeners) l();
    }

    function abortCurrent(reason?: unknown): void {
        controller?.abort(reason);
        controller = undefined;
    }

    async function runUnary(token: number): Promise<void> {
        try {
            const value = await stitch(input);
            if (token !== runToken || destroyed) return;
            setState(
                freeze<T>({
                    status: 'success',
                    data: value,
                    error: undefined,
                    chunks: [],
                }),
            );
            onSuccess?.(value);
        } catch (error) {
            if (token !== runToken || destroyed) return;
            setState(
                freeze<T>({
                    status: 'error',
                    data: undefined,
                    error,
                    chunks: [],
                }),
            );
            onError?.(error);
        }
    }

    async function runStream(token: number): Promise<void> {
        const collected: unknown[] = [];
        try {
            for await (const event of stitch(input).stream()) {
                if (token !== runToken || destroyed) return;
                if (event.type === 'delta') {
                    if (mode === 'append') {
                        collected.push(event.chunk);
                        setState(
                            freeze<T>({
                                status: 'streaming',
                                data: collected.slice() as unknown as T,
                                error: undefined,
                                chunks: collected.slice(),
                            }),
                        );
                    } else {
                        setState(
                            freeze<T>({
                                status: 'streaming',
                                data: event.chunk as T,
                                error: undefined,
                                chunks: [],
                            }),
                        );
                    }
                } else if (event.type === 'result') {
                    const value = event.data;
                    setState(
                        freeze<T>({
                            status: 'success',
                            data: value,
                            error: undefined,
                            chunks: mode === 'append' ? collected.slice() : [],
                        }),
                    );
                    onSuccess?.(value);
                } else if (event.type === 'error') {
                    const error = new Error(event.message);
                    setState(
                        freeze<T>({
                            status: 'error',
                            data: undefined,
                            error,
                            chunks: mode === 'append' ? collected.slice() : [],
                        }),
                    );
                    onError?.(error);
                }
            }
        } catch (error) {
            if (token !== runToken || destroyed) return;
            setState(
                freeze<T>({
                    status: 'error',
                    data: undefined,
                    error,
                    chunks: mode === 'append' ? collected.slice() : [],
                }),
            );
            onError?.(error);
        }
    }

    function start(): void {
        if (destroyed) return;
        abortCurrent(new DOMExceptionLike('The query was superseded.'));
        const token = ++runToken;
        controller = new AbortController();
        setState(
            freeze<T>({
                status: 'pending',
                data: undefined,
                error: undefined,
                chunks: [],
            }),
        );
        // `void` the promise: errors are folded into state, never unhandled.
        void (streaming ? runStream(token) : runUnary(token));
    }

    if (enabled) start();

    return {
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        getSnapshot() {
            return state;
        },
        refetch() {
            start();
        },
        cancel() {
            // Invalidate the in-flight run so its late resolution can't publish.
            runToken++;
            abortCurrent(new DOMExceptionLike('The query was cancelled.'));
        },
        destroy() {
            destroyed = true;
            runToken++;
            abortCurrent(new DOMExceptionLike('The query was destroyed.'));
            listeners.clear();
        },
    };
}

// A minimal `AbortController.abort(reason)` reason that reads like a DOMException
// without depending on the DOM lib at runtime (browser/edge/node all have
// `Error`). Carries `name: 'AbortError'` so consumers can branch on it.
class DOMExceptionLike extends Error {
    override readonly name = 'AbortError';
    constructor(message: string) {
        super(message);
    }
}

// ---------------------------------------------------------------------------
// TanStack Query interop — the canonical options shape + key derivation
// ---------------------------------------------------------------------------
// The one shared implementation behind every TanStack binding's
// `stitchQueryOptions` (react / vue / svelte / solid / angular). Those bindings
// import from here instead of carrying private copies, so the key format — and
// its secret-redaction guarantees — cannot drift between them. The swr binding
// carries no query-core dependency (CONTRACT.md P9) and forks this derivation;
// `test/support/key-fixtures.ts` is the table both packages' specs assert against.

/**
 * The canonical options object a binding's `stitchQueryOptions(...)` returns —
 * structurally what TanStack Query's `useQuery` / `createQuery` / `injectQuery`
 * consume, WITHOUT importing the library.
 *
 * `queryKey` / `queryFn` — and the `*Options` name itself, which TanStack uses
 * for exactly this shape — are TanStack Query's own vocabulary, kept verbatim
 * as a deliberate standards-interop carve-out (CONTRACT.md P22): this type
 * exists solely to be handed to TanStack, so renaming any part of it would buy
 * a translation seam and nothing else. The name is blessed; do not rename.
 */
export interface StitchQueryOptions<T> {
    queryKey: readonly unknown[];
    queryFn: (ctx?: { signal?: AbortSignal }) => Promise<T>;
}

/** The config slice a key's name derives from. Read off the stitch's public `__config` (endpoints
 * already scrubbed of literal secrets by core) and, for the endpoint alone, off its `__rawConfig`
 * (as written) — see {@link nameOf}. Every field is `unknown` because a fake or a foreign stitch
 * may carry anything there, and a thunk endpoint is stripped from `__config` but not the raw one. */
interface KeyConfig {
    name?: unknown;
    kind?: unknown;
    method?: unknown;
    url?: unknown;
    baseUrl?: unknown;
    path?: unknown;
    document?: unknown;
}

// The key's digest: a 64-bit non-cryptographic hash — cyrb53's two 32-bit multiply/xor-shift
// lanes, both kept, so 64 bits rather than 53 — written as 16 hex chars. Plain `Number` math over
// UTF-16 code units, synchronous, no dependency: it runs unchanged in browsers, React Native and
// Node. Core's `xxh128` (`stitchapi/fingerprint`'s `hash`) was the first candidate and is not used
// here: it needs `TextEncoder` (absent from Hermes before React Native 0.74, and the bindings
// accept 0.70) and BigInt math, which is slow on Hermes, and this runs on every render.
//
// What it protects: a redacted value is shown only as its digest, so a key never carries the secret
// and two different secrets give two different keys. What it does NOT protect: the digest is
// deterministic and unsalted (it has to be, or a persisted key would never match after a reload),
// so anyone who can read a cache can test guesses against it — a low-entropy secret (a PIN, a
// short password, a dictionary word) can be brute-forced from its digest. A high-entropy token
// cannot be recovered from 64 bits. FROZEN: changing it re-keys every persisted cache.
//
// A FORK of the same function lives in `@stitchapi/swr` (no query-core dependency, CONTRACT.md P9);
// `test/support/key-fixtures.ts` pins both to one table.
function digest(text: string): string {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 2654435761);
        h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
    h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
    h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return hex8(h2) + hex8(h1);
}

const hex8 = (n: number): string => (n >>> 0).toString(16).padStart(8, '0');

/** The endpoint a config addresses: `url`, else `baseUrl` joined to `path`. A thunk reads as ''. */
function endpointOf(cfg: KeyConfig): string {
    if (typeof cfg.url === 'string') return cfg.url;
    const base = typeof cfg.baseUrl === 'string' ? cfg.baseUrl : '';
    const path = typeof cfg.path === 'string' ? cfg.path : '';
    if (!base || !path || base.endsWith('/') || path.startsWith('/'))
        return base + path;
    return `${base}/${path}`;
}

/**
 * Name half of {@link stitchKey}; the namespace carries the contract. Internal —
 * the barrel exports the namespace, not this.
 *
 * The first segment of a derived query key: the stitch's `name` when it has one, otherwise a
 * description of the request it makes, so two DIFFERENT nameless stitches never share a cache
 * entry. Space-joined, each part only when it applies:
 *
 * - the surface `kind`, unless it is `http` (`graphql`, `sse`, …);
 * - the `method`, upper-cased, unless it is `GET`;
 * - the endpoint — `url`, else `baseUrl` + `path` — as the public `__config` shows it, so a literal
 *   secret in it reads `REDACTED` (#892);
 * - `doc:<digest>` for a GraphQL `document`, so two queries on one URL differ without the query
 *   text riding in every key;
 * - `[redacted:<digest>]` of the RAW endpoint when core scrubbed a secret out of it, so two
 *   stitches differing only by that secret still differ;
 * - `'stitch'` when none of that exists (a bare callable with no `__config`).
 *
 * This is NOT core's `nameOf` (`packages/core/src/engine.ts`): that one names a stitch in traces
 * and errors (`name ?? path ?? 'stitch'`, scrubbed) and has no reason to tell two endpoints
 * apart; this one is a cache identity and must (see #863 for one shared stitch identity).
 */
function nameOf(stitch: unknown): string {
    const s = stitch as
        { __config?: KeyConfig; __rawConfig?: KeyConfig } | null | undefined;
    const cfg = s?.__config;
    if (!cfg) return 'stitch';
    if (typeof cfg.name === 'string') return cfg.name;
    const parts: string[] = [];
    if (typeof cfg.kind === 'string' && cfg.kind !== 'http')
        parts.push(cfg.kind);
    const method =
        typeof cfg.method === 'string' ? cfg.method.toUpperCase() : 'GET';
    if (method !== 'GET') parts.push(method);
    const endpoint = endpointOf(cfg);
    if (endpoint) parts.push(endpoint);
    if (typeof cfg.document === 'string')
        parts.push(`doc:${digest(cfg.document)}`);
    const raw = s.__rawConfig ? endpointOf(s.__rawConfig) : endpoint;
    if (raw !== endpoint) parts.push(`[redacted:${digest(raw)}]`);
    return parts.length > 0 ? parts.join(' ') : 'stitch';
}

// Names whose VALUES are secrets, at any depth of the input — the header denylist on top of core's
// `secrets.has` predicate (which contributes the secret stems — `token`, `secret`, `apikey`, … —
// and any caller-registered names via `secrets.register`). We redact the value (rather than
// dropping the field) so the key stays stable per secret AND a call that legitimately varies by a
// non-secret field (e.g. `accept-language`) keeps a separate cache entry. Compared
// case-insensitively; the `*-key` suffix rule catches vendor spellings the stems miss (dashes
// defeat the `api_key`/`apikey` stems — `api-key`, `Ocp-Apim-Subscription-Key`, `x-goog-api-key`),
// and `session` catches `x-session-id`. `*-token` / `*-secret` are stems, so `secrets.has` already
// covers them. A few `*-key` headers are not credentials (`Idempotency-Key`, `Sec-WebSocket-Key`,
// `Surrogate-Key`, `X-Cache-Key`) and stay readable. The header rules apply to body, query and
// params keys too: over-redacting there costs readability, never correctness, since a redacted
// value is a digest that still varies the key.
//
// The header rules MIRROR core's `isSecretHeader` (`packages/core/src/util.ts`), which is internal —
// keep the two in step: `test/query.spec.ts` pins the same name table as core's
// `scrub-url-text.spec.ts`.
const SECRET_HEADERS = new Set([
    'authorization',
    'proxy-authorization',
    'cookie',
    'set-cookie',
    'x-api-key',
    'x-auth-token',
]);

function isSecretName(name: string): boolean {
    const k = name.toLowerCase();
    return (
        SECRET_HEADERS.has(k) ||
        (k.endsWith('-key') &&
            !/(idempotency|websocket|surrogate|cache)-key$/.test(k)) ||
        k.includes('session') ||
        secrets.has(k)
    );
}

// A record or an array — what the key walk descends into. A value with its own `toJSON` (a `Date`,
// a `URL`) and a non-record object (a `Map`, a `Blob`, `FormData`) pass through as written: a cache
// serialises them as it always did. A class instance (a DTO) is walked by its own fields, as
// `JSON.stringify` would.
function isWalkable(value: unknown): value is object {
    if (typeof value !== 'object' || value === null) return false;
    if (Array.isArray(value)) return true;
    return (
        typeof (value as { toJSON?: unknown }).toJSON !== 'function' &&
        Object.prototype.toString.call(value) === '[object Object]'
    );
}

// A copy of `value` a cache can serialise: every secret-named entry, at any depth, replaced by
// `[redacted:<digest>]`; a `bigint` (which `JSON.stringify` throws on) tagged as
// `{ $bigint: '<digits>' }`. A cycle throws: no deterministic key exists for it, and the
// alternative — a fresh random key — refetched on every render.
function sanitise(value: unknown, path: string, ancestors: object[]): unknown {
    if (typeof value === 'bigint') return { $bigint: value.toString() };
    if (!isWalkable(value)) return value;
    if (ancestors.includes(value))
        throw new TypeError(
            `stitchKey: the input has a circular reference at ${path || 'its root'}. ` +
                'A query key must be serialisable: pass an acyclic input.',
        );
    ancestors.push(value);
    const out = Array.isArray(value)
        ? value.map((v, i) => sanitise(v, `${path}[${i}]`, ancestors))
        : Object.fromEntries(
              Object.entries(value).map(([k, v]) => {
                  const at = path ? `${path}.${k}` : k;
                  return [
                      k,
                      isSecretName(k)
                          ? redact(v, at, ancestors)
                          : sanitise(v, at, ancestors),
                  ];
              }),
          );
    ancestors.pop();
    return out;
}

// A secret's stand-in: the digest of the value (a string as-is, anything else as sorted-key JSON).
// `null` / `undefined` carry no secret and stay as they are.
function redact(value: unknown, path: string, ancestors: object[]): unknown {
    if (value === null || value === undefined) return value;
    const text =
        typeof value === 'string'
            ? value
            : stableJson(sanitise(value, path, ancestors));
    return `[redacted:${digest(text)}]`;
}

// `JSON.stringify` with every record's keys sorted, so `{ a, b }` and `{ b, a }` digest alike.
// Wrapped in an array so a value JSON cannot write on its own (a function) still yields a string.
function stableJson(value: unknown): string {
    return JSON.stringify([value], (_k, v: unknown) =>
        isWalkable(v) && !Array.isArray(v)
            ? Object.fromEntries(
                  Object.entries(v).sort(([a], [b]) =>
                      a < b ? -1 : a > b ? 1 : 0,
                  ),
              )
            : v,
    );
}

/**
 * Input half of {@link stitchKey}; the namespace carries the contract. Internal —
 * the barrel exports the namespace, not this.
 *
 * Build the value that goes into a cache/query key from a stitch's per-call
 * input — the second segment of a derived query key. Never puts a secret in the key:
 *
 * - drops `signal` / `onProgress` — runtime-only, never-serialised (CONTRACT.md);
 *   `onProgress` in particular churns identity every render, which would refetch
 *   forever if it entered the key;
 * - replaces the VALUE of every secret-named field, at any depth of `headers`, `query`,
 *   `params`, `body` and `variables`, with `[redacted:<digest>]` — a 64-bit digest of the
 *   value, so two different tokens key apart without either reaching a persisted /
 *   devtools-visible key;
 * - tags a `bigint` as `{ $bigint: '<digits>' }` so the key survives `JSON.stringify`;
 * - keeps every other value as-is.
 *
 * `null` / `undefined` inputs stay `null`; a primitive input is returned unchanged.
 * A circular input throws a `TypeError` naming the path of the cycle.
 */
function keyInputFor(input: unknown): unknown {
    if (input === null || input === undefined) return null;
    if (typeof input !== 'object' || Array.isArray(input))
        return sanitise(input, '', []);
    const {
        signal: _signal,
        onProgress: _onProgress,
        ...rest
    } = input as { signal?: unknown; onProgress?: unknown } & Record<
        string,
        unknown
    >;
    return sanitise(rest, '', []);
}

/**
 * Whole-key half of {@link stitchKey}; the namespace carries the contract.
 * Internal — the barrel exports the namespace, not this.
 *
 * Derive the canonical cache/query key for a stitch call: a stable name for the
 * stitch (see {@link nameOf}) plus a sanitised copy of the input (see
 * {@link keyInputFor}). The five TanStack adapters' query keys derive from here,
 * and `@stitchapi/swr`'s `swrKey` is a byte-for-byte fork pinned to it by a shared
 * fixture table, so a stitch keys identically no matter which framework reads it.
 */
function deriveQueryKey(
    stitch: unknown,
    input: unknown,
): readonly [string, unknown] {
    return [nameOf(stitch), keyInputFor(input)];
}

/**
 * The derived-query-key grammar — one namespace for one key. The shape is the
 * house one (`stitchapi`'s `duration`/`size`/`rate` grammars and its `secrets`
 * hatch): one name per dimension, the segment named at the call site, rather
 * than a barrel of verb-prefixed functions for one derivation.
 *
 * A key is a two-segment tuple — a stable name for the stitch, then a sanitised
 * copy of the per-call input — and every binding derives from here, so a stitch
 * keys identically no matter which framework reads it:
 *
 * - `stitchKey.of(stitch, input)` is the whole key, `[name, input]`. This is
 *   what the five TanStack adapters put in `queryKey` and what a caller needs
 *   for invalidation (`queryClient.invalidateQueries({ queryKey: … })`).
 * - `stitchKey.name(stitch)` is the first segment alone — the stitch's `name`,
 *   else its kind, method, endpoint and a digest of its GraphQL document — for a
 *   binding that composes a wider key (a dep list, a scope prefix) around the
 *   stitch's identity.
 * - `stitchKey.input(input)` is the second segment alone: the redaction step.
 *   Runtime-only fields (`signal`, `onProgress`) are dropped and the VALUE of every
 *   secret-named field, at any depth, is replaced by a digest, so a bearer token
 *   cannot reach a persisted or devtools-visible key while two tokens still key apart.
 *
 * **`stitchKey`, not `queryKey`.** TanStack Query owns that word: `queryKey` is
 * the field name on the options object this package builds for it (see
 * {@link StitchQueryOptions}), so a bare `queryKey` export would be one word for
 * two things on the same import path — the exact collision that made the adapter
 * `stitchQueryOptions` rather than `queryOptions`
 * ([ADR 0012](../../../docs/adr/0012-integration-symbol-naming.md)).
 *
 * @see {@link stitchQueryOptions} — the ready-made TanStack POJO, keyed by `of`.
 */
export const stitchKey = {
    of: deriveQueryKey,
    name: nameOf,
    input: keyInputFor,
} as const;

/**
 * Build a TanStack-Query-compatible options object for a stitch, WITHOUT a hard
 * dependency on any `@tanstack/*-query` package — it just returns a POJO. The
 * framework bindings re-export this; pass it straight to `useQuery` /
 * `createQuery` / `injectQuery`:
 *
 * ```ts
 * import { useQuery } from '@tanstack/react-query';
 * import { stitchQueryOptions } from '@stitchapi/react';
 *
 * const { data } = useQuery(stitchQueryOptions(getUser, { params: { id } }));
 * ```
 *
 * The `queryFn` awaits the stitch (the validated output); the `queryKey` is
 * {@link stitchKey}`.of`'s stable, secret-redacted key, so TanStack caches per
 * call without leaking a bearer token into the key or refetching every render.
 *
 * Named `stitchQueryOptions` (not a bare `queryOptions`) because TanStack Query
 * itself exports a `queryOptions` — the bare name would clash on import. See
 * [ADR 0012](../../../docs/adr/0012-integration-symbol-naming.md).
 */
export function stitchQueryOptions<S extends StitchLike<unknown, never>>(
    stitch: S,
    input: QueryInput<S>,
): StitchQueryOptions<QueryOutput<S>>;
export function stitchQueryOptions<T, Input = unknown>(
    stitch: StitchLike<T, Input>,
    input: Input,
): StitchQueryOptions<T>;
export function stitchQueryOptions<T>(
    stitch: StitchLike<T>,
    input: unknown,
): StitchQueryOptions<T> {
    return {
        queryKey: deriveQueryKey(stitch, input),
        queryFn: () => Promise.resolve(stitch(input)),
    };
}

// ---------------------------------------------------------------------------
// Re-exports for binding authors
// ---------------------------------------------------------------------------

export type { Stitch, StitchEvent, StitchResult };
