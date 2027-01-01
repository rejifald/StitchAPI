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
// The store owns the lifecycle the engine deliberately leaves to a host, so that a
// framework binding only has to mirror snapshots into its own state. Subscribers
// drive it: the first one starts the run, the last one leaving aborts it, and a
// later one starts again. The run's `AbortSignal` reaches the stitch, so an abort
// severs the request. For a streaming surface it consumes `.stream()` and pushes a
// state update as each `delta` arrives — the reactive differentiator over plain
// request/response query libs.
import { secrets } from 'stitchapi';
import type { Stitch, StitchEvent } from 'stitchapi';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * The lifecycle status of a query: what there is to SHOW. Whether a run is in flight is a separate
 * question, answered by {@link StitchQueryResult.isFetching}.
 *
 * - `'idle'`: `enabled: false` and never fetched.
 * - `'pending'`: no data yet. An enabled query reads `pending` from creation.
 * - `'streaming'`: a streaming surface has emitted at least one `delta` but not yet its `result`.
 * - `'success'` / `'error'`: how the last run settled. A refetch that has data on display leaves
 *   the status as it is until the new run settles (or its first `delta` arrives).
 */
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
    /** The validated output (unary) or the latest streamed value (streaming). Kept through a
     * refetch, a failure and a `cancel()`: only a newer value replaces it. */
    readonly data: T | undefined;
    /** The thrown reason on failure (a `StitchError` from core, or any throw), or an error named
     * `AbortError` after `cancel()`. */
    readonly error: unknown;
    /** Accumulated `delta` chunks, in arrival order. Empty for a unary call, or
     * when `mode: 'replace'` (only the latest chunk is kept on `data`). */
    readonly chunks: readonly unknown[];
    /** `true` while any run is in flight, a background refetch included. `status` does not say
     * this: a refetch with data on display reads `success` with `isFetching: true`. */
    readonly isFetching: boolean;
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
    /** Let the first subscriber start the run. Default `true`. Set `false` to start
     * `idle` and fetch only via `refetch()`. */
    readonly enabled?: boolean;
    /** Called with the validated value on success (unary or stream terminal). Replace it later
     * with {@link StitchQuery.setCallbacks}. */
    readonly onSuccess?: (data: T) => void;
    /** Called with the thrown reason on failure. Not called for a `cancel()` or for a run aborted
     * because its last subscriber left. */
    readonly onError?: (error: unknown) => void;
}

/**
 * A subscribable query handle — the shape `useSyncExternalStore` consumes.
 *
 * Creating one has no side effect. Subscribers drive the run, so a framework that mounts, unmounts
 * and mounts again on one handle (React StrictMode, a re-subscribed Svelte store) works without
 * the binding doing anything about it.
 */
export interface StitchQuery<T> {
    /**
     * Register a listener; returns an unsubscribe function. The FIRST subscriber starts the run
     * (when `enabled`, and unless a `refetch()` is already in flight); the LAST one leaving aborts
     * the run in flight. That run publishes nothing: the state returns to what it was before it.
     * The next subscriber starts again.
     */
    subscribe(listener: () => void): () => void;
    /** The current immutable state. Identity-stable between real changes. */
    getSnapshot(): StitchQueryResult<T>;
    /** Abort the in-flight run (if any) and run again, with or without subscribers. The previous
     * `data` stays on display until the new run replaces it. */
    refetch(): void;
    /** Abort the in-flight run and settle as `error` carrying an error named `AbortError`. `data`
     * is kept and `onError` is not called. Does nothing when no run is in flight. */
    cancel(): void;
    /**
     * Replace `onSuccess` and `onError` without re-creating the handle; a callback left out is
     * removed. The object is read when a run SETTLES, not now, so a caller whose callbacks live in
     * something reactive can hand over one object with getters and never call this again.
     */
    setCallbacks(callbacks: {
        readonly onSuccess?: ((data: T) => void) | undefined;
        readonly onError?: ((error: unknown) => void) | undefined;
    }): void;
    /** End the handle for good: abort, drop every listener, and never run again. Optional: an
     * unmount only needs to unsubscribe. */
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
interface StreamableResult<T> {
    stream(): AsyncIterable<StitchEvent<T>>;
}

/** A value the store can both await and stream — core's `StitchResult<T>`. */
type StitchCallResult<T> = PromiseLike<T> & StreamableResult<T>;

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

function freeze<T>(core: Core<T>, isFetching: boolean): StitchQueryResult<T> {
    const { status } = core;
    const state: StitchQueryResult<T> = {
        status,
        data: core.data,
        error: core.error,
        chunks: core.chunks,
        isFetching,
        isPending: status === 'pending',
        isError: status === 'error',
        isSuccess: status === 'success',
        isStreaming: status === 'streaming',
    };
    return Object.freeze(state);
}

const empty = (status: 'idle' | 'pending'): Core<never> => ({
    status,
    data: undefined,
    error: undefined,
    chunks: [],
});

/** One execution of the call. Identity is the staleness guard: only the store's current run may
 * publish. */
interface Run<T> {
    readonly link: LinkedAbort;
    /** What to go back to if the run is dropped before it settles. */
    readonly before: {
        readonly state: StitchQueryResult<T>;
        readonly hasData: boolean;
    };
    settled: boolean;
    /** What to publish next, while chunks wait for the timer in `consume`. */
    waiting: (() => Core<T>) | undefined;
}

// A streaming query in `append` mode publishes a copy of every chunk so far. Copying per chunk makes
// a stream of n chunks cost n², so after this many the chunks that arrive within one frame share a
// copy and a notification. Up to it, every chunk is published as it arrives.
const EAGER_CHUNKS = 1_000;
const FRAME = 16;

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
    const { streaming = false, mode = 'append', enabled = true } = options;

