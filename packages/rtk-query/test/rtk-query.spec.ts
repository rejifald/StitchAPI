// @stitchapi/rtk-query behaviour. The adapters are plain framework-agnostic
// functions, so they are driven directly (no Redux store) — plus one real
// `createApi` to prove they compose. Driven by FAKE stitches: no engine, no network.
// By path: the package takes no query-core dependency (CONTRACT.md P9).
import { stitchKey } from '../../query-core/src';
import { stitchQueryFn, stitchStreamUpdater } from '../src';
import type {
    CacheLifecycleApi,
    StitchLike,
    StreamableStitchLike,
} from '../src';

import { configureStore } from '@reduxjs/toolkit';
import { createApi, fakeBaseQuery } from '@reduxjs/toolkit/query';
import { StitchError, stitch } from 'stitchapi';
import type { StitchEvent } from 'stitchapi';
import { describe, expect, test, vi } from 'vitest';

// --- fakes -----------------------------------------------------------------

function unaryStitch<T>(settle: (input: unknown) => Promise<T>): StitchLike<T> {
    return (input?: unknown): PromiseLike<T> => ({
        then: (onf, onr) => settle(input).then(onf, onr),
    });
}

function streamStitch<T>(events: StitchEvent<T>[]): StreamableStitchLike<T> {
    return () => {
        const terminal = events.find((e) => e.type === 'result');
        const value =
            terminal?.type === 'result' ? terminal.data : (undefined as T);
        const promise = Promise.resolve(value);
        return {
            then: (onf, onr) => promise.then(onf, onr),
            stream() {
                return (async function* () {
                    for (const e of events) {
                        await Promise.resolve();
                        yield e;
                    }
                })();
            },
        };
    };
}

/** A mock of the slice of RTK's cache-lifecycle API the updater uses, backed by a
 * real array so we can assert what got pushed. `cacheEntryRemoved` never resolves. */
function mockCache<T>(seed: T[]): {
    data: T[];
    api: CacheLifecycleApi<T[]>;
} {
    const data = seed;
    return {
        data,
        api: {
            updateCachedData: (recipe) => recipe(data),
            cacheDataLoaded: Promise.resolve({ data }),
            cacheEntryRemoved: new Promise<void>(() => {}),
        },
    };
}

// --- stitchQueryFn ---------------------------------------------------------

