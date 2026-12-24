// GOLDEN: every call `nestLoggerSink` makes for the shared event list, compared byte for byte with
// test/__golden__/sink-output.jsonl. Update with `vitest run test/sink-golden.spec.ts -u` and review
// the diff as an output change.
import {
    SINK_GOLDEN_EVENTS,
    goldenLines,
} from '../../core/test/sink-golden-events';
import { nestLoggerSink } from '../src';
import type { NestLoggerLike, NestLoggerSinkOptions } from '../src';

import { expect, test } from 'vitest';

const VARIANTS: [string, NestLoggerSinkOptions | undefined][] = [
    ['default', undefined],
    ['lifecycle off', { lifecycle: false }],
];

test('writes the golden logger calls', async () => {
    const calls: unknown[] = [];
    const record =
        (level: string) =>
        (...args: unknown[]): void => {
            calls.push({ level, args });
        };
    const logger: NestLoggerLike = {
        error: record('error'),
        warn: record('warn'),
        log: record('log'),
        debug: record('debug'),
        verbose: record('verbose'),
    };
    for (const [variant, options] of VARIANTS) {
        calls.push({ variant });
        const sink = nestLoggerSink(logger, options);
        for (const event of SINK_GOLDEN_EVENTS)
            sink.handle(event, { name: 'getUser' });
    }
    await expect(goldenLines(calls)).toMatchFileSnapshot(
        './__golden__/sink-output.jsonl',
    );
});
