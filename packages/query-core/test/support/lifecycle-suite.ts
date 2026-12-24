// The ONE lifecycle suite (#879). `@stitchapi/query-core` owns the lifecycle and a binding only
// mirrors its snapshots, so every binding must pass the same cases: mount, unmount, remount,
// cancel, refetch, latest callback, stale run. Each spec supplies a small harness that says how
// its framework mounts, unmounts and re-renders; the cases live here and nowhere else.
//
// The stitch under test is a REAL one over a hand-held transport, so "aborted" is asserted where
// it matters: on the signal the transport receives, after the whole engine.
//
// Loaded by relative path from the bindings' specs, like `key-fixtures.ts`.
import type { StitchLike, StitchQueryResult } from '../../src/index';

import { stitch as createStitch } from 'stitchapi';
import type { Adapter, StitchEvent } from 'stitchapi';
import { describe, expect, test, vi } from 'vitest';

// --- the transport -----------------------------------------------------------

export interface HeldRequest {
    readonly signal: AbortSignal | undefined;
    respond(body: unknown, status?: number): void;
}

/** A transport that answers only when the test says so. By default it behaves like `fetch` and
 * rejects on abort; `deaf` ignores the abort, so a superseded run can still answer late. */
export function heldTransport({ deaf = false } = {}): {
    readonly requests: HeldRequest[];
    readonly adapter: Adapter;
} {
    const requests: HeldRequest[] = [];
    const adapter: Adapter = ({ signal }) =>
        new Promise((resolve, reject) => {
            requests.push({
                signal,
                respond: (body, status = 200) => {
                    resolve({ status, headers: {}, body });
                },
            });
            if (deaf) return;
            signal?.addEventListener('abort', () => {
                reject(signal.reason as Error);
            });
        });
    return { requests, adapter };
}

export interface Thing {
    readonly name: string;
}

/** A real stitch over {@link heldTransport}. */
export function heldStitch(options?: { deaf?: boolean }): {
    readonly requests: HeldRequest[];
    readonly stitch: StitchLike<Thing>;
} {
    const { requests, adapter } = heldTransport(options);
    const stitch = createStitch<Thing>({
        name: 'thing',
        url: 'https://api.example.test/thing',
        adapter,
        trace: false,
    });
    return { requests, stitch: stitch as unknown as StitchLike<Thing> };
}

/** A streaming stitch the test feeds event by event; each call opens a new feed. */
export function heldStream<T>(): {
    readonly feeds: {
        readonly input: unknown;
        push(event: StitchEvent<T>): void;
        end(): void;
    }[];
    readonly stitch: StitchLike<T>;
} {
    const feeds: ReturnType<typeof heldStream<T>>['feeds'] = [];
    const stitch: StitchLike<T> = (input) => {
        const queue: (StitchEvent<T> | undefined)[] = [];
        let wake: () => void = () => undefined;
        const put = (event: StitchEvent<T> | undefined): void => {
            queue.push(event);
            wake();
        };
        feeds.push({
            input,
            push: put,
            end: () => {
                put(undefined);
            },
        });
        async function* events(): AsyncGenerator<StitchEvent<T>> {
            for (;;) {
                while (queue.length === 0)
                    await new Promise<void>((r) => (wake = r));
                const next = queue.shift();
                if (!next) return;
                yield next;
            }
        }
        const never = new Promise<T>(() => undefined);
        return {
            then: (onf, onr) => never.then(onf, onr),
            stream: events,
        };
    };
    return { feeds, stitch };
}

// --- the harness -------------------------------------------------------------

export interface LifecycleOptions {
    onSuccess?: (data: Thing) => void;
    onError?: (error: unknown) => void;
}

export interface Mounted {
    /** What the framework shows right now. */
    read(): StitchQueryResult<Thing>;
    refetch(): void;
    cancel(): void;
    /** Drop the consumer the way the framework does. */
    unmount(): void;
    /** Mount again after {@link unmount}: the same handle where the framework keeps one (Svelte's
     * store, the core handle), a fresh one where it does not. */
    remount(): void;
    /** Hand over new callbacks the way an app does, without changing the input. */
    setCallbacks(options: LifecycleOptions): void;
    /** Re-render with a FRESH, equal-shaped input. */
    rerender?(): void;
}