describe('stitchQueryFn', () => {
    test('returns { data } with the validated output on success', async () => {
        const qfn = stitchQueryFn(unaryStitch(async () => ({ name: 'Ada' })));
        await expect(qfn({ params: { id: '1' } })).resolves.toEqual({
            data: { name: 'Ada' },
        });
    });

    test('returns { error } with a serialisable reason on a throw', async () => {
        class StitcheyError extends Error {
            override name = 'StitchError';
            status = 404;
        }
        const qfn = stitchQueryFn<{ name: string }>(
            unaryStitch(async () => {
                throw new StitcheyError('not found');
            }),
        );
        const result = await qfn({});
        expect(result).toEqual({
            error: { name: 'StitchError', message: 'not found', status: 404 },
        });
        // The error is a plain serialisable object (safe for Redux state).
        expect(result.error && typeof result.error).toBe('object');
    });

    test('preserves the P10 field set — except the unredacted body — across serialisation', async () => {
        class RichError extends Error {
            override name = 'StitchError';
            status = 502;
            attempts = 3;
            body = { error: 'bad gateway', upstream: ['a', 'b'] }; // unredacted upstream data → dropped
            url = 'https://api.example.com/users/1';
        }
        const qfn = stitchQueryFn(
            unaryStitch(async () => {
                throw new RichError('bad gateway');
            }),
        );
        const result = await qfn({});

        expect(result.error).toEqual({
            name: 'StitchError',
            message: 'bad gateway',
            status: 502,
            attempts: 3,
            url: 'https://api.example.com/users/1',
        });
        // The whole error survives a real JSON round trip intact (Redux persistence).
        expect(JSON.parse(JSON.stringify(result.error))).toEqual(result.error);
    });

    test('a real StitchError serialises with no body and a scrubbed url (#893)', async () => {
        const qfn = stitchQueryFn(
            unaryStitch(async () => {
                throw new StitchError('bad gateway', {
                    status: 502,
                    attempts: 1,
                    body: { access_token: 'bsecret893' },
                    url: 'https://u:upass893@api.example.test/x?api_key=qsecret893&a=1',
                });
            }),
        );
        const result = await qfn({});
        expect(result.error).not.toHaveProperty('body');
        const out = JSON.stringify(result.error);
        for (const s of ['bsecret893', 'upass893', 'qsecret893'])
            expect(out).not.toContain(s);
        expect(result.error).toMatchObject({ status: 502, attempts: 1 });
        expect(result.error?.url).toContain('api.example.test');
    });

    test('drops non-JSON-survivable fields and the raw response carrier', async () => {
        const cyclic: Record<string, unknown> = {};
        cyclic['self'] = cyclic;
        class LeakyError extends Error {
            override name = 'RateLimitError';
            status = 429;
            retryAfter = 1000; // plain data → carried
            // The full AdapterResult lives on the thrown instance ONLY (core's rule) —
            // its headers (set-cookie & co.) must never reach Redux state.
            response = {
                status: 429,
                headers: { 'set-cookie': 'secret' },
                body: {},
            };
            onRetry = (): void => {}; // function → dropped
            inner = new RangeError('nested'); // class instance → dropped
            loop = cyclic; // cycle → dropped (JSON.stringify would throw)
        }
        const qfn = stitchQueryFn(
            unaryStitch(async () => {
                throw new LeakyError('rate limited (HTTP 429)');
            }),
        );
        const result = await qfn({});

        expect(result.error).toEqual({
            name: 'RateLimitError',
            message: 'rate limited (HTTP 429)',
            status: 429,
            retryAfter: 1000,
        });
        expect(result.error && 'response' in result.error).toBe(false);
    });

    test('serialises a non-Error throw via String(reason)', async () => {
        const qfn = stitchQueryFn(
            unaryStitch(async () => {
                // eslint-disable-next-line @typescript-eslint/only-throw-error
                throw 'plain string failure';
            }),
        );
        const result = await qfn({});
        expect(result.error).toEqual({
            name: 'Error',
            message: 'plain string failure',
        });
    });
});