    const subscribers = new Set<{ readonly listener: () => void }>();
    let callbacks: Parameters<StitchQuery<T>['setCallbacks']>[0] = options;
    let state: StitchQueryResult<T> = freeze<T>(
        empty(enabled ? 'pending' : 'idle'),
        false,
    );
    // Whether a value has ever arrived — not `data !== undefined`, because a stitch may resolve to
    // `undefined` (a 204).
    let hasData = false;
    let run: Run<T> | undefined;
    let destroyed = false;

    const inFlight = (): Run<T> | undefined => (run?.settled ? undefined : run);

    function publish(core: Core<T>): void {
        state = freeze(core, inFlight() !== undefined);
        for (const { listener } of subscribers) listener();
    }

    function start(): void {
        if (destroyed) return;
        const superseded = inFlight();
        const current: Run<T> = {
            link: linkAbort(callerSignal(stitch, input)),
            before: superseded?.before ?? { state, hasData },
            settled: false,
            waiting: undefined,
        };
        run = current;
        if (superseded) {
            // The state already reads as fetching; there is nothing new to say.
            superseded.link.abort(abortError('The query was superseded.'));
        } else {
            publish(hasData ? state : empty('pending'));
        }
        // A listener may have cancelled, or refetched, from inside that publish.
        // `void` the promise: errors are folded into state, never unhandled.
        if (run === current) void drive(current);
    }

    async function drive(current: Run<T>): Promise<void> {
        const { link } = current;
        try {
            const call = stitch(withSignal(input, link.signal));
            if (streaming) await consume(current, call.stream());
            else succeed(current, await call, []);
        } catch (error) {
            fail(current, error);
        } finally {
            link.release();
        }
    }

    async function consume(
        current: Run<T>,
        events: AsyncIterable<StitchEvent<T>>,
    ): Promise<void> {
        const collected: unknown[] = [];
        const soFar = (): Core<T> => {
            const chunks = collected.slice();
            return {
                status: 'streaming',
                data: chunks as T,
                error: undefined,
                chunks,
            };
        };
        for await (const event of events) {
            if (run !== current) return;
            // The tail after the terminal event (`done`) is read so the engine can finish, and
            // otherwise ignored.
            if (current.settled) continue;
            if (event.type === 'delta') {
                hasData = true;
                if (mode === 'replace') {
                    publish({
                        status: 'streaming',
                        data: event.chunk as T,
                        error: undefined,
                        chunks: [],
                    });
                    continue;
                }
                collected.push(event.chunk);
                if (current.waiting) continue;
                if (collected.length <= EAGER_CHUNKS) {
                    publish(soFar());
                    continue;
                }
                current.waiting = soFar;
                setTimeout(() => {
                    if (run !== current || current.settled) return;
                    current.waiting = undefined;
                    publish(soFar());
                }, FRAME);
            } else if (event.type === 'result') {
                succeed(current, event.data, collected.slice());
            } else if (event.type === 'error') {
                fail(current, new Error(event.message));
            }
        }
        if (!current.settled)
            fail(current, new Error('The stream ended without a result.'));
    }

