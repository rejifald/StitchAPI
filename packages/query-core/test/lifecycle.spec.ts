// The query handle's lifecycle (#879). The first block is the shared suite every binding runs too;
// the rest is what only the bare handle can show: subscriber counting, detaching, `destroy()`,
// signal merging and the streaming refetch.
import { createStitchQuery, stitchQueryOptions } from '../src';
import type { StitchLike, StitchQuery, StitchQueryResult } from '../src';
import {
    describeLifecycle,
    heldStitch,
    heldStream,
    heldTransport,
} from './support/lifecycle-suite';
import type { Thing } from './support/lifecycle-suite';

import { stitch as createStitch } from 'stitchapi';
import { describe, expect, test, vi } from 'vitest';

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describeLifecycle('query-core', {
    flush,
    mount(stitch, input, options) {
        const query = createStitchQuery(stitch, input, options);
        let off = query.subscribe(() => undefined);
        return {
            read: () => query.getSnapshot(),
            refetch: () => {
                query.refetch();
            },
            cancel: () => {
                query.cancel();
            },
            unmount: () => {
                off();
            },
            remount: () => {
                off = query.subscribe(() => undefined);
            },
            setCallbacks: (next) => {
                query.setCallbacks(next);
            },
        };
    },
});

const noop = (): void => undefined;

/** An AbortSignal that counts the listeners it holds. */
function countedSignal(): {
    readonly controller: AbortController;
    readonly signal: AbortSignal;
    readonly listeners: () => number;
} {
    const controller = new AbortController();
    const { signal } = controller;
    const held = new Set<unknown>();
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = (type: string, l: unknown, o?: unknown): void => {
        held.add(l);
        add(type, l as EventListener, o as AddEventListenerOptions);
    };
    signal.removeEventListener = (type: string, l: unknown): void => {
        held.delete(l);
        remove(type, l as EventListener);
    };
    return { controller, signal, listeners: () => held.size };
}

async function* emptyStream(): AsyncGenerator<never> {
    // no events
}

/** A stitch that records its input and never settles, whatever its signal says. */
function deafStitch(): { seen: unknown[]; stitch: StitchLike<Thing> } {
    const seen: unknown[] = [];
    return {
        seen,
        stitch: (input) => {
            seen.push(input);
            const never = new Promise<Thing>(noop);
            return {
                then: (onf, onr) => never.then(onf, onr),
                stream: () => emptyStream() as never,
            };
        },
    };
}

const signalOf = (input: unknown): AbortSignal =>
    (input as { signal: AbortSignal }).signal;

describe('subscribers start and stop the run', () => {
    test('creation has no side effect; an enabled query reads pending', async () => {
        const { requests, stitch } = heldStitch();
        const q = createStitchQuery(stitch, {});
        await flush();
        expect(requests).toHaveLength(0);
        expect(q.getSnapshot()).toMatchObject({
            status: 'pending',
            isPending: true,
            isFetching: false,
        });
    });

    test('only the first subscriber starts a run; only the last one leaving aborts it', async () => {
        const { requests, stitch } = heldStitch();
        const q = createStitchQuery(stitch, {});
        const offA = q.subscribe(noop);
        const offB = q.subscribe(noop); // the same listener twice is two subscribers
        await flush();
        expect(requests).toHaveLength(1);

        offA();
        offA(); // idempotent: does not count twice
        expect(requests[0]?.signal?.aborted).toBe(false);
        offB();
        expect(requests[0]?.signal?.aborted).toBe(true);
    });

    test('enabled: false: a subscriber starts nothing', async () => {
        const { requests, stitch } = heldStitch();
        const q = createStitchQuery(stitch, {}, { enabled: false });
        q.subscribe(noop);
        await flush();
        expect(requests).toHaveLength(0);
        expect(q.getSnapshot().status).toBe('idle');
    });

    test('refetch() runs without a subscriber, and a subscriber joins that run', async () => {
        const { requests, stitch } = heldStitch();
        const q = createStitchQuery(stitch, {});
        q.refetch();
        await flush();
        const off = q.subscribe(noop);
        await flush();
        expect(requests).toHaveLength(1);
        requests[0]?.respond({ name: 'v1' });
        await flush();
        expect(q.getSnapshot().data).toEqual({ name: 'v1' });
        off();
    });

    test('detaching publishes nothing and restores the state from before the run', async () => {
        const { requests, stitch } = heldStitch();
        const q = createStitchQuery(stitch, {});
        const listener = vi.fn();
        const off = q.subscribe(listener);
        const calls = listener.mock.calls.length;
        off();
        await flush();
        expect(listener).toHaveBeenCalledTimes(calls);
        expect(q.getSnapshot()).toMatchObject({
            status: 'pending',
            isFetching: false,
        });

        // After a success, an aborted revalidation leaves the success (and its snapshot) alone.
        const offAgain = q.subscribe(noop);
        await flush();
        requests.at(-1)?.respond({ name: 'v1' });
        await flush();
        const settled = q.getSnapshot();
        q.refetch();
        expect(q.getSnapshot().isFetching).toBe(true);
        offAgain();
        expect(q.getSnapshot()).toBe(settled);

        // enabled: false goes back to idle.
        const lazy = createStitchQuery(stitch, {}, { enabled: false });
        const offLazy = lazy.subscribe(noop);
        lazy.refetch();
        expect(lazy.getSnapshot().status).toBe('pending');
        offLazy();
        expect(lazy.getSnapshot().status).toBe('idle');
    });

    test('superseding a run, then detaching, restores the last settled state', async () => {
        const { requests, stitch } = heldStitch();
        const q = createStitchQuery(stitch, {});
        const off = q.subscribe(noop);
        await flush();
        requests[0]?.respond({ name: 'v1' });
        await flush();
        const settled = q.getSnapshot();
        q.refetch();
        q.refetch();
        off();
        expect(q.getSnapshot()).toBe(settled);
    });
});