describe("stitchQueryFn follows RTK Query's signal (#879)", () => {
    /** A stitch that rejects when its signal aborts, recording its inputs. */
    function abortableStitch(): {
        seen: unknown[];
        stitch: StitchLike<string>;
    } {
        const seen: unknown[] = [];
        const stitch = unaryStitch<string>((input) => {
            seen.push(input);
            const { signal } = input as { signal: AbortSignal };
            return new Promise((_resolve, reject) => {
                signal.addEventListener('abort', () => {
                    reject(signal.reason as Error);
                });
            });
        });
        return { seen, stitch };
    }

    /** A controller whose signal counts the listeners still on it. */
    function counted(): {
        controller: AbortController;
        listeners: () => number;
    } {
        const controller = new AbortController();
        const { signal } = controller;
        const add = vi.spyOn(signal, 'addEventListener');
        const remove = vi.spyOn(signal, 'removeEventListener');
        return {
            controller,
            listeners: () => add.mock.calls.length - remove.mock.calls.length,
        };
    }

    test.each(['rtk', 'caller'] as const)(
        'either signal aborts the call, and both are released: %s',
        async (who) => {
            const { seen, stitch } = abortableStitch();
            const rtk = counted();
            const caller = counted();
            const running = stitchQueryFn(stitch)(
                { params: { id: 1 }, signal: caller.controller.signal },
                { signal: rtk.controller.signal },
            );
            await Promise.resolve(); // `await` calls the stitch's `then` a microtask later
            expect(seen[0]).toMatchObject({ params: { id: 1 } });
            expect(rtk.listeners() + caller.listeners()).toBe(2);
            (who === 'rtk' ? rtk : caller).controller.abort(
                new Error(`${who} left`),
            );
            await expect(running).resolves.toEqual({
                error: { name: 'Error', message: `${who} left` },
            });
            expect(rtk.listeners() + caller.listeners()).toBe(0);
        },
    );

    test('the listeners come off after a success too', async () => {
        const rtk = counted();
        const qfn = stitchQueryFn(unaryStitch(async () => 'ok'));
        await expect(
            qfn(undefined, { signal: rtk.controller.signal }),
        ).resolves.toEqual({ data: 'ok' });
        expect(rtk.listeners()).toBe(0);
    });

    test.each([
        ['a primitive', 'id-1'],
        ['an array', [1, 2]],
    ] as const)('%s arg goes through as it is', async (_label, arg) => {
        const settle = vi.fn(async (_input: unknown) => 'ok');
        await stitchQueryFn(unaryStitch(settle))(arg, {
            signal: new AbortController().signal,
        });
        expect(settle.mock.calls[0]?.[0]).toBe(arg);
    });

    test('aborting a dispatched query severs its request', async () => {
        const { seen, stitch } = abortableStitch();
        const api = createApi({
            baseQuery: fakeBaseQuery(),
            endpoints: (build) => ({
                getUser: build.query<string, { params: { id: string } }>({
                    queryFn: stitchQueryFn(stitch),
                }),
            }),
        });
        const store = configureStore({
            reducer: { [api.reducerPath]: api.reducer },
            middleware: (defaults) => defaults().concat(api.middleware),
        });
        const query = store.dispatch(
            api.endpoints.getUser.initiate({ params: { id: '1' } }),
        );
        await vi.waitFor(() => {
            expect(seen).toHaveLength(1);
        });
        query.abort();
        expect((seen[0] as { signal: AbortSignal }).signal.aborted).toBe(true);
        await query;
        store.dispatch(api.util.resetApiState());
    });
});

// --- stitchStreamUpdater ---------------------------------------------------

describe('stitchStreamUpdater', () => {
    const events: StitchEvent<number>[] = [
        { type: 'delta', chunk: 1, at: 0 },
        { type: 'delta', chunk: 2, at: 0 },
        { type: 'delta', chunk: 3, at: 0 },
        { type: 'result', data: 3, status: 200, attempts: 1, at: 0 },
        { type: 'done', ok: true, elapsed: 1, attempts: 1, at: 0 },
    ];

    test('append mode pushes every delta chunk into the cached array', async () => {
        const { data, api } = mockCache<number>([]);
        await stitchStreamUpdater<number>(streamStitch(events))(undefined, api);
        expect(data).toEqual([1, 2, 3]);
    });

    test('replace mode keeps only the latest chunk', async () => {
        const { data, api } = mockCache<number>([]);
        await stitchStreamUpdater<number>(streamStitch(events), {
            mode: 'replace',
        })(undefined, api);
        expect(data).toEqual([3]);
    });

    test("scalar shorthand: 'replace' ≡ { mode: 'replace' } (P12), and {} is rejected (P20)", async () => {
        const { data, api } = mockCache<number>([]);
        await stitchStreamUpdater<number>(streamStitch(events), 'replace')(
            undefined,
            api,
        );
        expect(data).toEqual([3]);

        // @ts-expect-error — P20: the empty object is not a valid options value;
        // the all-defaults case is omitting the argument.
        stitchStreamUpdater<number>(streamStitch(events), {});
    });

    test('stops when the cache entry is removed, even if the stream never ends', async () => {
        const data: number[] = [];
        const api: CacheLifecycleApi<number[]> = {
            updateCachedData: (recipe) => recipe(data),
            cacheDataLoaded: Promise.resolve({ data }),
            // The entry is evicted (component unmounted) — this must win the race.
            cacheEntryRemoved: Promise.resolve(),
        };
        // A stitch whose stream never completes on its own.
        const neverEnding: StreamableStitchLike<number> = () => ({
            then: (onf) => Promise.resolve(undefined as never).then(onf),
            stream() {
                return (async function* () {
                    await new Promise<void>(() => {});
                    // Unreachable — the promise above never settles, which is the
                    // point (the stream neither yields nor completes). Present so
                    // this reads as a generator to `require-yield`; `never` keeps it
                    // assignable to the AsyncIterable<StitchEvent<number>> contract.
                    yield undefined as never;
                })();
            },
        });

        // Must resolve via cacheEntryRemoved rather than hang on the live stream.
        await expect(
            stitchStreamUpdater<number>(neverEnding)(undefined, api),
        ).resolves.toBeUndefined();
    });
});

