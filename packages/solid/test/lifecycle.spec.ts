// The shared query lifecycle suite (#879), driven through `createStitch` in a `createRoot`.
import {
    type LifecycleOptions,
    type Thing,
    describeLifecycle,
    heldStitch,
} from '../../query-core/test/support/lifecycle-suite';
import { type SolidStitchStore, createStitch } from '../src';

import { createRoot, createSignal } from 'solid-js';
import { stitch } from 'stitchapi';
import { expect, test } from 'vitest';

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describeLifecycle('solid', {
    flush,
    mount(stitch, input, initial) {
        const [options, setOptions] = createSignal<LifecycleOptions>(initial);
        let dispose!: () => void;
        let store!: SolidStitchStore<Thing>;
        const enter = (): void => {
            createRoot((d) => {
                dispose = d;
                store = createStitch(stitch, () => input, options);
            });
        };
        enter();
        return {
            read: () => store.state,
            refetch: () => {
                store.refetch();
            },
            cancel: () => {
                store.cancel();
            },
            unmount: () => {
                dispose();
            },
            remount: enter,
            setCallbacks: (next) => {
                setOptions(next);
            },
        };
    },
});

test('two stores never share state', async () => {
    const a = heldStitch();
    const b = heldStitch();
    await createRoot(async (dispose) => {
        const first = createStitch(a.stitch, {});
        const second = createStitch(b.stitch, {});
        await flush();
        a.requests[0]?.respond({ name: 'a' });
        await flush();
        expect(first.state.data).toEqual({ name: 'a' });
        expect(second.state.status).toBe('pending');
        dispose();
    });
});

test('a signal bound with .with() ends the run', async () => {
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
    }).with({ signal: mine.signal });
    await createRoot(async (dispose) => {
        const store = createStitch(waiting, {});
        await flush();
        mine.abort(new Error('mine'));
        await flush();
        expect(store.state.isError).toBe(true);
        dispose();
    });
});
