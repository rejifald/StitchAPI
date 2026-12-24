// The shared query lifecycle suite (#879), driven through `useStitch` in an `effectScope`.
import { describeLifecycle } from '../../query-core/test/support/lifecycle-suite';
import type {
    LifecycleOptions,
    Thing,
} from '../../query-core/test/support/lifecycle-suite';
import { type VueUseStitchResult, useStitch } from '../src';

import type { StitchQueryResult } from '@stitchapi/query-core';
import { type EffectScope, effectScope, ref, shallowRef } from 'vue';

describeLifecycle('vue', {
    changeKey: true,
    flush: () => new Promise((r) => setTimeout(r, 0)),
    mount(stitch, input, initial) {
        const options = shallowRef<LifecycleOptions>(initial);
        const renders = ref(0);
        let scope!: EffectScope;
        let result!: VueUseStitchResult<Thing>;
        const enter = (): void => {
            scope = effectScope();
            result = scope.run(() =>
                useStitch(
                    stitch,
                    // A fresh, equal-shaped literal each time `renders` moves.
                    () => (renders.value < 0 ? {} : { ...input }),
                    options,
                ),
            )!;
        };
        enter();
        return {
            read: () =>
                Object.fromEntries(
                    Object.entries(result).map(([k, v]) => [
                        k,
                        (v as { value?: unknown }).value,
                    ]),
                ) as unknown as StitchQueryResult<Thing>,
            refetch: () => {
                result.refetch();
            },
            cancel: () => {
                result.cancel();
            },
            unmount: () => {
                scope.stop();
            },
            remount: enter,
            rerender: () => {
                renders.value++;
            },
            setCallbacks: (next) => {
                options.value = next;
            },
        };
    },
});
