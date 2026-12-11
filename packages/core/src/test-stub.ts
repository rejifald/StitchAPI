// Fakes for testing code that CALLS a stitch: replace a real stitch with a stand-in that returns a
// canned value (or fails) without touching the network or the runtime. The returned object is a
// conformant {@link Stitch} — callable, with `.safe`/`.unwrap`/`.stream`/`.with`/`.cache`/
// `__config`/`__stitch` — so `isStitch()`, a registry, or a Nest `overrideProvider(useValue:…)`
// accept it. A call spy records every invocation. Browser-safe: no `node:*`.
import { compact } from './compact';
import { RateLimitError } from './resilience';
import {
    type RedactedStitchConfig,
    type SafeResult,
    type Stitch,
    StitchError,
    type StitchEvent,
    type StitchInput,
    type StitchResult,
    isStitchError,
} from './types';
import { now } from './util';

/** How a spy filter selects recorded calls: a predicate over the call input. */
export type StubMatch = (input: StitchInput) => boolean;

/** The call spy attached to every stub — same shape as {@link MockAdapter}'s spy surface. */
export interface StubSpy {
    /** Every call's input, in order (`{}` when called with no argument), optionally filtered. */
    calls(filter?: StubMatch): StitchInput[];
    /** How many times the stub was invoked (optionally counting only matching inputs). */
    callCount(filter?: StubMatch): number;
    /** Forget all recorded calls. */
    reset(): void;
}

/** Options shared by {@link stubStitch} and {@link failStitch}. */
export interface StubStitchOptions<TOut = unknown> {
    /** `name` reported on `__config` and the synthesized `start` event. Default `'stub'`. */
    name?: string;
    /** `status` reported on the synthesized `result` event. Default `200`. */
    status?: number;
    /** Extra fields merged into the stub's redacted `__config`. */
    config?: Partial<RedactedStitchConfig>;
    /** Override the events `.stream()` yields, instead of the synthesized `start`→`result`/`error`
     *  →`done` sequence. */
    events?: (input: StitchInput) => StitchEvent<TOut>[];
}

/** The stub's success value, or a function of the call input that produces it. */
export type StubImpl<TOut> =
    TOut | ((input: StitchInput) => TOut | Promise<TOut>);

// A thrown StitchError passes through untouched — which since P10 includes a RateLimitError, so a
// stub that rejects with one keeps that identity all the way to `.safe()` and `.stream()` instead of
// being flattened to a bare StitchError the way it was when the two classes were siblings.
// `isStitchError`, not `instanceof`: a StitchError from another copy of the package (the CJS build
// beside the ESM one, or a second installed version) is not an `instanceof` this one (#867).
const toError = (e: unknown): StitchError =>
    isStitchError(e)
        ? e
        : e instanceof Error
          ? new StitchError(e.message, { cause: e })
          : new StitchError(String(e));

// `async` is load-bearing, not style: written as `Promise.resolve(impl(input))` the call is an
// ARGUMENT, so a SYNCHRONOUS throw escaped before there was a chain to catch it — and `.safe()`,
// the never-throws accessor, threw. An async function body turns that throw into a rejection, so
// a sync throw and an async rejection are indistinguishable to every caller (matching the real
// stitch, which reports an adapter's sync throw as `ok: false`).
const resolve = async <TOut>(
    impl: StubImpl<TOut>,
    input: StitchInput,
): Promise<TOut> =>
    typeof impl === 'function'
        ? (impl as (i: StitchInput) => TOut | Promise<TOut>)(input)
        : impl;

function defaultEvents<TOut>(
    name: string,
    status: number,
    value: TOut | undefined,
    error: StitchError | undefined,
    input: StitchInput,
): StitchEvent<TOut>[] {
    const at = now();
    const start: StitchEvent<TOut> = {
        type: 'start',
        name,
        method: 'GET',
        url: '',
        input,
        at,
    };
    if (error) {
        const err: StitchEvent<TOut> = compact({
            type: 'error',
            name: error.name,
            message: error.message,
            attempts: 1,
            at,
            status: error.status,
            // Mirror the engine's delegate-backoff stamp (engine.ts `errEvt`), so a stub that
            // rejects with a RateLimitError yields the same event shape a real 429 would.
            retryAfter:
                error instanceof RateLimitError ? error.retryAfter : undefined,
        });
        return [
            start,
            err,
            { type: 'done', ok: false, elapsed: 0, attempts: 1, at },
        ];
    }
    return [
        start,
        { type: 'result', data: value as TOut, status, attempts: 1, at },
        { type: 'done', ok: true, elapsed: 0, attempts: 1, at },
    ];
}