    function succeed(current: Run<T>, data: T, chunks: unknown[]): void {
        if (run !== current) return;
        current.settled = true;
        hasData = true;
        publish({ status: 'success', data, error: undefined, chunks });
        const { onSuccess } = callbacks;
        onSuccess?.(data);
    }

    function fail(current: Run<T>, error: unknown): void {
        if (run !== current) return;
        current.settled = true;
        settleAsError(current, error);
        const { onError } = callbacks;
        onError?.(error);
    }

    /** A failure never takes away what is on display. */
    function settleAsError(ended: Run<T>, error: unknown): void {
        const { data, chunks } = ended.waiting?.() ?? state;
        publish({ status: 'error', data, error, chunks });
    }

    /** Drop the in-flight run without publishing it. */
    function abandon(message: string): void {
        const abandoned = inFlight();
        if (!abandoned) return;
        run = undefined;
        ({ state, hasData } = abandoned.before);
        abandoned.link.abort(abortError(message));
    }

    return {
        subscribe(listener) {
            if (destroyed) return () => undefined;
            // An entry per subscription: the same function subscribed twice is two subscribers.
            const entry = { listener };
            subscribers.add(entry);
            if (subscribers.size === 1 && enabled && !inFlight()) start();
            return () => {
                if (subscribers.delete(entry) && subscribers.size === 0)
                    abandon('The query has no subscribers left.');
            };
        },
        getSnapshot() {
            return state;
        },
        refetch() {
            start();
        },
        cancel() {
            const cancelled = inFlight();
            if (!cancelled) return;
            run = undefined;
            const reason = abortError('The query was cancelled.');
            cancelled.link.abort(reason);
            settleAsError(cancelled, reason);
        },
        setCallbacks(next) {
            callbacks = next;
        },
        destroy() {
            destroyed = true;
            subscribers.clear();
            abandon('The query was destroyed.');
        },
    };
}

// ---------------------------------------------------------------------------
// Abort plumbing
// ---------------------------------------------------------------------------

/** An abort reason that reads like a `DOMException` without depending on the DOM: its name is
 * `AbortError`, so consumers can branch on it. */
function abortError(message: string): Error {
    return Object.assign(new Error(message), { name: 'AbortError' });
}

/** A signal of our own that also follows other signals. */
interface LinkedAbort {
    readonly signal: AbortSignal;
    abort(reason?: unknown): void;
    /** Take our listeners off the followed signals. Aborting does this too. */
    release(): void;
}

// By hand rather than `AbortSignal.any`, which React Native lacks. A caller's signal can outlive
// many runs (one per page, say), so every way a run ends has to take its listener off again.
function linkAbort(...sources: (AbortSignal | undefined)[]): LinkedAbort {
    const controller = new AbortController();
    const links: (() => void)[] = [];
    const release = (): void => {
        for (const unlink of links.splice(0)) unlink();
    };
    const abort = (reason?: unknown): void => {
        release();
        controller.abort(reason);
    };
    for (const source of sources) {
        if (!source) continue;
        if (source.aborted) {
            abort(source.reason);
            break;
        }
        const follow = (): void => {
            abort(source.reason);
        };
        source.addEventListener('abort', follow);
        links.push(() => {
            source.removeEventListener('abort', follow);
        });
    }
    return { signal: controller.signal, abort, release };
}

/** Is `input` a call envelope, the object a `signal` slot can live on? */
function isEnvelope(input: unknown): input is { signal?: AbortSignal } {
    return (
        isWalkable(input) &&
        !Array.isArray(input) &&
        !isFn((input as { toJSON?: unknown }).toJSON)
    );
}

/** The caller's own signal, if any: on the input, else bound with `.with()`. */
function callerSignal(
    stitch: unknown,
    input: unknown,
): AbortSignal | undefined {
    const full = inputOf(stitch, input);
    return isEnvelope(full) ? (full.signal ?? undefined) : undefined;
}

