// GOLDEN: every call `sentrySink` makes for the shared event list, compared byte for byte with
// test/__golden__/sink-output.jsonl. Update with `vitest run test/sink-golden.spec.ts -u` and review
// the diff as an output change.
import {
    SINK_GOLDEN_EVENTS,
    goldenLines,
} from '../../core/test/sink-golden-events';
import { type SentryLike, type SentrySinkOptions, sentrySink } from '../src';

import { expect, test } from 'vitest';

const VARIANTS: [string, SentrySinkOptions | undefined][] = [
    ['default', undefined],
    [
        'lifecycle on, drift captured',
        { lifecycle: true, capture: { drift: true } },
    ],
    ['capture off', { capture: false }],
];

test('writes the golden Sentry calls', async () => {
    const calls: unknown[] = [];
    const sentry: SentryLike = {
        addBreadcrumb: (breadcrumb) => {
            calls.push({ breadcrumb });
        },
        captureMessage: (message, context) => {
            calls.push({ message, context });
        },
    };
    for (const [variant, options] of VARIANTS) {
        calls.push({ variant });
        const sink = sentrySink(sentry, options);
        for (const ctx of [
            { name: 'getUser' },
            { name: 'getUser', spanId: '00f067aa0ba902b7' },
        ])
            for (const event of SINK_GOLDEN_EVENTS) sink.handle(event, ctx);
    }
    await expect(goldenLines(calls)).toMatchFileSnapshot(
        './__golden__/sink-output.jsonl',
    );
});