describe('detaching and a stitch with `circuit` (#705)', () => {
    test('aborted runs never open the breaker', async () => {
        const { requests, adapter } = heldTransport();
        const stitch = createStitch<Thing>({
            url: 'https://api.example.test/circuit',
            adapter,
            trace: false,
            circuit: { failures: 3, cooldown: '1m' },
        });
        const q = createStitchQuery(stitch, {});
        for (let i = 0; i < 4; i++) {
            const off = q.subscribe(noop);
            await flush();
            off();
            await flush();
        }
        expect(requests).toHaveLength(4);

        q.subscribe(noop);
        await flush();
        requests.at(-1)?.respond({ name: 'v1' });
        await flush();
        expect(q.getSnapshot()).toMatchObject({
            status: 'success',
            data: { name: 'v1' },
        });
    });
});

describe('destroy() is the explicit terminal call', () => {
    test('aborts, notifies nobody, and nothing starts a run again', async () => {
        const { requests, stitch } = heldStitch();
        const q = createStitchQuery(stitch, {});
        const listener = vi.fn();
        q.subscribe(listener);
        await flush();
        const calls = listener.mock.calls.length;
        q.destroy();
        expect(requests[0]?.signal?.aborted).toBe(true);
        q.refetch();
        q.subscribe(listener);
        await flush();
        expect(requests).toHaveLength(1);
        expect(listener).toHaveBeenCalledTimes(calls);
        expect(q.getSnapshot().isFetching).toBe(false);
    });
});

describe('status during a refetch', () => {
    const recorded = (
        q: StitchQuery<Thing>,
    ): StitchQueryResult<Thing>['status'][] => {
        const seen: StitchQueryResult<Thing>['status'][] = [];
        q.subscribe(() => seen.push(q.getSnapshot().status));
        return seen;
    };

    test('with data it never goes back to pending', async () => {
        const { requests, stitch } = heldStitch();
        const q = createStitchQuery(stitch, {});
        const seen = recorded(q);
        await flush();
        requests[0]?.respond({ name: 'v1' });
        await flush();
        q.refetch();
        await flush();
        requests[1]?.respond({ name: 'v2' });
        await flush();
        expect(seen).toEqual(['pending', 'success', 'success', 'success']);
    });

    test('after a failure with no data it is pending again', async () => {
        const { requests, stitch } = heldStitch();
        const q = createStitchQuery(stitch, {});
        const seen = recorded(q);
        await flush();
        requests[0]?.respond({}, 500);
        await flush();
        q.refetch();
        expect(seen).toEqual(['pending', 'error', 'pending']);
        expect(q.getSnapshot().error).toBeUndefined();
    });

    test('after a failed refetch the error stays until the next run settles', async () => {
        const { requests, stitch } = heldStitch();
        const q = createStitchQuery(stitch, {});
        const seen = recorded(q);
        await flush();
        requests[0]?.respond({ name: 'v1' });
        await flush();
        q.refetch();
        await flush();
        requests[1]?.respond({}, 500);
        await flush();
        q.refetch();
        await flush();
        expect(q.getSnapshot()).toMatchObject({
            status: 'error',
            isFetching: true,
            data: { name: 'v1' },
        });
        requests[2]?.respond({ name: 'v3' });
        await flush();
        expect(q.getSnapshot()).toMatchObject({
            status: 'success',
            error: undefined,
            data: { name: 'v3' },
        });
        expect(seen).not.toContain('idle');
    });
});

