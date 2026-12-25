// @stitchapi/vue composable behaviour, driven inside a manual `effectScope` —
// no component mount, no jsdom. The composables read core through a `shallowRef`,
// and the core publishes synchronously on each transition, so a `flush()` (one
// awaited microtask) is enough to settle the fake stitch's resolved promises.
// Driven by FAKE stitches — no engine, no network.
import * as vueApi from '../src';
import {
    type VueUseStitchOptions,
    stitchQueryOptions,
    useStitch,
    useStitchStream,
} from '../src';

import type { StitchLike } from '@stitchapi/query-core';
import { stitch } from 'stitchapi';
import type { StitchEvent } from 'stitchapi';
import { describe, expect, test, vi } from 'vitest';
import { type EffectScope, effectScope, ref } from 'vue';

// --- fakes -----------------------------------------------------------------

function unaryStitch<T>(
    settle: (input: unknown) => Promise<T>,
    config?: { name?: string; path?: string; url?: string },
): StitchLike<T> {
    const fn = (input?: unknown): ReturnType<StitchLike<T>> => {
        const promise = settle(input);
        return {
            then: (onf, onr) => promise.then(onf, onr),
            stream() {
                return (async function* () {
                    const value = await promise;
                    yield {
                        type: 'result',
                        data: value,
                        status: 200,
                        attempts: 1,
                        at: 0,
                    } satisfies StitchEvent<T>;
                })();
            },
        };
    };
    if (config) (fn as { __config?: unknown }).__config = config;
    return fn;
}

