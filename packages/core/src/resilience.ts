// Resilience primitives: retry backoff math, Retry-After parsing, a proactive
// throttle (rate + concurrency, per key), and a timeout wrapper. Dependency-free;
// pacing/cancellation go through the shared `sleep`/`now` helpers from `./util`.
import { compact } from './compact';
import { processWide } from './process-wide';
import type {
    AcquireOptions,
    AdapterResult,
    BackoffOptions,
    CircuitOptions,
    Clock,
    RetryOptions,
    StatusMatch,
    StitchErrorResult,
    StitchStore,
    ThrottleOptions,
} from './types';
// The one VALUE import from `./types` (everything else above is type-only): `RateLimitError`
// extends `StitchError` per CONTRACT.md P10. `types.ts` imports only the leaf helpers `compact`
// and `util` (for `toJSON`'s scrub) at runtime, and neither imports it back — so this edge adds
// no cycle.
import { StitchError } from './types';
import { abortReason, parseDuration, parseRate, systemClock } from './util';

// Named so it identifies itself once minified (`class extends Error {}` would report `'Error'`): the
// error event's `errorType` and the OTLP `error.type` read `name`, the CONTRACT.md P10 discriminator.
export class TimeoutError extends Error {
    override name = 'TimeoutError';
}

/**
 * Normalize a status-match field (a bare number, a number list, a predicate, or unset) into a
 * single predicate — the shared CONTRACT.md P7 matcher every status-match slot runs through
 * (`retry.on`, `throttle.on`, `verdict.accept`, the auth strategies' `refresh`/`refresh.on`, …). Unset →
 * accept nothing.
 */
export function acceptsStatus(
    accept: StatusMatch | undefined,
): (status: number) => boolean {
    if (accept === undefined) return () => false;
    if (typeof accept === 'function') return accept;
    if (typeof accept === 'number') return (status) => status === accept;
    return (status) => accept.includes(status);
}

/**
 * Backoff (ms) BEFORE the given 1-based `attempt` (attempt=2 is the first retry).
 * 'expo' = base * 2^(attempt-2); 'expo-jitter' adds random jitter in [0, computed];
 * 'fixed' = base. Result is clamped to max.
 */
export function backoffDelay(attempt: number, opts?: RetryOptions): number {
    // `expandShorthand` folds a bare curve into the envelope before the engine sees it, but
    // `backoffDelay` is also called directly (tests, the reconnect path), so accept both.
    const b = opts?.backoff;
    const policy: BackoffOptions =
        typeof b === 'string' ? { curve: b } : (b ?? {});
    const kind = policy.curve ?? 'expo-jitter';
    const base = parseDuration(policy.base) ?? 100;
    const max = parseDuration(policy.max) ?? 10_000;
    const exp = Math.max(0, attempt - 2); // attempt 2 -> 2^0
    let delay: number;
    if (kind === 'fixed') {
        delay = base;
    } else {
        const computed = base * 2 ** exp;
        delay = kind === 'expo-jitter' ? Math.random() * computed : computed;
    }
    return Math.min(delay, max);
}

// The HTTP-date spellings (RFC 9110 §5.6.7): IMF-fixdate or RFC 850, then asctime. Nothing else
// may reach `Date.parse`, which reads `+120` as a year.
const HTTP_DATE =
    /^(\w+, \d\d( \w{3} \d{4}|-\w{3}-\d\d) [\d:]{8} GMT|\w{3} \w{3} [ \d]\d [\d:]{8} \d{4})$/;

/**
 * Parse a `Retry-After` header (delta-seconds OR HTTP-date) into ms. A zero, past or malformed
 * value is `undefined`, never `0`, so it cannot beat a configured backoff.
 */
export function parseRetryAfter(
    headerValue?: string,
    clock: Clock = systemClock,
): number | undefined {
    const raw = headerValue?.trim() ?? '';
    const now = clock.now();
    let ms = NaN;
    if (/^\d+$/.test(raw)) ms = Number(raw) * 1000;
    else if (HTTP_DATE.test(raw)) {
        const year = new Date(now).getUTCFullYear();
        const date = raw
            // RFC 850's two-digit year: from 49 years back to 50 ahead of the clock's.
            .replace(
                /-(\d\d) /,
                (_, yy: string) =>
                    `-${year + ((+yy - (year % 100) + 149) % 100) - 49} `,
            )
            // asctime alone ends in a digit. It names no zone and means UTC, not the host's.
            .replace(/\d$/, '$& GMT');
        ms = Date.parse(date) - now;
    }
    return ms > 0 ? ms : undefined; // `NaN` fails the comparison too
}