export interface LifecycleHarness {
    /** The binding re-creates on the change key, so {@link Mounted.rerender} exists (React, Vue). */
    readonly changeKey?: boolean;
    mount(
        stitch: StitchLike<Thing>,
        input: Record<string, unknown>,
        options: LifecycleOptions,
    ): Mounted;
    /** Let promises settle and the framework flush. */
    flush(): Promise<void>;
}

// --- the cases ---------------------------------------------------------------

export function describeLifecycle(
    binding: string,
    harness: LifecycleHarness,
): void {
    const input = { query: { q: 'a' } };

    async function until(done: () => boolean): Promise<void> {
        for (let i = 0; i < 50 && !done(); i++) await harness.flush();
        expect(done()).toBe(true);
    }

    /** Mount and answer the first request with `v1`. */
    async function mounted(
        held: ReturnType<typeof heldStitch>,
        options: LifecycleOptions = {},
        over: Record<string, unknown> = input,
    ): Promise<Mounted> {
        const m = harness.mount(held.stitch, over, options);
        await until(() => held.requests.length === 1);
        held.requests[0]?.respond({ name: 'v1' });
        await until(() => m.read().status === 'success');
        return m;
    }

    describe(`lifecycle (#879): ${binding}`, () => {
        test('mount: one request, pending then success', async () => {
            const held = heldStitch();
            const onSuccess = vi.fn();
            const m = harness.mount(held.stitch, input, { onSuccess });
            await until(() => held.requests.length === 1);
            expect(m.read()).toMatchObject({
                status: 'pending',
                isPending: true,
                isFetching: true,
                data: undefined,
            });

            held.requests[0]?.respond({ name: 'v1' });
            await until(() => m.read().isSuccess);
            expect(m.read()).toMatchObject({
                data: { name: 'v1' },
                isFetching: false,
            });
            expect(onSuccess).toHaveBeenCalledTimes(1);
            expect(held.requests).toHaveLength(1);
            expect(held.requests[0]?.signal?.aborted).toBe(false);
            m.unmount();
        });

        test('unmount: the transport sees an aborted signal, and no callback fires', async () => {
            const held = heldStitch();
            const onSuccess = vi.fn();
            const onError = vi.fn();
            const m = harness.mount(held.stitch, input, { onSuccess, onError });
            await until(() => held.requests.length === 1);
            expect(held.requests[0]?.signal?.aborted).toBe(false);

            m.unmount();
            expect(held.requests[0]?.signal?.aborted).toBe(true);
            await harness.flush();
            expect(onSuccess).not.toHaveBeenCalled();
            expect(onError).not.toHaveBeenCalled();
        });

        test('remount after an aborted run reaches success', async () => {
            const held = heldStitch();
            const m = harness.mount(held.stitch, input, {});
            await until(() => held.requests.length === 1);
            m.unmount();
            await harness.flush();

            m.remount();
            await until(() => held.requests.length === 2);
            expect(m.read().status).toBe('pending');
            held.requests[1]?.respond({ name: 'again' });
            await until(() => m.read().isSuccess);
            expect(m.read().data).toEqual({ name: 'again' });
            m.unmount();
        });

        test('cancel: aborts, settles as an AbortError, does not call onError', async () => {
            const held = heldStitch();
            const onError = vi.fn();
            const m = harness.mount(held.stitch, input, { onError });
            await until(() => held.requests.length === 1);

            m.cancel();
            expect(held.requests[0]?.signal?.aborted).toBe(true);
            await until(() => m.read().isError);
            expect((m.read().error as Error).name).toBe('AbortError');
            expect(m.read().isFetching).toBe(false);
            expect(onError).not.toHaveBeenCalled();
            m.unmount();
        });

        test('cancel during a refetch keeps the data; with nothing in flight it does nothing', async () => {
            const held = heldStitch();
            const m = await mounted(held);

            m.cancel();
            await harness.flush();
            expect(m.read().status).toBe('success');

            m.refetch();
            await until(() => held.requests.length === 2);
            m.cancel();
            await until(() => m.read().isError);
            expect(m.read().data).toEqual({ name: 'v1' });
            m.unmount();
        });

        test('refetch keeps the data on screen while it runs', async () => {
            const held = heldStitch();
            const m = await mounted(held);

            m.refetch();
            await until(() => held.requests.length === 2);
            expect(m.read()).toMatchObject({
                status: 'success',
                isPending: false,
                isFetching: true,
                data: { name: 'v1' },
            });

            held.requests[1]?.respond({ name: 'v2' });
            await until(() => !m.read().isFetching);
            expect(m.read()).toMatchObject({
                status: 'success',
                data: { name: 'v2' },
            });
            m.unmount();
        });

        test('a refetch never edits the value it replaces', async () => {
            const seen: Thing[] = [];
            const held = heldStitch();
            const m = await mounted(held, { onSuccess: (d) => seen.push(d) });
            m.refetch();
            await until(() => held.requests.length === 2);
            held.requests[1]?.respond({ name: 'v2' });
            await until(() => seen.length === 2);
            expect(seen).toEqual([{ name: 'v1' }, { name: 'v2' }]);
            m.unmount();
        });

        test('a failed refetch keeps the data and calls onError', async () => {
            const held = heldStitch();
            const onError = vi.fn();
            const m = await mounted(held, { onError });

            m.refetch();
            await until(() => held.requests.length === 2);
            held.requests[1]?.respond({ oops: true }, 500);
            await until(() => m.read().isError);
            expect(m.read()).toMatchObject({
                data: { name: 'v1' },
                isFetching: false,
            });
            expect(onError).toHaveBeenCalledTimes(1);
            m.unmount();
        });

        test("the caller's own signal aborts the request too", async () => {
            const held = heldStitch();
            const caller = new AbortController();
            const m = harness.mount(
                held.stitch,
                { ...input, signal: caller.signal },
                {},
            );
            await until(() => held.requests.length === 1);
            caller.abort();
            expect(held.requests[0]?.signal?.aborted).toBe(true);
            await until(() => m.read().isError);
            m.unmount();
        });

        test('the latest callback wins, without a new request', async () => {
            const held = heldStitch();
            const first = vi.fn();
            const second = vi.fn();
            const m = harness.mount(held.stitch, input, { onSuccess: first });
            await until(() => held.requests.length === 1);

            m.setCallbacks({ onSuccess: second });
            await harness.flush();
            held.requests[0]?.respond({ name: 'v1' });
            await until(() => m.read().isSuccess);
            expect(first).not.toHaveBeenCalled();
            expect(second).toHaveBeenCalledTimes(1);
            expect(held.requests).toHaveLength(1);
            m.unmount();
        });

        test('a superseded run never publishes, however late it answers', async () => {
            const held = heldStitch({ deaf: true });
            const onSuccess = vi.fn();
            const m = harness.mount(held.stitch, input, { onSuccess });
            await until(() => held.requests.length === 1);
            m.refetch();
            await until(() => held.requests.length === 2);

            held.requests[1]?.respond({ name: 'new' });
            await until(() => m.read().isSuccess);
            held.requests[0]?.respond({ name: 'stale' });
            await harness.flush();
            await harness.flush();
            expect(m.read().data).toEqual({ name: 'new' });
            expect(onSuccess).toHaveBeenCalledTimes(1);
            m.unmount();
        });

        test.runIf(harness.changeKey === true)(
            'an equal-shaped input does not refetch',
            async () => {
                const held = heldStitch();
                const m = await mounted(held);
                m.rerender?.();
                await harness.flush();
                m.rerender?.();
                await harness.flush();
                expect(held.requests).toHaveLength(1);
                expect(m.read().data).toEqual({ name: 'v1' });
                m.unmount();
            },
        );
    });
}