/** `input` with `signal` on it. A primitive or an array has nowhere to carry one (only a hand-made
 * stitch-like takes such an input) and goes through as it is. */
function withSignal(input: unknown, signal: AbortSignal): unknown {
    if (input === null || input === undefined) return { signal };
    return isEnvelope(input) ? { ...input, signal } : input;
}

// ---------------------------------------------------------------------------
// The change key — "is this a different input?", for bindings that compare inputs
// ---------------------------------------------------------------------------

/**
 * For binding authors: a string that differs whenever the input differs, so a binding that is
 * handed a fresh literal on every render (React, Vue) re-creates its handle exactly when it should.
 *
 * **It holds RAW SECRET VALUES. Never put it in a query key, never log it, never return it from a
 * binding.** That is the difference from {@link stitchKey}: `stitchKey.input` digests every secret
 * for a key that is persisted and shown in devtools, while this one keeps the raw values so that a
 * changed `Authorization` header is a change. It lives only as a dependency in memory. No binding
 * re-exports it.
 *
 * Deterministic for every input: the runtime-only `signal` / `onProgress` are dropped (an inline
 * `onProgress` is a fresh function each render and would loop), record keys are sorted, a `bigint`
 * is written as its digits plus `n` (`JSON.stringify` throws on it), a function or `undefined` as a
 * bare `u`, and a cycle as a `[Circular]` marker rather than an exception.
 *
 * A value made anew on every render must not be a change on every render, so binary data counts by
 * its content, a large one by its length and a sample of its bytes, and a file by its own fields
 * alone. A binding whose caller swaps files needs an explicit trigger (React's `deps`).
 *
 * Pass the `stitch` too, so that a handle bound with `.with()` to a different input is a change.
 */
export function changeKey(input: unknown, stitch?: unknown): string {
    const full = inputOf(stitch, input);
    if (full === null || full === undefined) return 'null';
    if (typeof full !== 'object' || Array.isArray(full))
        return serialise(full, []);
    const {
        signal: _signal,
        onProgress: _onProgress,
        ...rest
    } = full as { signal?: unknown; onProgress?: unknown } & Record<
        string,
        unknown
    >;
    return serialise(rest, []);
}

function serialise(value: unknown, ancestors: object[]): string {
    if (typeof value === 'bigint') return `${value.toString()}n`;
    if (
        value === undefined ||
        typeof value === 'function' ||
        typeof value === 'symbol'
    )
        return 'u';
    if (typeof value !== 'object' || value === null)
        return JSON.stringify(value);
    if (ArrayBuffer.isView(value)) return sampleOf(value);
    if (
        isFn(
            (value as { [Symbol.asyncIterator]?: unknown })[
                Symbol.asyncIterator
            ],
        )
    )
        return '"[Stream]"';
    if (typeof (value as { toJSON?: unknown }).toJSON === 'function')
        return JSON.stringify(value);
    if (ancestors.includes(value)) return '"[Circular]"';
    ancestors.push(value);
    const out = Array.isArray(value)
        ? `[${value.map((v) => serialise(v, ancestors)).join(',')}]`
        : `{${Object.keys(value)
              .sort()
              .map(
                  (k) =>
                      `${JSON.stringify(k)}:${serialise((value as Record<string, unknown>)[k], ancestors)}`,
              )
              .join(',')}}`;
    ancestors.pop();
    return out;
}

/** Up to 1,024 bytes of `view`, evenly spaced, and its length: the cost does not grow with it. */
function sampleOf(view: ArrayBufferView): string {
    const { buffer, byteOffset, byteLength } = view;
    const bytes = new Uint8Array(buffer, byteOffset, byteLength);
    const step = Math.max(1, byteLength / 1_024);
    const sample: number[] = [];
    for (let i = 0; i < byteLength; i += step)
        sample.push(bytes[Math.floor(i)] ?? 0);
    return `"${tagOf(view)} ${String(byteLength)} ${sample.join()}"`;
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
    operationName?: unknown;
    headers?: unknown;
    auth?: unknown;
}

/** What core hangs on a stitch, non-enumerable, for a key to be built from. A fake or a foreign
 * stitch has none of it, and one from an older core lacks the last two. */