interface KeyState {
    inFlight: number;
    waiters: (() => void)[]; // FIFO concurrency waiters; each resolves its acquire
    nextGrantAt: number; // earliest time the next rate-limited acquire may proceed
}

// In-process registry of host-pooled limiter state. `pool:'host'` must pool the rate
// budget across SEPARATE stitch() instances hitting the same host even without a shared
// store (throttle.mdx: "'host' pools the budget across every stitch hitting the same
// host"). Closure-local maps can't do that, so host-pooled throttles share their KeyState
// here, keyed by the host. A configured `store` still overrides for cross-process pooling.
//
// Process-wide, not module-local: a process can hold two copies of the engine (the CJS and ESM
// builds side by side, or two installed versions), so a stitch from one and a stitch from another
// would otherwise each draw from a budget of their own and together exceed the host's rate. `/1` is the layout
// number of `KeyState`; bump it when that shape changes. See `processWide`.
const hostStates = (): Map<string, KeyState> =>
    processWide('stitchapi.hostStates/1', Map<string, KeyState>);

/**
 * Proactive limiter. `rate` ("2/s") enforces a minimum spacing between successive
 * acquires for a key; `concurrency` caps simultaneous in-flight holders for a key.
 * `acquire` resolves once a slot is free (reporting how long it waited) and MUST be
 * paired with `release`. Concurrency waiters are served FIFO.
 *
 * With `pool:'host'`, per-key state lives in the module-level `hostStates` registry so the
 * budget pools in-process across independent stitch instances; `pool:'stitch'` (default)
 * keeps state closure-local to this limiter.
 */
export function createThrottle(
    opts?: ThrottleOptions,
    clock: Clock = systemClock,
): {
    acquire(key: string, opts?: AcquireOptions): Promise<{ waited: number }>;
    release(key: string): void;
} {
    const limit = opts?.concurrency;
    const paced = opts?.rate ? parseRate(opts.rate) : undefined;
    const spacing = paced ? paced.per / paced.count : 0; // ms between grants
    const hostPooled = opts?.pool === 'host';
    const states = hostPooled ? hostStates() : new Map<string, KeyState>();

    const stateFor = (key: string): KeyState => {
        let s = states.get(key);
        if (!s) {
            s = { inFlight: 0, waiters: [], nextGrantAt: 0 };
            states.set(key, s);
        }
        return s;
    };

    // Resolves once this acquire holds a concurrency slot (immediately if there is
    // capacity, otherwise when an earlier holder releases). No-op when unbounded.
    const takeSlot = (s: KeyState): Promise<void> => {
        if (limit == null) return Promise.resolve();
        if (s.inFlight < limit) {
            s.inFlight++;
            return Promise.resolve();
        }
        return new Promise<void>((resolve) => s.waiters.push(resolve));
    };

    async function acquire(
        key: string,
        acqOpts?: AcquireOptions,
    ): Promise<{ waited: number }> {
        const s = stateFor(key);
        let waited = 0;
        // A rate-only acquire (a streaming surface — ADR 0005 Decision 12) skips the concurrency
        // slot entirely: it never takes (or, lacking a paired release, holds) one. It still paces
        // on the rate budget below, so opening a stream is counted against the rate limiter.
        if (!acqOpts?.rateOnly) {
            // Only a real concurrency block counts as "waited" — not incidental scheduling
            // jitter — so `waited` (and the 'throttled' event) is deterministic.
            const blocked = limit != null && s.inFlight >= limit;
            const blockStart = clock.now();
            await takeSlot(s); // gate entry on concurrency first
            if (blocked) waited = clock.now() - blockStart;
        }
        if (spacing > 0) {
            // Then pace within the held slot: reserve the next grant time and wait for it.
            const at = Math.max(clock.now(), s.nextGrantAt);
            s.nextGrantAt = at + spacing;
            const wait = at - clock.now();
            if (wait > 0) {
                await clock.sleep(wait);
                waited += wait;
            }
        }
        return { waited };
    }

    function release(key: string): void {
        const s = states.get(key);
        if (!s || limit == null) return;
        const next = s.waiters.shift();
        if (next)
            next(); // hand the held slot directly to the FIFO-next waiter
        else if (s.inFlight > 0) s.inFlight--;
        // Drop a fully-idle key's state so the per-key Map (or the shared `hostStates` registry)
        // doesn't accumulate one entry per ever-seen key over long uptime. Only when nothing is
        // in flight, no one is queued, AND no future rate grant is still reserved — deleting a key
        // whose `nextGrantAt` is in the future would reset its pacing and let the next acquire
        // burst, so a still-pacing key is kept until its reservation lapses.
        if (
            s.inFlight === 0 &&
            s.waiters.length === 0 &&
            s.nextGrantAt <= clock.now()
        )
            states.delete(key);
    }

    const api = { acquire, release };
    // Non-enumerable test probe: the live per-key state Map, so the resource-leak suite can assert
    // an idle key's entry is dropped after its last release. Not on the public return type.
    Object.defineProperty(api, THROTTLE_STATES, {
        value: states,
        enumerable: false,
    });
    return api;
}