// Assemble a conformant Stitch around a per-call `run()` (the value, or a throw) and a matching
// event stream. Shared by stubStitch (run resolves) and failStitch (run rejects).
function assemble<TOut, TIn>(
    run: (input: StitchInput) => Promise<TOut>,
    opts: StubStitchOptions<TOut>,
): Stitch<TOut, TIn> & StubSpy {
    const name = opts.name ?? 'stub';
    const status = opts.status ?? 200;
    const calls: StitchInput[] = [];

    const stream = (
        input: StitchInput,
    ): AsyncGenerator<StitchEvent<TOut>, void> => {
        async function* gen(): AsyncGenerator<StitchEvent<TOut>, void> {
            if (opts.events) {
                for (const ev of opts.events(input)) yield ev;
                return;
            }
            let value: TOut | undefined;
            let error: StitchError | undefined;
            try {
                value = await run(input);
            } catch (e) {
                error = toError(e);
            }
            for (const ev of defaultEvents(name, status, value, error, input))
                yield ev;
        }
        return gen();
    };

    const result = (input: StitchInput): StitchResult<TOut> => {
        const settled = (): Promise<TOut> => run(input);
        return {
            then: (onF, onR) => settled().then(onF, onR),
            catch: (onR) => settled().catch(onR),
            finally: (fn) => settled().finally(fn),
            safe: () =>
                settled().then(
                    (data): SafeResult<TOut> => ({
                        ok: true,
                        data,
                        error: null,
                    }),
                    (e: unknown): SafeResult<TOut> => ({
                        ok: false,
                        data: null,
                        error: toError(e),
                    }),
                ),
            stream: () => stream(input),
        };
    };

    const stub = ((input?: StitchInput): StitchResult<TOut> => {
        const inp = input ?? {};
        calls.push(inp);
        return result(inp);
    }) as unknown as Stitch<TOut, TIn> & StubSpy;

    const record = <R>(
        input: StitchInput | undefined,
        fn: (i: StitchInput) => R,
    ): R => {
        const inp = input ?? {};
        calls.push(inp);
        return fn(inp);
    };

    stub.stream = ((input?: StitchInput) =>
        record(input, (i) => stream(i))) as Stitch<TOut, TIn>['stream'];
    stub.safe = ((input?: StitchInput) =>
        record(input, (i) =>
            run(i).then(
                (data): SafeResult<TOut> => ({ ok: true, data, error: null }),
                (e: unknown): SafeResult<TOut> => ({
                    ok: false,
                    data: null,
                    error: toError(e),
                }),
            ),
        )) as Stitch<TOut, TIn>['safe'];
    stub.unwrap = ((input?: StitchInput) =>
        record(input, (i) => run(i))) as Stitch<TOut, TIn>['unwrap'];
    stub.with = ((partial: Partial<StitchInput>) =>
        assemble<TOut, TIn>(
            (i) => run({ ...partial, ...i }),
            opts,
        )) as unknown as Stitch<TOut, TIn>['with'];
    stub.invalidate = () => Promise.resolve();
    Object.defineProperty(stub, 'cache', {
        value: {
            invalidate: () => Promise.resolve(),
            keyOf: () => Promise.resolve(undefined),
        },
    });

    const config: RedactedStitchConfig = {
        name,
        method: 'GET',
        // A real stitch's `__config.kind` is always its surface id; a stub is an http stitch.
        kind: 'http',
        ...opts.config,
    };
    Object.defineProperty(stub, '__config', { value: config });
    Object.defineProperty(stub, '__stitch', { value: true });
    const filter = (f?: StubMatch): StitchInput[] =>
        f === undefined ? calls.slice() : calls.filter(f);
    stub.calls = filter;
    stub.callCount = (f) => filter(f).length;
    stub.reset = () => {
        calls.length = 0;
    };
    return stub;
}

/**
 * A stub {@link Stitch} that resolves to `impl` (a value, or a function of the call input). The
 * call spy records every invocation. For testing a service/handler that calls a stitch without
 * hitting the network:
 *
 * ```ts
 * const getUser = stubStitch({ id: 42, name: 'Ada' });
 * await loadProfile(getUser);            // your code under test
 * expect(getUser.callCount()).toBe(1);
 * expect(getUser.calls()[0]).toEqual({ params: { id: 42 } });
 * ```
 */
export function stubStitch<TOut = unknown, TIn = StitchInput>(
    impl: StubImpl<TOut>,
    opts: StubStitchOptions<TOut> = {},
): Stitch<TOut, TIn> & StubSpy {
    return assemble<TOut, TIn>((input) => resolve(impl, input), opts);
}

/**
 * A stub {@link Stitch} that always fails — `await`/`.unwrap()` reject with a {@link StitchError},
 * `.safe()` resolves to `{ ok: false }`, and `.stream()` yields `start`→`error`→`done`. Pass a
 * message, an `{ status, message }` shape, or a ready {@link StitchError}.
 */
export function failStitch<TOut = unknown, TIn = StitchInput>(
    error: string | StitchError | { status?: number; message?: string },
    opts: StubStitchOptions<TOut> = {},
): Stitch<TOut, TIn> & StubSpy {
    const err = isStitchError(error)
        ? error
        : typeof error === 'string'
          ? new StitchError(error)
          : new StitchError(
                error.message ?? 'stub failure',
                compact({ status: error.status }),
            );
    return assemble<TOut, TIn>(() => Promise.reject(err), opts);
}
