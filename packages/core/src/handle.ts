// The callable a stitch is: await it, `.safe()`, `.stream()`, `.inspect()`, `.with()` and the rest.
// Built here once, over whatever produces a run's events, so the engine (`makeStitch`), a bound
// `.with()` handle and the testing stub (`test-stub.ts`) cannot drift apart: a member added here
// exists on all three.
import { RUN_INPUT } from './abort';
import { compact } from './compact';
import { ERROR_SOURCE, RAW_BODY, type RunFlags, mergeInput } from './engine';
import {
    type CacheOutcome,
    type DriftFinding,
    type InspectOptions,
    type Inspection,
    type RedactedStitchConfig,
    type ResolvedStitchConfig,
    type RunContext,
    type RunReport,
    type SafeResult,
    type Stitch,
    StitchError,
    type StitchEvent,
    type StitchInput,
    type StitchResult,
    isStitchError,
} from './types';
import { newRunContext, redactSecretsDeep, scrubUrl } from './util';

/** What a handle is built over: something that turns one input into one run's events. */
export interface StitchSource<T> {
    /**
     * The redacted `__config`, asked for once per handle: a name passed to `secrets.register` since
     * the last one was built is redacted on a handle `.with()` makes now.
     */
    config(): RedactedStitchConfig;
    /** The full config, for fragment composition. A stub has none. */
    fullConfig?: ResolvedStitchConfig;
    /** The principal a seam bound (`seam.as(id)`), if any. */
    principal?: string | undefined;
    /** One run of `input` under the identity `run`. Nothing may happen before the first `next()`. */
    events(
        input: StitchInput,
        run: RunContext,
        flags?: RunFlags,
    ): AsyncGenerator<StitchEvent<T>, void>;
    /** What `.stream()` yields, when that is not simply `events`. */
    stream?(input: StitchInput): AsyncGenerator<StitchEvent<T>, void>;
    /** Told of every call as it is made, with its merged input and before anything runs. */
    called?(input: StitchInput): void;
    cache: {
        /** Drop the one entry `input` would hit. */
        evict(input: StitchInput): Promise<void>;
        /** Drop everything this source cached. */
        clear(): Promise<void>;
        keyOf(input: StitchInput): Promise<string | undefined>;
    };
    /**
     * Run for the raw response, as a `cookieSession` login does; traced as a child of `parent` when
     * one is given (ADR 0007). A stub has none.
     */
    raw?(input: StitchInput, parent?: RunContext): Promise<unknown>;
}

// Drain a run to its value, or reject with its error. Every awaiting member goes through here.
async function consume<T>(
    gen: AsyncGenerator<StitchEvent<T>, void>,
): Promise<T> {
    let value: T | undefined;
    let error: Error | undefined;
    for await (const ev of gen) {
        if (ev.type === 'result') value = ev.data;
        else if (ev.type === 'error') error = rebuildError(ev);
    }
    if (error) throw error;
    return value as T;
}

// The never-throwing view of a run already under way. `SafeResult.error` is always a StitchError by
// contract, and the same instance the awaited path rejects with (P10).
const toSafe = <T>(run: Promise<T>): Promise<SafeResult<T>> =>
    run.then(
        (data) => ({ ok: true, data, error: null }),
        (e: unknown) => ({ ok: false, data: null, error: asStitchError(e) }),
    );

// Rebuild the terminal error from an `error` event, honouring the non-enumerable ERROR_SOURCE channel
// (engine.ts). Two kinds ride it: an error that is ALREADY a StitchError is re-surfaced UNCHANGED —
// that covers a delegate-backoff RateLimitError (a subclass since P10, so the caller keeps its class
// identity + `retryAfter`/`response`), a contract-violation StitchError pinned by `.inspect()`'s
// retain path, and the error a stub was told to fail with; a foreign error carrying `.response` is
// flattened into a StitchError carrying the response `body`/`url`. Absent a source, build a
// StitchError from the event's `status`/`attempts`. Shared by `consume` and `drainRun`. `ev.message` is already URL-scrubbed
// (`errEvt`), so every StitchError minted here is; the foreign `source` it carries as `cause` is not.
function rebuildError(ev: Extract<StitchEvent, { type: 'error' }>): Error {
    const source = (ev as { [ERROR_SOURCE]?: Error })[ERROR_SOURCE];
    // `isStitchError`, not `instanceof`: one from another copy of the package passes through too (P10).
    if (isStitchError(source)) return source;
    const res =
        source === undefined
            ? undefined
            : (source as { response?: { body?: unknown; url?: string } })
                  .response;
    if (res !== undefined) {
        return new StitchError(ev.message, {
            status: ev.status,
            attempts: ev.attempts,
            body: res.body,
            url: res.url,
            cause: source,
        });
    }
    // Otherwise a StitchError from the event, carrying any bare transport/internal `source` the engine
    // pinned (an undici UND_ERR_SOCKET / ECONNRESET, a DNS failure, an AbortError, …) as `cause` — so
    // callers can read `err.cause` (and its `.code`) to tell a socket reset from a generic "fetch
    // failed". Absent a source, no cause (unchanged). `cause` is non-enumerable, so it never leaks into
    // a trace sink.
    return new StitchError(
        ev.message,
        compact({ status: ev.status, attempts: ev.attempts, cause: source }),
    );
}