/** Internal: keys the non-enumerable per-key state Map probe used by the resource-leak suite. */
export const THROTTLE_STATES = Symbol('stitch.throttle.states');

/**
 * Run `fn` with an AbortSignal that aborts after `ms`. On timeout, reject with TimeoutError and
 * ensure the signal is aborted. If `ms` is undefined, just run `fn` with a non-aborting signal.
 * An optional `linkSignal` (a caller's `AbortSignal`, e.g. on a `download` — ADR 0005 Decision 8)
 * is mirrored onto this attempt: aborting it cancels the call. The listener is cleaned up when `fn`
 * settles; an already-aborted `linkSignal` rejects before `fn` runs.
 *
 * `live` keeps that link after `fn` settles, for a response whose body is still arriving (ADR 0026):
 * the timeout ends at the open, a cancel does not. Nothing removes the listener then, so `linkSignal`
 * must be one that dies with the run, never the caller's own.
 */
export function withTimeout<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    ms?: number,
    linkSignal?: AbortSignal,
    clock: Clock = systemClock,
    live?: boolean,
): Promise<T> {
    const controller = new AbortController();
    let unlink: (() => void) | undefined;
    if (linkSignal) {
        if (linkSignal.aborted) return Promise.reject(abortReason(linkSignal));
        const onAbort = () => {
            controller.abort(linkSignal.reason);
        };
        linkSignal.addEventListener('abort', onAbort, { once: true });
        if (!live)
            unlink = () => {
                linkSignal.removeEventListener('abort', onAbort);
            };
    }
    if (ms == null) {
        const out = fn(controller.signal);
        return unlink ? out.finally(unlink) : out;
    }
    return new Promise<T>((resolve, reject) => {
        const timer = clock.setTimer(() => {
            controller.abort();
            reject(new TimeoutError(`timed out after ${ms}ms`));
        }, ms);
        fn(controller.signal).then(
            (value) => {
                clock.clearTimer(timer);
                unlink?.();
                resolve(value);
            },
            (err) => {
                clock.clearTimer(timer);
                unlink?.();
                reject(err);
            },
        );
    });
}

/** Thrown (and surfaced as an `error` event) when a stitch fast-fails because its breaker is open. */
export class CircuitOpenError extends Error {
    readonly status = 503;
    constructor(message = 'circuit open') {
        super(message);
        this.name = 'CircuitOpenError';
    }
}