// --- #879: abort and errors ------------------------------------------------

describe('stitchStreamUpdater: abort and errors (#879)', () => {
    /** A stream that emits one delta and then waits, recording its input. */
    function openStream(): {
        seen: { signal?: AbortSignal }[];
        stitch: StreamableStitchLike<number>;
        push: (chunk: number) => void;
    } {
        const seen: { signal?: AbortSignal }[] = [];
        let push: (chunk: number) => void = () => undefined;
        const stitch: StreamableStitchLike<number> = (input) => {
            seen.push(input as { signal?: AbortSignal });
            return {
                then: (onf) => Promise.resolve(undefined as never).then(onf),
                async *stream() {
                    yield { type: 'delta', chunk: 1, at: 0 } as const;
                    for (;;) {
                        const chunk = await new Promise<number>(
                            (r) => (push = r),
                        );
                        yield { type: 'delta', chunk, at: 0 } as const;
                    }
                },
            };
        };
        return {
            seen,
            stitch,
            push: (chunk) => {
                push(chunk);
            },
        };
    }

    const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

    test('removing the cache entry aborts the stream and stops patching', async () => {
        const { data, api } = mockCache<number>([]);
        let remove!: () => void;
        const { seen, stitch, push } = openStream();
        const running = stitchStreamUpdater<number>(stitch)(
            { body: { q: 1 } },
            {
                ...api,
                cacheEntryRemoved: new Promise<void>((r) => (remove = r)),
            },
        );
        await tick();
        expect(seen[0]).toMatchObject({ body: { q: 1 } });
        expect(seen[0]?.signal?.aborted).toBe(false);
        expect(data).toEqual([1]);

        remove();
        await running;
        expect(seen[0]?.signal?.aborted).toBe(true);
        push(2);
        await tick();
        expect(data).toEqual([1]);
    });

    test("the input's own signal still aborts the stream", async () => {
        const { api } = mockCache<number>([]);
        const caller = new AbortController();
        const { seen, stitch } = openStream();
        void stitchStreamUpdater<number>(stitch)(
            { signal: caller.signal },
            api,
        );
        await tick();
        caller.abort();
        expect(seen[0]?.signal?.aborted).toBe(true);
    });

    const failing = streamStitch<number>([
        { type: 'delta', chunk: 1, at: 0 },
        {
            type: 'error',
            name: 'chat',
            message: 'HTTP 503',
            errorType: 'RateLimitError',
            status: 503,
            attempts: 2,
            at: 0,
        },
        { type: 'done', ok: false, elapsed: 1, attempts: 2, at: 0 },
    ]);

    test('an error event goes to onError once, keeping the chunks that arrived', async () => {
        const { data, api } = mockCache<number>([]);
        const onError = vi.fn();
        await expect(
            stitchStreamUpdater<number>(failing, { onError })(undefined, api),
        ).resolves.toBeUndefined();
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
        expect(onError.mock.calls[0]?.[0]).toMatchObject({
            name: 'RateLimitError',
            message: 'HTTP 503',
            status: 503,
            attempts: 2,
        });
        expect(data).toEqual([1]);
    });

    test('without onError, an error event ends the stream and does not reject', async () => {
        const { data, api } = mockCache<number>([]);
        await expect(
            stitchStreamUpdater<number>(failing)(undefined, api),
        ).resolves.toBeUndefined();
        expect(data).toEqual([1]);
    });

    test('a THROWN reason goes to onError when given, and rejects otherwise', async () => {
        const { api } = mockCache<number>([]);
        const boom = new Error('boom');
        const throwing: StreamableStitchLike<number> = () => {
            throw boom;
        };
        const onError = vi.fn();
        await expect(
            stitchStreamUpdater<number>(throwing, { onError })(undefined, api),
        ).resolves.toBeUndefined();
        expect(onError.mock.calls).toEqual([[boom]]);
        await expect(
            stitchStreamUpdater<number>(throwing)(undefined, api),
        ).rejects.toBe(boom);
    });

    test('a rejected cacheDataLoaded still rejects, and is not an onError', async () => {
        const { api } = mockCache<number>([]);
        const gone = new Error('removed before it loaded');
        const onError = vi.fn();
        await expect(
            stitchStreamUpdater<number>(failing, { onError })(undefined, {
                ...api,
                cacheDataLoaded: Promise.reject(gone),
            }),
        ).rejects.toBe(gone);
        expect(onError).not.toHaveBeenCalled();
    });

    test('an error caused by the removal itself is not reported', async () => {
        const { api } = mockCache<number>([]);
        let remove!: () => void;
        // Behaves like core: an abort surfaces as an `error` event.
        const abortable: StreamableStitchLike<number> = (input) => ({
            then: (onf) => Promise.resolve(undefined as never).then(onf),
            async *stream() {
                const { signal } = input as { signal: AbortSignal };
                await new Promise<void>((r) => {
                    signal.addEventListener('abort', () => {
                        r();
                    });
                });
                yield {
                    type: 'error',
                    name: 'chat',
                    message: 'aborted',
                    attempts: 1,
                    at: 0,
                } as const;
            },
        });
        const onError = vi.fn();
        const running = stitchStreamUpdater<number>(abortable, { onError })(
            undefined,
            {
                ...api,
                cacheEntryRemoved: new Promise<void>((r) => (remove = r)),
            },
        );
        await tick();
        remove();
        await expect(running).resolves.toBeUndefined();
        await tick(); // a late rejection would fail the run as unhandled
        expect(onError).not.toHaveBeenCalled();
    });
});

