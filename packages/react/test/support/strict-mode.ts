// StrictMode cases (#879), shared by every package that ships these hooks: react declares them,
// react-native and expo re-export them. In development StrictMode mounts, unmounts and mounts
// again on ONE handle, which used to leave the hook `pending` forever.
//
// The other packages load this file by relative path, so `react-dom` and Testing Library resolve
// from here and neither package needs a renderer of its own. Written without JSX because their
// tsconfigs do not enable it.
import {
    type Thing,
    heldStitch,
    heldStream,
} from '../../../query-core/test/support/lifecycle-suite';
import type {
    UseStitchResult,
    useStitch,
    useStitchStream,
} from '../../src/index';

import { act, cleanup, render } from '@testing-library/react';
import { StrictMode, createElement } from 'react';
import { afterEach, describe, expect, test } from 'vitest';

const flush = (): Promise<void> =>
    act(async () => {
        await new Promise((r) => setTimeout(r, 0));
    });

export function describeStrictMode(
    binding: string,
    hooks: {
        readonly useStitch: typeof useStitch;
        readonly useStitchStream: typeof useStitchStream;
    },
): void {
    describe(`StrictMode (#879): ${binding}`, () => {
        afterEach(cleanup);

        test('useStitch reaches success', async () => {
            const { requests, stitch } = heldStitch();
            let latest!: UseStitchResult<Thing>;
            function Comp(): null {
                latest = hooks.useStitch(stitch, {});
                return null;
            }
            render(createElement(StrictMode, null, createElement(Comp)));
            await flush();
            // The throw-away mount leaves no live request behind: it is aborted, usually
            // before it reaches the transport at all.
            expect(requests.filter((r) => !r.signal?.aborted)).toHaveLength(1);
            requests.at(-1)?.respond({ name: 'Ada' });
            await flush();
            expect(latest).toMatchObject({
                status: 'success',
                data: { name: 'Ada' },
            });
        });

        test('useStitchStream reaches success', async () => {
            const { feeds, stitch } = heldStream<number[]>();
            let latest!: UseStitchResult<number[]>;
            function Comp(): null {
                latest = hooks.useStitchStream(stitch, undefined);
                return null;
            }
            render(createElement(StrictMode, null, createElement(Comp)));
            const live = feeds.at(-1);
            live?.push({ type: 'delta', chunk: 1, at: 0 });
            live?.push({
                type: 'result',
                data: [1],
                status: 200,
                attempts: 1,
                at: 0,
            });
            await flush();
            expect(latest).toMatchObject({ status: 'success', chunks: [1] });
        });
    });
}
