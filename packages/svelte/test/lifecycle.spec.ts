// The shared query lifecycle suite (#879), driven through `stitchStore` and its subscribers. A
// remount here is a re-subscription to the SAME store, which used to be dead.
import { describeLifecycle } from '../../query-core/test/support/lifecycle-suite';
import type { Thing } from '../../query-core/test/support/lifecycle-suite';
import { stitchStore } from '../src';

import type { StitchQueryResult } from '@stitchapi/query-core';

describeLifecycle('svelte', {
    flush: () => new Promise((r) => setTimeout(r, 0)),
    mount(stitch, input, initial) {
        // A store takes its options once, so "new callbacks" means the options object changed.
        const options = { ...initial };
        const store = stitchStore(stitch, input, options);
        let latest!: StitchQueryResult<Thing>;
        const enter = (): (() => void) =>
            store.subscribe((state) => {
                latest = state;
            });
        let leave = enter();
        return {
            read: () => latest,
            refetch: () => {
                store.refetch();
            },
            cancel: () => {
                store.cancel();
            },
            unmount: () => {
                leave();
            },
            remount: () => {
                leave = enter();
            },
            setCallbacks: (next) => {
                Object.assign(options, next);
            },
        };
    },
});