// --- composition with createApi -------------------------------------------

describe('createApi composition', () => {
    test('both adapters slot into a real endpoint definition', () => {
        const api = createApi({
            baseQuery: fakeBaseQuery(),
            endpoints: (build) => ({
                getUser: build.query<{ name: string }, { id: string }>({
                    queryFn: stitchQueryFn(
                        unaryStitch(async () => ({ name: 'Ada' })),
                    ),
                }),
                chat: build.query<number[], void>({
                    queryFn: () => ({ data: [] }),
                    onCacheEntryAdded: stitchStreamUpdater<number>(
                        streamStitch([
                            { type: 'delta', chunk: 1, at: 0 },
                            {
                                type: 'result',
                                data: 1,
                                status: 200,
                                attempts: 1,
                                at: 0,
                            },
                        ]),
                    ),
                }),
            }),
        });
        expect(api.reducerPath).toBe('api');
        expect(typeof api.reducer).toBe('function');
    });
});

// --- a long stream ---------------------------------------------------------

describe('stitchStreamUpdater: a long stream', () => {
    const deltas = (n: number): StitchEvent<number>[] =>
        Array.from({ length: n }, (_, chunk) => ({
            type: 'delta',
            chunk,
            at: 0,
        }));
    const run = async (
        events: StitchEvent<number>[],
        options?: Parameters<typeof stitchStreamUpdater>[1],
    ) => {
        const { data, api } = mockCache<number>([]);
        const update = vi.spyOn(api, 'updateCachedData');
        await stitchStreamUpdater(streamStitch(events), options)(null, api);
        return { data, updates: update.mock.calls.length };
    };

    test('patches the cache per chunk up to 1,000, then in batches', async () => {
        expect((await run(deltas(1_000))).updates).toBe(1_000);
        const { data, updates } = await run(deltas(20_000));
        expect(updates).toBeLessThan(2_000);
        expect(data).toEqual(Array.from({ length: 20_000 }, (_, i) => i));
    });

    test('a waiting batch goes in without another chunk', async () => {
        const { data, api } = mockCache<number>([]);
        const stitch: StreamableStitchLike<number> = () => ({
            then: () => Promise.reject(new Error('never awaited')),
            async *stream() {
                yield* deltas(1_500);
                await new Promise(() => undefined);
            },
        });
        void stitchStreamUpdater(stitch)(null, api);
        await vi.waitFor(() => {
            expect(data).toHaveLength(1_500);
        });
    });

    /** Yields 1,500 chunks at once, calls `then`, and ends with an error. */
    const cutAfter =
        (then: () => void): StreamableStitchLike<number> =>
        () => ({
            then: () => Promise.reject(new Error('never awaited')),
            async *stream() {
                yield* deltas(1_500);
                then();
                await Promise.resolve();
                throw new Error('cut');
            },
        });

    test("the caller's own abort keeps every chunk that came before it", async () => {
        const mine = new AbortController();
        const { data, api } = mockCache<number>([]);
        const chat = cutAfter(() => {
            mine.abort();
        });
        const onError = vi.fn();
        await stitchStreamUpdater(chat, { onError })(
            { signal: mine.signal },
            api,
        );
        expect(data).toHaveLength(1_500);
    });

    test('nothing is patched once the entry is removed', async () => {
        const { data, api } = mockCache<number>([]);
        let remove = (): void => undefined;
        await stitchStreamUpdater(
            cutAfter(() => {
                remove();
            }),
            { onError: vi.fn() },
        )(null, {
            ...api,
            cacheEntryRemoved: new Promise<void>((r) => (remove = r)),
        });
        await new Promise((r) => setTimeout(r, 30));
        expect(data).toHaveLength(1_000);
    });

    test('a failed stream keeps every chunk, and reports after them', async () => {
        const onError = vi.fn();
        const { data } = await run(
            [
                ...deltas(1_500),
                {
                    type: 'error',
                    name: 'chat',
                    message: 'broke',
                    attempts: 1,
                    at: 0,
                },
            ],
            { onError },
        );
        expect(data).toHaveLength(1_500);
        expect(onError).toHaveBeenCalledOnce();
    });

    test('`replace` still patches per chunk', async () => {
        const { data, updates } = await run(deltas(1_500), 'replace');
        expect(updates).toBe(1_500);
        expect(data).toEqual([1_499]);
    });
});