// Build the `Inspection` wrapper (ADR 0016 / ADR 0019): every field enumerable EXCEPT `raw`, which is
// defined non-enumerable so `JSON.stringify(wrapper)`, `{ ...wrapper }`, and trace walkers all skip
// the unredacted body — you reach for `wrapper.raw` deliberately. Mirrors the `__rawConfig`
// discipline. `source` (ADR 0019) rides as a normal enumerable field — it is the interpretant of `raw`.
function makeInspection<T>(
    { value, raw, findings, status, error, source }: Drained<T>,
    opts: InspectOptions | undefined,
): Inspection<T> {
    const wrapper = {
        data: value,
        findings,
        status,
        error,
        source,
    } as Inspection<T>;
    // `enumerable: false` is the whole point; the other descriptor flags default false (the wrapper
    // is transient — nobody reassigns or reconfigures `raw`).
    Object.defineProperty(wrapper, 'raw', {
        value: redactRaw(raw, opts),
        enumerable: false,
    });
    return wrapper;
}

// What one drained run yields the inspect/report assemblers (ADR 0016 / 0019). `source` and `cache`
// are derived from the spine here so both consumers read the same interpretation. `attempts`,
// `timing`, and `waited` are collected for `.report()`; `.inspect()` simply ignores them.
interface Drained<T> {
    findings: DriftFinding[];
    value: T | null;
    raw: unknown;
    status: number;
    error: StitchError | null;
    source: Inspection<T>['source'];
    attempts: number;
    elapsed: number;
    waited: number;
    /** The `phase:'cache'` event detail seen this run, if any (e.g. 'hit', 'miss', 'bypass: …'). */
    cacheDetail: string | undefined;
}

// Drain ONE run off the event spine and gather everything inspect/report need — never throws.
// `findings` collect from every `drift` event; `value`/`status`/`attempts` from the terminal
// `result`; on a hard failure `value` stays `null` and `error` is the rebuilt StitchError. `raw`
// rides the non-enumerable RAW_BODY channel — on the `result` event for a success, on the pinned
// StitchError (recovered via ERROR_SOURCE) for a contract violation; it stays `null` when not
// retained (streaming / cache hit). `source` (ADR 0019) is derived from the spine: a `delta` event
// (the only streaming producer) ⇒ 'stream'; a `phase:'cache'` 'hit…' event ⇒ 'cache'; otherwise
// 'live' (a real request ran — a miss or the default bypass). `ms`/`waited`/`cacheDetail` back the
// `.report()` diagnostics.
async function drainRun<T>(
    gen: AsyncGenerator<StitchEvent<T>, void>,
): Promise<Drained<T>> {
    const findings: DriftFinding[] = [];
    let value: T | null = null;
    let raw: unknown = null;
    let status = 0;
    let error: StitchError | null = null;
    let streamed = false;
    let cacheHit = false;
    let attempts = 0;
    let elapsed = 0;
    let waited = 0;
    let cacheDetail: string | undefined;
    const readRaw = (carrier: object): void => {
        const r = (carrier as { [RAW_BODY]?: unknown })[RAW_BODY];
        if (r !== undefined) raw = r;
    };
    try {
        for await (const ev of gen) {
            if (ev.type === 'drift') findings.push(ev.finding);
            else if (ev.type === 'delta') streamed = true;
            else if (ev.type === 'progress') {
                if (typeof ev.waited === 'number') waited += ev.waited;
                if (ev.phase === 'cache') {
                    cacheDetail = ev.detail;
                    if (ev.detail?.startsWith('hit')) cacheHit = true;
                }
            } else if (ev.type === 'result') {
                value = ev.data;
                status = ev.status;
                attempts = ev.attempts;
                readRaw(ev);
            } else if (ev.type === 'error') {
                if (ev.status !== undefined) status = ev.status;
                attempts = ev.attempts;
                const rebuilt = rebuildError(ev);
                error = asStitchError(rebuilt);
                readRaw(rebuilt);
            } else if (ev.type === 'done') {
                elapsed = ev.elapsed;
                if (ev.attempts) attempts = ev.attempts;
            }
        }
    } catch (e) {
        // A stream that throws mid-drain (not an `error` event) still yields a never-throwing
        // result — surface the throw as `error`, leaving `value` null.
        error = asStitchError(e);
    }
    // `source` precedence (ADR 0019): a streaming surface wins (it can never buffer a body), then a
    // cache hit (the cache stores only `{ value, status }`), else a live request ran.
    const source: Inspection<T>['source'] = streamed
        ? 'stream'
        : cacheHit
          ? 'cache'
          : 'live';
    if (error !== null && attempts === 0) attempts = error.attempts;
    return {
        findings,
        value,
        raw,
        status,
        error,
        source,
        attempts,
        elapsed,
        waited,
        cacheDetail,
    };
}