describe('streaming', () => {
    const delta = (chunk: unknown) =>
        ({ type: 'delta', chunk, at: 0 }) as const;
    const result = (data: number[]) =>
        ({ type: 'result', data, status: 200, attempts: 1, at: 0 }) as const;

    test('a refetch keeps the old data until the first new delta', async () => {
        const { feeds, stitch } = heldStream<number[]>();
        const q = createStitchQuery(stitch, undefined, { streaming: true });
        q.subscribe(noop);
        feeds[0]?.push(delta(1));
        feeds[0]?.push(result([1]));
        await flush();
        expect(q.getSnapshot()).toMatchObject({
            status: 'success',
            chunks: [1],
        });

        q.refetch();
        await flush();
        expect(q.getSnapshot()).toMatchObject({
            status: 'success',
            isFetching: true,
            data: [1],
            chunks: [1],
        });
        feeds[1]?.push(delta(7));
        await flush();
        expect(q.getSnapshot()).toMatchObject({
            status: 'streaming',
            isFetching: true,
            data: [7],
            chunks: [7],
        });
    });

    test('the run is aborted on detach, and a late delta publishes nothing', async () => {
        const { feeds, stitch } = heldStream<number[]>();
        const q = createStitchQuery(stitch, undefined, { streaming: true });
        const off = q.subscribe(noop);
        feeds[0]?.push(delta(1));
        await flush();
        off();
        expect(signalOf(feeds[0]?.input).aborted).toBe(true);
        feeds[0]?.push(delta(2));
        await flush();
        expect(q.getSnapshot()).toMatchObject({
            status: 'pending',
            data: undefined,
            chunks: [],
        });
    });

    test('a stream that ends with no result settles as an error, not a fetch that never ends', async () => {
        const { feeds, stitch } = heldStream<number[]>();
        const q = createStitchQuery(stitch, undefined, { streaming: true });
        q.subscribe(noop);
        feeds[0]?.push(delta(1));
        feeds[0]?.end();
        await flush();
        expect(q.getSnapshot()).toMatchObject({
            status: 'error',
            isFetching: false,
            data: [1],
        });
    });
});

describe('abort signals', () => {
    test("the run's signal reaches an input-less stitch", () => {
        const { seen, stitch } = deafStitch();
        createStitchQuery(stitch, undefined).subscribe(noop);
        expect(signalOf(seen[0])).toBeInstanceOf(AbortSignal);
    });

    test("no listener stays on the caller's signal, whichever way the run ends", async () => {
        const caller = countedSignal();
        const input = { signal: caller.signal };
        const { stitch } = deafStitch(); // never settles, so only our own cleanup can detach
        const q = createStitchQuery(stitch, input);

        const off = q.subscribe(noop);
        expect(caller.listeners()).toBe(1);
        q.refetch(); // superseded
        expect(caller.listeners()).toBe(1);
        off(); // detached
        expect(caller.listeners()).toBe(0);
        q.refetch();
        q.cancel(); // cancelled
        expect(caller.listeners()).toBe(0);
        q.refetch();
        q.destroy(); // destroyed
        expect(caller.listeners()).toBe(0);

        const ok: StitchLike<number> = () => ({
            then: (onf, onr) => Promise.resolve(1).then(onf, onr),
            stream: () => emptyStream() as never,
        });
        createStitchQuery(ok, input).refetch(); // settled
        await flush();
        expect(caller.listeners()).toBe(0);
    });

    test('a signal the caller aborted earlier aborts the run from the start', () => {
        const { seen, stitch } = deafStitch();
        const caller = new AbortController();
        const why = new Error('gone');
        caller.abort(why);
        createStitchQuery(stitch, { signal: caller.signal }).refetch();
        expect(signalOf(seen[0]).aborted).toBe(true);
        expect(signalOf(seen[0]).reason).toBe(why);
    });

    test('a primitive input goes through untouched', () => {
        const { seen, stitch } = deafStitch();
        createStitchQuery(stitch, 'id-1').refetch();
        expect(seen).toEqual(['id-1']);
    });
});

describe('stitchQueryOptions().queryFn honours ctx.signal', () => {
    test('the context signal reaches the transport', async () => {
        const { requests, stitch } = heldStitch();
        const ctx = new AbortController();
        const run = stitchQueryOptions(stitch, {}).queryFn(ctx);
        const reason = run.catch((error: unknown) => error);
        await flush();
        ctx.abort();
        expect(requests[0]?.signal?.aborted).toBe(true);
        expect(await reason).toBeInstanceOf(Error);
    });

    test.each(['ctx', 'caller'] as const)(
        'merged with the input signal: %s aborts, and both are released',
        async (who) => {
            const { requests, stitch } = heldStitch();
            const ctx = countedSignal();
            const caller = countedSignal();
            const run = stitchQueryOptions(stitch, {
                signal: caller.signal,
            }).queryFn({ signal: ctx.signal });
            const reason = run.catch((error: unknown) => error);
            await flush();
            (who === 'ctx' ? ctx : caller).controller.abort();
            expect(requests[0]?.signal?.aborted).toBe(true);
            expect(await reason).toBeInstanceOf(Error);
            expect(ctx.listeners() + caller.listeners()).toBe(0);
        },
    );
});