// --- the documented cache-key recipe ---------------------------------------

describe('serializeQueryArgs with stitchKey.input', () => {
    test('digests a secret in the cache key; `originalArgs` keeps the argument', async () => {
        const api = createApi({
            baseQuery: fakeBaseQuery(),
            endpoints: (build) => ({
                me: build.query<string, { headers: Record<string, string> }>({
                    queryFn: stitchQueryFn(unaryStitch(async () => 'ok')),
                    serializeQueryArgs: ({ queryArgs }) =>
                        stitchKey.input(queryArgs) as object,
                }),
            }),
        });
        const store = configureStore({
            reducer: { [api.reducerPath]: api.reducer },
            middleware: (getDefault) => getDefault().concat(api.middleware),
        });
        const get = (authorization: string) =>
            store.dispatch(
                api.endpoints.me.initiate({ headers: { authorization } }),
            );
        await get('tok-a');
        await get('tok-b');
        const { queries } = store.getState()[api.reducerPath];
        const keys = Object.keys(queries);
        expect(keys).toHaveLength(2);
        expect(keys.join()).not.toContain('tok-');
        expect(JSON.stringify(queries)).toContain('tok-a');
    });
});

describe('a signal bound with .with()', () => {
    test("ends the call, beside RTK Query's own", async () => {
        const mine = new AbortController();
        const waiting = stitch({
            name: 'wait',
            url: 'https://h.test/x',
            adapter: (req) =>
                new Promise((_, reject) => {
                    req.signal?.addEventListener('abort', () => {
                        reject(req.signal?.reason as Error);
                    });
                }),
        });
        const run = stitchQueryFn(waiting.with({ signal: mine.signal }))(
            {},
            { signal: new AbortController().signal },
        );
        mine.abort(new Error('mine'));
        expect(await run).toMatchObject({ error: { message: 'mine' } });
    });
});