// P13/P20: the probe opts scalar — `true` ≡ `{ cache: true }` (honour the cache policy);
// `false`/absent is the default fresh, cache-bypassing probe.
function inspectOptions(
    opts: boolean | InspectOptions | undefined,
): InspectOptions | undefined {
    if (opts === true) return { cache: true };
    if (opts === false) return undefined;
    return opts;
}

// ADR 0018: opt-in redaction of `raw` — applied AFTER findings are computed so the diff runs on the
// unredacted body. `raw` is only non-null when a live request ran (streaming / cache hits stay
// null, so redaction is a no-op on null).
function redactRaw(raw: unknown, opts: InspectOptions | undefined): unknown {
    const { redact } = opts ?? {};
    return redact && raw !== null
        ? redactSecretsDeep(raw, Array.isArray(redact) ? redact : undefined)
        : raw;
}

// Map the drained `cacheDetail` to a `CacheOutcome` (ADR 0019). A real `phase:'cache'` event maps
// directly (`hit`/`hit (revalidated)`/`miss`); any runtime-`bypass: …` event also reads as `'bypass'`.
// With no cache event at all the outcome is decided by whether the stitch has a `cache` block:
// `'bypass'` when it does (the default `.report()` probe skipped it), else `'disabled'`.
function cacheOutcome(
    detail: string | undefined,
    hasCacheConfig: boolean,
): CacheOutcome {
    if (detail === 'hit') return 'hit';
    if (detail === 'hit (revalidated)') return 'hit (revalidated)';
    if (detail === 'miss') return 'miss';
    if (detail?.startsWith('bypass')) return 'bypass';
    // No cache event this run (default bypass, or a streaming/uncached path).
    return hasCacheConfig ? 'bypass' : 'disabled';
}

// Coerce any thrown value to a StitchError — a real StitchError passes through unchanged (which
// since P10 includes a delegate-backoff RateLimitError, so `.safe()` hands back the SAME instance
// the awaited path throws: `retryAfter`/`response`/`body` intact, no reaching through `.cause`);
// anything else is wrapped with its message and original `cause`, carrying a numeric `status` off
// the source onto the wrapper. Shared by the safe consumers and the stub.
export function asStitchError(e: unknown): StitchError {
    if (isStitchError(e)) return e;
    // `?.`: a stub may be told to throw `undefined` or `null`.
    const status = (e as { status?: unknown } | null | undefined)?.status;
    return new StitchError(
        scrubUrl(e instanceof Error ? e.message : String(e)),
        {
            ...(typeof status === 'number' ? { status } : {}),
            cause: e,
        },
    );
}

/**
 * Build the handle over `source`, with `bound` (from `.with()`) folded under every call's input. The
 * bound handle runs on the same source, so cookies, throttle and cache persist across both.
 */
