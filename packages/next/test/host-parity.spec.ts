// Next's run of the shared host table (packages/core/test/support/host-parity.ts).
import {
    describeFailureParity,
    describeGone,
    describeRelease,
    describeSseParity,
    visitResponse,
} from '../../core/test/support/host-parity';
import { stitchError, streamStitchSse } from '../src';

import { describe, expect, test } from 'vitest';

describeFailureParity((err, options) => {
    const mapped = stitchError.map(err, options);
    if (!mapped) throw err;
    return Promise.resolve(mapped);
});

describeSseParity((source, options) =>
    Promise.resolve(visitResponse(streamStitchSse(source, options))),
);

// The other way a client's exit arrives: the request's own signal.
describeRelease((chat) => {
    const request = new AbortController();
    return Promise.resolve({
        response: streamStitchSse(chat.stream(), { signal: request.signal }),
        leave: () => {
            request.abort();
        },
    });
});

// Known from the request's signal, or, without one, only from a body nobody reads.
describe('with the request signal', () => {
    describeGone((source) =>
        streamStitchSse(source, { signal: AbortSignal.abort() }).text(),
    );
});
describe('without it', () => {
    describeGone((source) => Promise.resolve(streamStitchSse(source)));
});

test('any other error is left to the route to rethrow', () => {
    expect(stitchError.map(new Error('not a stitch failure'))).toBeUndefined();
});

test('nothing is read ahead of a client that is not reading', async () => {
    let produced = 0;
    const res = streamStitchSse(
        (async function* () {
            // Bounded, so a host that does read ahead fails here instead of filling memory.
            while (produced < 1000) {
                await Promise.resolve();
                yield {
                    type: 'delta',
                    chunk: String(produced++),
                    at: 0,
                } as const;
            }
        })(),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(produced).toBeLessThanOrEqual(2);
    await res.body?.cancel();
});
