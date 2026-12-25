// Fakes for testing code that CALLS a stitch: replace a real stitch with a stand-in that returns a
// canned value (or fails) without touching the network or the runtime. The returned object is the
// same handle a real stitch is (handle.ts), built over canned events instead of the engine, so
// `isStitch()`, a registry, or a Nest `overrideProvider(useValue:…)` accept it. A call spy records
// every invocation. Browser-safe: no `node:*`.
import { compact } from './compact';
import { RAW_BODY, pinSource } from './engine';
import { asStitchError, makeHandle } from './handle';
import { RateLimitError } from './resilience';
import {
    type RedactedStitchConfig,
    type Stitch,
    StitchError,
    type StitchEvent,
    type StitchInput,
    isStitchError,
} from './types';
import { now } from './util';

/** How a spy filter selects recorded calls: a predicate over the call input. */
export type StubMatch = (input: StitchInput) => boolean;

/**
 * The call spy attached to every stub — same shape as {@link MockAdapter}'s spy surface. A call made
 * through a `.with()`-bound stub is recorded here too, with its merged input.
 */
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
            // The live error rides along, so a caller gets the instance the stub was given.
            pinSource(err, error),
            { type: 'done', ok: false, elapsed: 0, attempts: 1, at },
        ];
    }
    return [
        start,
        { type: 'result', data: value as TOut, status, attempts: 1, at },
        { type: 'done', ok: true, elapsed: 0, attempts: 1, at },
    ];
}

// The stub's source for the shared handle: `run()` (the value, or a throw) told as events. Shared by
// stubStitch (run resolves) and failStitch (run rejects).
function assemble<TOut, TIn>(
    run: (input: StitchInput) => TOut | Promise<TOut>,
    opts: StubStitchOptions<TOut>,
): Stitch<TOut, TIn> & StubSpy {
    const { name = 'stub', status = 200, events } = opts;
    const calls: StitchInput[] = [];
    const noop = () => Promise.resolve();

    const handle = makeHandle<TOut>({
        config: () => ({
            name,
            method: 'GET',
            // A real stitch's `__config.kind` is always its surface id; a stub is an http stitch.
            kind: 'http',
            ...opts.config,
        }),
        called: (input) => void calls.push(input),
        async *events(input, _run, flags) {
            let value: TOut | undefined;
            let error: StitchError | undefined;
            try {
                value = await run(input);
            } catch (e) {
                error = asStitchError(e);
            }
            for (const ev of defaultEvents(name, status, value, error, input)) {
                // A stub has no response body: what it returns stands in for one.
                if (flags?.retainRaw && ev.type === 'result')
                    Object.defineProperty(ev, RAW_BODY, { value });
                yield ev;
            }
        },
        // `opts.events` scripts `.stream()` alone. Awaiting still settles from `run`.
        ...(events && {
            async *stream(input: StitchInput) {
                yield* events(input);
            },
        }),
        cache: {
            evict: noop,
            clear: noop,
            keyOf: () => Promise.resolve(undefined),
        },
    });

    const filter = (f?: StubMatch): StitchInput[] =>
        f === undefined ? calls.slice() : calls.filter(f);
    const spy: StubSpy = {
        calls: filter,
        callCount: (f) => filter(f).length,
        reset() {
            calls.length = 0;
        },
    };
    return Object.assign(handle as unknown as Stitch<TOut, TIn>, spy);
}

/**
 * A stub {@link Stitch} that resolves to `impl` (a value, or a function of the call input). The
 * call spy records every invocation. An error `impl` throws arrives as from a real stitch: a
 * {@link StitchError} unchanged, anything else as the `cause` of one. For testing a service/handler
 * that calls a stitch without hitting the network:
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
    return assemble<TOut, TIn>(
        (input) =>
            typeof impl === 'function'
                ? (impl as (i: StitchInput) => TOut | Promise<TOut>)(input)
                : impl,
        opts,
    );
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