export function makeHandle<T>(
    source: StitchSource<T>,
    bound?: StitchInput,
): Stitch<T> {
    const config = source.config();
    // An unbound call's input passes through untouched: the `start` event echoes what was given.
    const resolve = (input?: StitchInput): StitchInput =>
        bound ? mergeInput(bound, input ?? {}) : (input ?? {});
    const enter = (input?: StitchInput): StitchInput => {
        const full = resolve(input);
        source.called?.(full);
        return full;
    };
    const value = (input: StitchInput, run = newRunContext()): Promise<T> =>
        consume(source.events(input, run));
    const stream = (input: StitchInput) => {
        // A copy, so a driver that sets a signal on it (see RUN_INPUT) never writes to the caller's.
        const call = { ...input };
        return Object.defineProperty(
            source.stream?.(call) ?? source.events(call, newRunContext()),
            RUN_INPUT,
            { value: call },
        );
    };
    // `.inspect()` / `.report()` (ADR 0016 / 0018 / 0019): one fresh root run with the raw body
    // retained and the cache bypassed unless asked for. Never throws.
    const probe = async (
        input?: StitchInput,
        rawOpts?: boolean | InspectOptions,
    ) => {
        const opts = inspectOptions(rawOpts);
        const drained = await drainRun(
            source.events(enter(input), newRunContext(), {
                retainRaw: true,
                bypassCache: !opts?.cache,
            }),
        );
        return { drained, seen: makeInspection(drained, opts) };
    };

    const handle = (input?: StitchInput): StitchResult<T> => {
        const full = enter(input);
        // Run at most ONCE and share the promise: attaching a second handler must not repeat the
        // call. `stream()` stays a separate, un-memoised run, its own generator each time.
        let started: Promise<T> | undefined;
        const run = () => (started ??= value(full));
        return {
            then: (onF, onR) => run().then(onF, onR),
            catch: (onR) => run().catch(onR),
            finally: (onF) => run().finally(onF),
            safe: () => toSafe(run()),
            stream: () => stream(full),
        };
    };
    Object.assign(handle, {
        stream: (input?: StitchInput) => stream(enter(input)),
        safe: (input?: StitchInput) => toSafe(value(enter(input))),
        unwrap: (input?: StitchInput) => value(enter(input)),
        inspect: async (
            input?: StitchInput,
            opts?: boolean | InspectOptions,
        ): Promise<Inspection<T>> => (await probe(input, opts)).seen,
        report: async (
            input?: StitchInput,
            opts?: boolean | InspectOptions,
        ): Promise<RunReport<T>> => {
            const { drained, seen } = await probe(input, opts);
            const { attempts, elapsed, waited, cacheDetail } = drained;
            // Assigned onto the wrapper, not spread from it: a spread would drop `raw`.
            return Object.assign(seen, {
                attempts,
                // `waited` is absent when nothing waited, so its absence reads as "no wait".
                timing: waited > 0 ? { elapsed, waited } : { elapsed },
                // The ALREADY-redacted config, never the raw one.
                config,
                cache: cacheOutcome(cacheDetail, config.cache !== undefined),
            });
        },
        with: (more?: StitchInput) => makeHandle(source, resolve(more)),
        invalidate: (input?: StitchInput) => source.cache.evict(resolve(input)),
        // Internal. Run under a supplied identity (ADR 0007): how a composition makes this a step.
        __runWith: (input: StitchInput | undefined, run: RunContext) =>
            value(enter(input), run),
        // The raw runs exist only where the source has them (`cookieSession` probes for the second).
        __raw:
            source.raw &&
            ((input?: StitchInput) => source.raw?.(resolve(input))),
        __rawTraced:
            source.raw &&
            ((input: StitchInput | undefined, parent: RunContext) =>
                source.raw?.(resolve(input), parent)),
    });
    // Neither enumerable nor writable: what the handle is, not what it does.
    const hidden = {
        cache: {
            invalidate: () => source.cache.clear(),
            keyOf: (input?: StitchInput) => source.cache.keyOf(resolve(input)),
        },
        __config: config,
        __rawConfig: source.fullConfig,
        // What a binding needs to key a call (`stitchKey`, `swrKey`), and `__config` cannot say:
        // whose call it is, and the input `.with()` bound, merged under a call's own exactly as a
        // run merges it. Both are as given, secrets included, so a reader digests what it shows.
        // `__inputOf` is absent on an unbound handle, whose input is the call's.
        __principal: source.principal,
        __inputOf: bound && resolve,
        __stitch: true,
    };
    for (const [key, v] of Object.entries(hidden))
        Object.defineProperty(handle, key, { value: v });
    return handle as unknown as Stitch<T>;
}
