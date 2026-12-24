// Elysia's run of the shared host table (packages/core/test/support/host-parity.ts).
import {
    describeFailureParity,
    describeGone,
    describeSseParity,
    visitResponse,
} from '../../core/test/support/host-parity';
import { stitchError, streamStitchSse } from '../src';

import { Elysia } from 'elysia';
import { expect, test } from 'vitest';

const failing = (
    err: Error,
    options?: Parameters<typeof stitchError.handler>[0],
): Promise<Response> =>
    new Elysia()
        .onError(stitchError.handler(options))
        .get('/', () => {
            throw err;
        })
        .handle(new Request('http://localhost/'));

describeFailureParity(failing);

describeSseParity(async (source, options) =>
    visitResponse(
        await new Elysia()
            .get('/', () => streamStitchSse(source, options))
            .handle(new Request('http://localhost/')),
    ),
);

// The helper sees no request, so a client that has gone shows only as a body nobody reads.
describeGone((source) =>
    new Elysia()
        .get('/', () => streamStitchSse(source))
        .handle(new Request('http://localhost/')),
);

test('any other throw stays with Elysia, which answers 500', async () => {
    expect((await failing(new Error('not a stitch failure'))).status).toBe(500);
});
