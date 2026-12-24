// GOLDEN: every call `fastifyLoggerSink` makes for the shared event list, compared byte for byte with
// test/__golden__/sink-output.jsonl. Update with `vitest run test/sink-golden.spec.ts -u` and review
// the diff as an output change.
import {
    SINK_GOLDEN_EVENTS,
    goldenLines,
} from '../../core/test/sink-golden-events';
import { fastifyLoggerSink } from '../src';
import type { FastifyLoggerLike, FastifyLoggerSinkOptions } from '../src';

import { expect, test } from 'vitest';

const VARIANTS: [string, FastifyLoggerSinkOptions | undefined][] = [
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
    const logger: FastifyLoggerLike = {
        error: record('error'),
        warn: record('warn'),
        info: record('info'),
        debug: record('debug'),
    };
    for (const [variant, options] of VARIANTS) {
        calls.push({ variant });
        const sink = fastifyLoggerSink(logger, options);
        for (const event of SINK_GOLDEN_EVENTS)
            sink.handle(event, { name: 'getUser' });
    }
    await expect(goldenLines(calls)).toMatchFileSnapshot(
        './__golden__/sink-output.jsonl',
    );
});