interface KeySource {
    __config?: KeyConfig;
    __rawConfig?: KeyConfig;
    /** The principal of `seam.as(id)`, in clear: digest it. */
    __principal?: unknown;
    /** A call's input merged over what `.with()` bound. Only on a bound handle. */
    __inputOf?: unknown;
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

/** A `url` or `baseUrl` as the call would resolve it now: a function is called, so the key follows
 * the address and not the function's identity (an inline stitch has a new one on every render). One
 * that throws reads as ''; its call fails the same way, so there is no response to key. */
function addressOf(value: unknown): string {
    if (typeof value === 'string') return value;
    if (typeof value !== 'function') return '';
    try {
        const resolved: unknown = (value as () => unknown)();
        return typeof resolved === 'string' ? resolved : '';
    } catch {
        return '';
    }
}

/** The endpoint a config addresses: `url`, else `baseUrl` joined to `path`. */
function endpointOf(cfg: KeyConfig): string {
    const url = addressOf(cfg.url);
    if (url) return url;
    const base = addressOf(cfg.baseUrl);
    const path = addressOf(cfg.path);
    if (!base || !path || base.endsWith('/') || path.startsWith('/'))
        return base + path;
    return `${base}/${path}`;
}

/**
 * Name half of {@link stitchKey}; the namespace carries the contract. Internal —
 * the barrel exports the namespace, not this.
 *
 * The first segment of a derived query key: the stitch's `name` when it has one, otherwise a
 * description of the request it makes. Two nameless stitches share a name when every part below is
 * the same: name two that differ in anything else (an `llm` model, `pick`, `transform`).
 * Space-joined, each part only when it applies:
 *
 * - the surface `kind`, unless it is `http` (`graphql`, `sse`, …);
 * - the `method`, upper-cased, unless it is `GET`;
 * - the endpoint — `url`, else `baseUrl` + `path` — as the public `__config` shows it, so a literal
 *   secret in it reads `REDACTED` (#892);
 * - `doc:<digest>` for a GraphQL `document` and its `operationName`, so two queries on one URL
 *   differ without the query text riding in every key;
 * - `[redacted:<digest>]` of the RAW endpoint when core scrubbed a secret out of the public one;
 * - `address:<digest>` of the endpoint when `url` / `baseUrl` is a function, which is called here.
 *   It must return the same address until the address really changes. One that differs between two
 *   reads in a row is left out, and one that differs over time (a timestamp, a signature) moves the
 *   key with it: give such a stitch a `name`, which takes the address out of the key;
 * - `headers:<digest>` of the static `headers`;
 * - `auth:<name>` of the `auth` strategy;
 * - `'stitch'` when none of that exists (a bare callable with no `__config`).
 *
 * After a `name` or a description alike comes `principal:<digest>` when `seam.as(id)` bound one.
 *
 * NOT in it: which credential `auth` holds. A strategy keeps it private and may rotate it, so two
 * stitches that differ only there share an entry, unless each comes from its own `seam.as(id)`.
 *
 * This is NOT core's `nameOf` (`packages/core/src/engine.ts`): that one names a stitch in traces
 * and errors (`name ?? path ?? 'stitch'`, scrubbed) and has no reason to tell two endpoints
 * apart; this one is a cache identity and must (see #863 for one shared stitch identity).
 */
function nameOf(stitch: unknown): string {
    const s = stitch as KeySource | null | undefined;
    const cfg = s?.__config;
    const name =
        typeof cfg?.name === 'string'
            ? cfg.name
            : describe(cfg ?? {}, s?.__rawConfig ?? cfg ?? {});
    return s?.__principal === undefined
        ? name
        : `${name} principal:${digest(idText(s.__principal))}`;
}

// A principal as text. `seam.as` is typed for strings, and at runtime takes any id. As in core's
// response cache, `1` and `'1'` are two principals, so anything but a string carries its type.
function idText(id: unknown): string {
    if (typeof id === 'string') return id;
    return typeof id === 'object' && id !== null
        ? `\0${stableJson(sanitise(id, 'principal', []))}`
        : `\0${typeof id}:${String(id)}`;
}

function describe(cfg: KeyConfig, raw: KeyConfig): string {
    const parts: string[] = [];
    if (typeof cfg.kind === 'string' && cfg.kind !== 'http')
        parts.push(cfg.kind);
    const method =
        typeof cfg.method === 'string' ? cfg.method.toUpperCase() : 'GET';
    if (method !== 'GET') parts.push(method);
    const endpoint = endpointOf(cfg);
    if (endpoint) parts.push(endpoint);
    if (typeof cfg.document === 'string') {
        const { document, operationName: op } = cfg;
        parts.push(
            `doc:${digest(typeof op === 'string' ? `${document}\0${op}` : document)}`,
        );
    }
    const called = endpointOf(raw);
    if (typeof raw.url === 'function' || typeof raw.baseUrl === 'function') {
        // Read twice: an address that is new on every read would be a new key on every render.
        if (called !== endpoint && endpointOf(raw) === called)
            parts.push(`address:${digest(called)}`);
    } else if (called !== endpoint) parts.push(`[redacted:${digest(called)}]`);
    // Header names are case-insensitive, so two spellings of one name are one header.
    const headers = Object.entries(raw.headers ?? {}).map(
        ([k, v]) => [k.toLowerCase(), v] as const,
    );
    if (headers.length > 0)
        parts.push(
            `headers:${digest(stableJson(Object.fromEntries(headers)))}`,
        );
    if (raw.auth) {
        const { name } = raw.auth as { name?: unknown };
        parts.push(`auth:${typeof name === 'string' ? name : 'custom'}`);
    }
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

const tagOf = (value: object): string =>
    Object.prototype.toString.call(value).slice(8, -1);

const isFn = (value: unknown): boolean => typeof value === 'function';

// The platform objects whose content is not in their own fields: JSON writes two different files
// alike, so their fields never stand for them.
const OPAQUE = new Set([
    'ArrayBuffer',
    'SharedArrayBuffer',
    'Blob',
    'File',
    'FileList',
    'FormData',
    'Headers',
    'Map',
    'ReadableStream',
    'Set',
    'URLSearchParams',
]);

/** Is `value` one of those, a large typed array, or a stream? A key holds a token of the instance
 * for it. A typed array of up to 1 KB passes through instead: it is cheap to compare by content. */
function isOpaque(value: unknown): value is object {
    if (typeof value !== 'object' || value === null) return false;
    if (ArrayBuffer.isView(value))
        return value.byteLength > 1_024 || tagOf(value) === 'DataView';
    return (
        OPAQUE.has(tagOf(value)) ||
        isFn(
            (value as { [Symbol.asyncIterator]?: unknown })[
                Symbol.asyncIterator
            ],
        )
    );
}

// One token per instance, whatever its size. The random part keeps a persisted key of an earlier
// page load from matching an instance of this one.
const tokens = new WeakMap<object, string>();
let issued = 0;
let session = '';

function tokenOf(value: object): { $instance: string } {
    let token = tokens.get(value);
    if (!token) {
        session ||= Math.random().toString(36).slice(2, 12);
        issued += 1;
        token = `${tagOf(value)} ${session}-${String(issued)}`;
        tokens.set(value, token);
    }
    return { $instance: token };
}

// A record or an array — what the key walk descends into. A class instance (a DTO) is walked by its
// own fields, as `JSON.stringify` would. A `Date` and an object with no fields of its own pass
// through as written.
function isWalkable(value: unknown): value is object {
    if (typeof value !== 'object' || value === null) return false;
    if (Array.isArray(value)) return true;
    if (ArrayBuffer.isView(value) || isOpaque(value)) return false;
    const tag = tagOf(value);
    return (
        tag === 'Object' || (tag !== 'Date' && Object.keys(value).length > 0)
    );
}

// What `JSON.stringify` would write for `value`: the result of its `toJSON`, when it has one. A cache
// would call it later, past the redaction, so the walk goes over what it returns. A `Date` stays a
// `Date`, which every cache can hash.
function jsonView(value: unknown): unknown {
    if (typeof value !== 'object' || value === null) return value;
    const { toJSON } = value as { toJSON?: unknown };
    return isFn(toJSON) && tagOf(value) !== 'Date'
        ? (value as { toJSON: () => unknown }).toJSON()
        : value;
}

// A copy of `value` a cache can serialise: every secret-named entry, at any depth, replaced by
// `[redacted:<digest>]`; a `bigint` (which `JSON.stringify` throws on) tagged as
// `{ $bigint: '<digits>' }`; a file, a stream and the like as `{ $instance: '<token>' }`, before
// anything reads their content. A cycle throws: no deterministic key exists for it, and the
// alternative — a fresh random key — refetched on every render.
function sanitise(given: unknown, path: string, ancestors: object[]): unknown {
    if (isOpaque(given)) return tokenOf(given);
    if (ArrayBuffer.isView(given)) return given;
    const value = jsonView(given);
    if (typeof value === 'bigint') return { $bigint: value.toString() };
    if (!isWalkable(value)) return value;
    // Both, as a `toJSON` returns a fresh object each time round a cycle.
    const pair = [given as object, value];
    if (pair.some((v) => ancestors.includes(v)))
        throw new TypeError(
            `stitchKey: the input has a circular reference at ${path || 'its root'}. ` +
                'A query key must be serialisable: pass an acyclic input.',
        );
    ancestors.push(...pair);
    const out = Array.isArray(value)
        ? value.map((v, i) => sanitise(v, `${path}[${i}]`, ancestors))
        : Object.fromEntries(
              Object.entries(value)
                  // Its job is done above; on the copy it would run a second time.
                  .filter(([k, v]) => k !== 'toJSON' || !isFn(v))
                  .map(([k, v]) => {
                      const at = path ? `${path}.${k}` : k;
                      return [
                          k,
                          isSecretName(k)
                              ? redact(v, at, ancestors)
                              : sanitise(v, at, ancestors),
                      ];
                  }),
          );
    ancestors.length -= pair.length;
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

/** The input a call of `stitch` runs with: `input`, over what `.with()` bound. A slot that neither
 * fills is left out, so a bound call keys like the same call written in full. */
function inputOf(stitch: unknown, input: unknown): unknown {
    const merge = (stitch as KeySource | null | undefined)?.__inputOf;
    if (typeof merge !== 'function') return input;
    const full = (merge as (input: unknown) => object)(input ?? undefined);
    const filled = Object.entries(full).filter(
        ([slot, value]) =>
            value !== undefined &&
            (slot === 'body' ||
                !isWalkable(value) ||
                Object.keys(value).length > 0),
    );
    return filled.length > 0 ? Object.fromEntries(filled) : input;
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
 * - reads an object with a `toJSON` as what that returns, a `Date` excepted;
 * - tags a `bigint` as `{ $bigint: '<digits>' }` so the key survives `JSON.stringify`;
 * - replaces a file, a stream, a `Map`, a `FormData`, or binary data over 1 KB with
 *   `{ $instance: '<token>' }`, one token per instance: hold it in state, not inline in a render;
 * - keeps every other value as-is.
 *
 * `null` / `undefined` inputs stay `null`; a primitive input is returned unchanged.
 * A circular input throws a `TypeError` naming the path of the cycle.
 *
 * Given the `stitch` too, it covers the input that `.with()` bound to it.
 */
function keyInputFor(input: unknown, stitch?: unknown): unknown {
    const full = inputOf(stitch, input);
    if (full === null || full === undefined) return null;
    if (typeof full !== 'object' || Array.isArray(full))
        return sanitise(full, '', []);
    const {
        signal: _signal,
        onProgress: _onProgress,
        ...rest
    } = full as { signal?: unknown; onProgress?: unknown } & Record<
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
    return [nameOf(stitch), keyInputFor(input, stitch)];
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
 *   else a description of its request, then a digest of the principal that
 *   `seam.as(id)` bound — for a binding that composes a wider key (a dep list, a
 *   scope prefix) around the stitch's identity.
 * - `stitchKey.input(input, stitch)` is the second segment alone: the redaction step.
 *   The optional `stitch` adds the input that `.with()` bound to it.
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
 * The `queryFn` passes TanStack's `ctx.signal` to the stitch (merged with the
 * input's own `signal`), so a query TanStack cancels severs its request.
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
        queryFn: async (ctx) => {
            // Read once: TanStack's `signal` is a getter that marks the query as abortable.
            const signal = ctx?.signal;
            if (!signal) return stitch(input);
            const link = linkAbort(signal, callerSignal(stitch, input));
            try {
                return await stitch(withSignal(input, link.signal));
            } finally {
                link.release();
            }
        },
    };
}