function streamStitch<T>(events: StitchEvent<T>[]): StitchLike<T> {
    return (): ReturnType<StitchLike<T>> => {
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

// Run `body` inside a disposable reactive scope so `onScopeDispose` fires on
// teardown, exactly as a component unmount would drive it.
function withScope<R>(body: () => R): { result: R; scope: EffectScope } {
    const scope = effectScope();
    const result = scope.run(body) as R;
    return { result, scope };
}

// Let queued microtasks (the fake's resolved promises + the store's sync
// publishes) drain. A handful of turns covers an async generator's per-yield
// awaits.
async function flush(turns = 6): Promise<void> {
    for (let i = 0; i < turns; i++) await Promise.resolve();
}

// --- useStitch -------------------------------------------------------------

describe('useStitch', () => {
    test('transitions pending → success', async () => {
        const stitch = unaryStitch(async () => ({ name: 'Ada' }));
        const { result, scope } = withScope(() =>
            useStitch(stitch, { params: { id: '1' } }),
        );

        // The store starts a run synchronously on creation.
        expect(result.isPending.value).toBe(true);
        expect(result.data.value).toBeUndefined();

        await flush();
        expect(result.isSuccess.value).toBe(true);
        expect(result.data.value).toEqual({ name: 'Ada' });
        scope.stop();
    });

    test('transitions to error on rejection', async () => {
        const stitch = unaryStitch<{ name: string }>(async () => {
            throw new Error('nope');
        });
        const { result, scope } = withScope(() => useStitch(stitch, {}));

        await flush();
        expect(result.isError.value).toBe(true);
        expect((result.error.value as Error).message).toBe('nope');
        scope.stop();
    });

    test('refetch re-runs the call', async () => {
        let n = 0;
        const stitch = unaryStitch(async () => ({ name: `v${++n}` }));
        const { result, scope } = withScope(() => useStitch(stitch, {}));

        await flush();
        expect(result.data.value).toEqual({ name: 'v1' });

        result.refetch();
        await flush();
        expect(result.data.value).toEqual({ name: 'v2' });
        scope.stop();
    });

    test('changing input (reactive) re-fetches on a new structural key', async () => {
        const stitch = unaryStitch(async (input) => ({
            name: `id-${(input as { params: { id: string } }).params.id}`,
        }));
        const id = ref('1');
        const { result, scope } = withScope(() =>
            // Getter input so the `watch` on the structural key picks up changes.
            useStitch(stitch, () => ({ params: { id: id.value } })),
        );

        await flush();
        expect(result.data.value).toEqual({ name: 'id-1' });

        id.value = '2';
        await flush(); // let the `watch` callback rebuild + the new run settle
        expect(result.data.value).toEqual({ name: 'id-2' });
        scope.stop();
    });

    test('enabled:false starts idle and only runs on refetch', async () => {
        const stitch = unaryStitch(async () => ({ name: 'lazy' }));
        const { result, scope } = withScope(() =>
            useStitch(stitch, {}, { enabled: false }),
        );

        await flush();
        expect(result.status.value).toBe('idle');
        expect(result.data.value).toBeUndefined();

        result.refetch();
        await flush();
        expect(result.isSuccess.value).toBe(true);
        expect(result.data.value).toEqual({ name: 'lazy' });
        scope.stop();
    });

    test('onScopeDispose tears down: no publish after scope.stop()', async () => {
        // A never-resolving stitch: if teardown leaks, a late resolve would flip
        // state. We stop the scope mid-flight and assert state is frozen.
        let release: (v: { name: string }) => void = () => {};
        const stitch = unaryStitch<{ name: string }>(
            () => new Promise((res) => (release = res)),
        );
        const { result, scope } = withScope(() => useStitch(stitch, {}));

        expect(result.isPending.value).toBe(true);
        scope.stop(); // fires onScopeDispose → destroy()
        release({ name: 'too-late' });
        await flush();
        // destroy() invalidates the run token, so the resolution can't publish.
        expect(result.isPending.value).toBe(true);
        expect(result.data.value).toBeUndefined();
    });

    test('forwards onSuccess to the underlying query', async () => {
        let received: unknown;
        const { scope } = withScope(() =>
            useStitch(
                unaryStitch(async () => ({ id: 7 })),
                {},
                {
                    onSuccess: (d) => {
                        received = d;
                    },
                },
            ),
        );

        await flush();
        expect(received).toEqual({ id: 7 });
        scope.stop();
    });

    test('forwards onError to the underlying query', async () => {
        let received: unknown;
        const boom = new Error('nope');
        const { scope } = withScope(() =>
            useStitch<{ id: number }>(
                unaryStitch(async () => {
                    throw boom;
                }),
                {},
                {
                    onError: (e) => {
                        received = e;
                    },
                },
            ),
        );

        await flush();
        expect(received).toBe(boom);
        scope.stop();
    });
});

// --- useStitchStream -------------------------------------------------------

describe('useStitchStream', () => {
    test('re-renders as delta chunks arrive, then settles success', async () => {
        const events: StitchEvent<number[]>[] = [
            { type: 'delta', chunk: 1, at: 0 },
            { type: 'delta', chunk: 2, at: 0 },
            { type: 'delta', chunk: 3, at: 0 },
            {
                type: 'result',
                data: [1, 2, 3],
                status: 200,
                attempts: 1,
                at: 0,
            },
            { type: 'done', ok: true, elapsed: 1, attempts: 1, at: 0 },
        ];
        const { result, scope } = withScope(() =>
            useStitchStream(streamStitch(events), undefined),
        );

        // First chunk lands → streaming with [1].
        await flush(2);
        expect(result.isStreaming.value).toBe(true);
        expect(result.chunks.value).toEqual([1]);

        // All chunks accumulate and the stream settles to success. The generator
        // awaits a microtask per yield, so drain generously.
        await flush(12);
        expect(result.chunks.value).toEqual([1, 2, 3]);
        expect(result.isSuccess.value).toBe(true);
        scope.stop();
    });

    test('replace mode keeps only the latest chunk on data', async () => {
        const events: StitchEvent<number>[] = [
            { type: 'delta', chunk: 10, at: 0 },
            { type: 'delta', chunk: 20, at: 0 },
            { type: 'result', data: 20, status: 200, attempts: 1, at: 0 },
        ];
        const { result, scope } = withScope(() =>
            useStitchStream(streamStitch(events), undefined, {
                mode: 'replace',
            }),
        );

        await flush(12);
        expect(result.data.value).toBe(20);
        expect(result.chunks.value).toEqual([]);
        scope.stop();
    });
});

// --- stitchQueryOptions ----------------------------------------------------
// `stitchQueryOptions` is implemented ONCE in `@stitchapi/query-core` (which owns
// the full key-derivation test suite — nameless-collision, secret-header
// redaction, runtime-only field dropping) and re-exported here. These are smoke
// tests that the re-export is wired and behaves through this barrel.

describe('stitchQueryOptions (re-exported from @stitchapi/query-core)', () => {
    test('returns a TanStack-shaped POJO with key + async queryFn', async () => {
        const stitch = unaryStitch(async () => ({ ok: true }), {
            name: 'getThing',
        });
        const opts = stitchQueryOptions(stitch, { params: { id: '7' } });
        expect(opts.queryKey).toEqual(['getThing', { params: { id: '7' } }]);
        await expect(opts.queryFn()).resolves.toEqual({ ok: true });
    });

    test('falls back to "stitch" when no __config.name', () => {
        const stitch = unaryStitch(async () => 1);
        const opts = stitchQueryOptions(stitch, null);
        expect(opts.queryKey[0]).toBe('stitch');
    });
});

describe('P9 — the result type is framework-qualified', () => {
    test('the bare `UseStitchResult` is gone; react owns that name (compile-time)', () => {
        // Vue wraps every state field in a `ComputedRef`, so its result is unassignable to
        // react's raw `StitchQueryResult`-based one in either direction. Two exported
        // declarations of one name with two shapes is the P9 clash the ratchet's R5 watches
        // for, so the divergent side is prefixed — as with `SolidStitchStore`/`SvelteStitchStore`.
        // Pinned as a compile error so the bare name cannot quietly return here.
        // @ts-expect-error — vue's is `VueUseStitchResult`; the bare name is react's
        const _check: import('../src').UseStitchResult<number> = undefined;
        expect(_check).toBeUndefined();
    });
});

describe('P9 — the options type is framework-qualified', () => {
    test('the bare `UseStitchOptions` is gone; react owns that name (compile-time)', () => {
        // `@stitchapi/react` declares a bare `UseStitchOptions<T>` — and
        // `@stitchapi/react-native` / `@stitchapi/expo` republish that declaration verbatim
        // via `export *` — so the bare name denotes react's contract on three published
        // packages. Vue's differs (below), so it takes the framework prefix, exactly as the
        // result type did. Pinned as a compile error so the bare name cannot quietly return.
        // @ts-expect-error — vue's is `VueUseStitchOptions`; the bare name is react's
        const _check: import('../src').UseStitchOptions<number> = undefined;
        expect(_check).toBeUndefined();
    });

    test('vue rejects react-only `deps` — the divergence the prefix records', () => {
        // This is WHY the name is qualified rather than shared: react's options admit a
        // `deps` array (its explicit re-create trigger). Vue re-creates the handle by
        // watching `input`/`options`, so `deps` is not part of this contract and must not
        // compile — otherwise it would be accepted and silently ignored.
        const _opts: VueUseStitchOptions<number> = {
            // @ts-expect-error — `deps` is react's; vue re-triggers via a ref or getter
            deps: [1],
        };
        expect(_opts).toBeDefined();
    });
});

// --- #880: the change key — detects every input change, never leaves memory ------------

describe('useStitch — the change key (#880)', () => {
    test('changing an Authorization header refetches', async () => {
        const seen: string[] = [];
        const stitch = unaryStitch(async (input) => {
            const auth = (input as { headers: { Authorization: string } })
                .headers.Authorization;
            seen.push(auth);
            return { name: auth };
        });
        const token = ref('tok-A');
        const { result, scope } = withScope(() =>
            useStitch(stitch, () => ({
                headers: { Authorization: `Bearer ${token.value}` },
            })),
        );
        await flush();
        expect(result.data.value).toEqual({ name: 'Bearer tok-A' });

        token.value = 'tok-B';
        await flush();
        expect(result.data.value).toEqual({ name: 'Bearer tok-B' });
        expect(seen).toEqual(['Bearer tok-A', 'Bearer tok-B']);
        scope.stop();
    });

    test('a bigint input does not refetch when nothing changed', async () => {
        let calls = 0;
        const stitch = unaryStitch(async () => ({ name: `call-${++calls}` }));
        const tick = ref(0);
        const { result, scope } = withScope(() =>
            // The getter re-runs on `tick` and returns a fresh literal with a bigint in it.
            useStitch(stitch, () => ({
                params: { id: 10n },
                query: { t: tick.value % 1 },
            })),
        );
        await flush();
        expect(result.data.value).toEqual({ name: 'call-1' });

        tick.value++;
        await flush();
        tick.value++;
        await flush();
        expect(calls).toBe(1);
        scope.stop();
    });

    test('the raw input never leaves the composable', async () => {
        const secret = 'sk-vue-880-NEVER';
        const logged: unknown[] = [];
        const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
            (m) =>
                vi
                    .spyOn(console, m)
                    .mockImplementation((...args: unknown[]) => {
                        logged.push(...args);
                    }),
        );
        const stitch = unaryStitch(async () => ({ name: 'ok' }));
        const { result, scope } = withScope(() =>
            useStitch(stitch, {
                headers: { authorization: `Bearer ${secret}` },
                body: { password: secret },
            }),
        );
        await flush();
        for (const s of spies) s.mockRestore();

        const values = Object.fromEntries(
            Object.entries(result).map(([k, v]) => [
                k,
                (v as { value?: unknown }).value,
            ]),
        );
        expect(JSON.stringify(values)).not.toContain(secret);
        expect(JSON.stringify(logged)).not.toContain(secret);
        expect(
            Object.keys(vueApi).filter((k) => /change|dep|defaultKey/i.test(k)),
        ).toEqual([]);
        scope.stop();
    });
});

describe('useStitch — a baseUrl over reactive state', () => {
    test('moving to another host re-fetches from it', async () => {
        const host = ref('a');
        const seen: string[] = [];
        const getMe = stitch({
            baseUrl: () => `https://${host.value}.test`,
            path: '/me',
            adapter: async (req) => {
                seen.push(req.url);
                return { status: 200, headers: {}, body: req.url };
            },
        });
        const scope = effectScope();
        const me = scope.run(() => useStitch(getMe, {}))!;
        await vi.waitFor(() => {
            expect(me.data.value).toBe('https://a.test/me');
        });
        host.value = 'b';
        await vi.waitFor(() => {
            expect(me.data.value).toBe('https://b.test/me');
        });
        expect(seen).toEqual(['https://a.test/me', 'https://b.test/me']);
        scope.stop();
    });

    test('an address that is new over time does not', async () => {
        const from = performance.now();
        const input = ref({});
        const seen: string[] = [];
        const getMe = stitch({
            baseUrl: () =>
                `https://h.test/${String(Math.floor(performance.now() - from))}`,
            path: '/me',
            adapter: async (req) => {
                seen.push(req.url);
                return { status: 200, headers: {}, body: req.url };
            },
        });
        const scope = effectScope();
        const me = scope.run(() => useStitch(getMe, input))!;
        await vi.waitFor(() => {
            expect(me.isSuccess.value).toBe(true);
        });
        for (let n = 0; n < 5; n++) {
            input.value = {};
            await new Promise((r) => setTimeout(r, 10));
        }
        expect(seen).toHaveLength(1);
        scope.stop();
    });
});