/**
 * Thrown (and surfaced as an `error` event) when a stitch runs in **delegate-backoff** mode
 * (`throttle.delegate`) and the response carries a rate-limit status (default `429`). Instead of
 * retrying internally or pacing on the built-in throttle, the engine surfaces the outcome so an
 * OUTER gate/circuit — owned by the host — decides the backoff (issue #145). Carries the structured
 * signal that gate needs on top of what it inherits: the `retryAfter` parsed from `Retry-After`
 * (delta-seconds OR HTTP-date; `undefined` when the header is absent, zero, past or malformed), and
 * the raw `response` so the host can read other rate headers (`X-RateLimit-*`, etc.). The full `response`
 * rides on the live instance only — never the serialized `error` event, nor `JSON.stringify(err)`
 * ({@link RateLimitError.toJSON} adds only `retryAfter` to the base view) — so its `set-cookie` and
 * body cannot leak into a trace sink or a log line.
 *
 * A **subclass of {@link StitchError}** (CONTRACT.md P10): `status`/`attempts`/`body`/`url` are the
 * inherited field set rather than a hand-kept copy, so the one identity survives every consumer —
 * `await` throws it, `.safe()` returns it in `error` (no downgrade to a bare `StitchError`, no
 * reaching through `.cause` for the body), and a `catch (e instanceof StitchError)` sees it like
 * any other failure.
 *
 * ⚠️ Because it IS a `StitchError`, a handler that branches on both **must test this class first** —
 * a leading `instanceof StitchError` arm swallows the delegate signal, which defeats delegating.
 */
export class RateLimitError extends StitchError {
    /**
     * `Retry-After` parsed to ms (delta-seconds OR HTTP-date); `undefined` when the header is
     * absent, or its value is zero, past or malformed. Never `0` when the engine sets it.
     */
    readonly retryAfter: number | undefined;
    /**
     * The rate-limit status that was hit — narrowed from the base's `number | undefined`, since a
     * delegate outcome always has one. `declare` (no emit): the value is the base's, and under
     * `useDefineForClassFields` a real field here would clobber it with `undefined`.
     */
    declare readonly status: number;
    /** The raw response. Non-enumerable (readable, but never copied by a key-enumerating serializer). */
    declare readonly response: AdapterResult;
    constructor(opts: {
        status: number;
        retryAfter?: number | undefined;
        response: AdapterResult;
        attempts?: number | undefined;
        message?: string;
        cause?: unknown;
    }) {
        // Lift the response's `body`/`url` at construction so a caller reads them off the error
        // itself — the inherited fields — without reaching into `.response`.
        super(opts.message ?? `rate limited (HTTP ${opts.status})`, {
            status: opts.status,
            attempts: opts.attempts,
            body: opts.response.body,
            url: opts.response.url,
            cause: opts.cause,
        });
        this.name = 'RateLimitError';
        this.retryAfter = opts.retryAfter;
        Object.defineProperty(this, 'response', { value: opts.response });
    }

    /**
     * The base {@link StitchError.toJSON} view plus `retryAfter` — the one non-secret field this
     * subclass adds. The raw `response` (headers incl. `set-cookie`, body) stays off the JSON.
     */
    override toJSON(): RateLimitErrorResult {
        return compact({ ...super.toJSON(), retryAfter: this.retryAfter });
    }
}

/**
 * The JSON view of a {@link RateLimitError}: the {@link StitchErrorResult} plus `retryAfter` (ms),
 * absent from the JSON when the response carried no parseable `Retry-After`.
 */
export interface RateLimitErrorResult extends StitchErrorResult {
    retryAfter?: number;
}

export type CircuitPhase = 'closed' | 'open' | 'half-open';
/**
 * The breaker state persisted at `circuit:<key>` in the {@link StitchStore}. A shared/durable store
 * (redis, deno-kv, cloudflare-kv) makes this record outlive the process, so the shape has to stay
 * legible across a deploy in BOTH directions — see `read` in {@link createCircuit}.
 */
interface CircuitRecord {
    failures: number; // consecutive failures
    /**
     * Whether the breaker has tripped — the closed/not-closed bit. True across both the `open` and
     * `half-open` phases; the cooldown decides which of the two. Kept SEPARATE from `openedAt`
     * because no timestamp value can also mean "closed": `0` is a legitimate opening time on an
     * injected clock (a default-seeded `manualClock()` starts there — ADR 0010), and overloading it
     * as the closed sentinel made such a breaker read back as closed and never fast-fail.
     */
    tripped: boolean;
    /** Epoch ms (on the injected clock) the breaker tripped — the start of the cooldown window. Meaningful only while `tripped`. */
    openedAt: number;
}

/**
 * House defaults for the two {@link CircuitOptions} knobs. Kept as named constants because the
 * same two numbers are quoted in `CircuitOptions`' JSDoc — the contract a consumer reads — so the
 * doc and the resolution have one place to disagree rather than four.
 */
