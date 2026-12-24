// The shared query lifecycle suite (#879), driven through `useStitch`, plus the two ways React
// mounts one hook twice on the SAME handle: StrictMode and `<Activity>`.
import {
    type LifecycleOptions,
    type Mounted,
    type Thing,
    describeLifecycle,
    heldStitch,
} from '../../query-core/test/support/lifecycle-suite';
import { type UseStitchResult, useStitch, useStitchStream } from '../src';
import { describeStrictMode } from './support/strict-mode';

import type { StitchLike } from '@stitchapi/query-core';
import { act, cleanup, render } from '@testing-library/react';
import * as React from 'react';
// @ts-expect-error — react-dom ships no types, and one import does not earn `@types/react-dom`
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, test } from 'vitest';

afterEach(cleanup);

const flush = (): Promise<void> =>
    act(async () => {
        await new Promise((r) => setTimeout(r, 0));
    });

function mount(
    stitch: StitchLike<Thing>,
    input: Record<string, unknown>,
    initial: LifecycleOptions,
): Mounted {
    let options = initial;
    let latest!: UseStitchResult<Thing>;
    function Comp(): null {
        // A fresh, equal-shaped literal on every render, as an app writes it.
        latest = useStitch(stitch, { ...input }, options);
        return null;
    }
    let view = render(<Comp />);
    return {
        read: () => latest,
        refetch: () => {
            act(() => {
                latest.refetch();
            });
        },
        cancel: () => {
            act(() => {
                latest.cancel();
            });
        },
        unmount: () => {
            view.unmount();
        },
        remount: () => {
            view = render(<Comp />);
        },
        rerender: () => {
            view.rerender(<Comp />);
        },
        setCallbacks: (next) => {
            options = next;
            view.rerender(<Comp />);
        },
    };
}

describeLifecycle('react', { changeKey: true, flush, mount });

describeStrictMode('react', { useStitch, useStitchStream });

describe('the same handle mounted again', () => {
    test('<Activity>: hiding aborts the run, showing starts a new one', async () => {
        const { requests, stitch } = heldStitch();
        let latest!: UseStitchResult<Thing>;
        function Comp(): null {
            latest = useStitch(stitch, {});
            return null;
        }
        const at = (mode: 'visible' | 'hidden'): React.ReactElement => (
            <React.Activity mode={mode}>
                <Comp />
            </React.Activity>
        );
        const view = render(at('visible'));
        await flush();
        view.rerender(at('hidden'));
        await flush();
        expect(requests[0]?.signal?.aborted).toBe(true);
        view.rerender(at('visible'));
        await flush();
        requests[1]?.respond({ name: 'back' });
        await flush();
        expect(latest.data).toEqual({ name: 'back' });
    });
});

test('a server render reads pending and sends no request', async () => {
    const { requests, stitch } = heldStitch();
    function Comp(): React.ReactElement {
        return <i>{useStitch(stitch, {}).status}</i>;
    }
    expect(
        (renderToString as (el: React.ReactElement) => string)(<Comp />),
    ).toBe('<i>pending</i>');
    await flush();
    expect(requests).toHaveLength(0);
});