const DEFAULT_CIRCUIT_FAILURES = 5;
const DEFAULT_CIRCUIT_COOLDOWN_MS = 30_000; // '30s'

/**
 * A store-backed circuit breaker. After `failures` consecutive failures it OPENS:
 * calls fast-fail for `cooldown`, then it goes HALF-OPEN and lets a single trial through —
 * a success closes it, another failure re-opens it. State lives in the StitchStore, so a shared
 * store gives a breaker shared across workers (DESIGN.md §13).
 *
 * `cooldown` is the ONE boundary between open and half-open: the instant the fast-fail window
 * ends is the instant the trial is admitted. Do not add a second timer to "decouple" them — a
 * call is either rejected or admitted, so a phase between the two would have to behave exactly
 * like `open` (reject) or exactly like `closed` (admit freely), and a knob with no observable
 * effect is the bug, not the feature. (This is why `halfOpenAfter` was removed; CONTRACT.md P1.)
 *
 * Both knobs have house defaults — `failures` {@link DEFAULT_CIRCUIT_FAILURES}, `cooldown`
 * {@link DEFAULT_CIRCUIT_COOLDOWN_MS} — so `circuit: { key: 'x' }` builds a working breaker rather
 * than throwing. What P15 forbids is a knob whose effective value nobody can find out; a default
 * stated on `CircuitOptions` and in the docs is found out by reading, the same way
 * `retry.backoff.base` (100ms) and `throttle.lease` are. `circuit` itself stays opt-in, so the
 * declaration — not the threshold — is the decision a reviewer has to see.
 */
export function createCircuit(
    opts: CircuitOptions,
    store: StitchStore,
    fallbackKey: string,
    clock: Clock = systemClock,
): {
    phase(): Promise<CircuitPhase>;
    onSuccess(): Promise<void>;
    onFailure(): Promise<boolean>;
} {
    const failureThreshold = opts.failures ?? DEFAULT_CIRCUIT_FAILURES;
    const cooldown =
        parseDuration(opts.cooldown) ?? DEFAULT_CIRCUIT_COOLDOWN_MS;
    const nsKey = 'circuit:' + (opts.key ?? fallbackKey);

    // Normalize whatever the store hands back — including a record written before `tripped`
    // existed, which encoded "closed" as `openedAt: 0`. Such a record is recognizable by the
    // MISSING flag, not by a value, so reading it the old way can never swallow a genuine
    // `openedAt: 0`. Compatibility runs the other way too, for the window in a rolling deploy where
    // an old instance still reads this key: closing writes `openedAt: 0` rather than dropping the
    // field, so old code sees `tripped: false` ⇒ `openedAt === 0` ⇒ closed, and `tripped: true`
    // ⇒ a real timestamp ⇒ open.
    const read = async (): Promise<CircuitRecord> => {
        const r = (await store.get(nsKey)) as
            Partial<CircuitRecord> | undefined;
        const openedAt = r?.openedAt ?? 0;
        return {
            failures: r?.failures ?? 0,
            tripped: r?.tripped ?? openedAt !== 0,
            openedAt,
        };
    };

    return {
        // Current phase given the clock: closed, open (fast-fail), or half-open (one trial).
        async phase(): Promise<CircuitPhase> {
            const r = await read();
            if (!r.tripped) return 'closed';
            return clock.now() - r.openedAt >= cooldown ? 'half-open' : 'open';
        },
        // A success closes the breaker and clears the failure count.
        async onSuccess(): Promise<void> {
            await store.set(nsKey, {
                failures: 0,
                tripped: false,
                openedAt: 0,
            });
        },
        // A failure increments the count; returns true iff THIS failure opened the breaker.
        async onFailure(): Promise<boolean> {
            const r = await read();
            const failures = r.failures + 1;
            const wasOpen = r.tripped;
            if (wasOpen || failures >= failureThreshold) {
                // (re)open — arm a fresh cooldown window.
                await store.set(nsKey, {
                    failures,
                    tripped: true,
                    openedAt: clock.now(),
                });
                return !wasOpen; // "newly opened" only when it had been closed
            }
            await store.set(nsKey, { failures, tripped: false, openedAt: 0 });
            return false;
        },
    };
}
