// Hono's run of the shared host table (packages/core/test/support/host-parity.ts).
import {
    GENERIC_500,
    describeFailureParity,
    describeGone,
    describeSseParity,
    readReply,
    replyOf,
    visitResponse,
} from '../../core/test/support/host-parity';
import { stitchError, streamStitchSse } from '../src';

import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { expect, test, vi } from 'vitest';

const failing = async (
    err: Error,
    options?: Parameters<typeof stitchError.handler>[0],
): Promise<Response> => {
    const app = new Hono();
    app.onError(stitchError.handler(options));
    app.get('/', () => {
        throw err;
    });
    return app.request('/');
};

describeFailureParity(failing);

describeSseParity(async (source, options) => {
    const app = new Hono();
    app.get('/', (c) => streamStitchSse(c, source, options));
    return visitResponse(await app.request('/'));
});

// Hono's server aborts the request's signal when the client leaves.
describeGone(async (source) => {
    const app = new Hono();
    app.get('/', (c) => streamStitchSse(c, source));
    const res = await app.request('/', { signal: AbortSignal.abort() });
    await res.text();
});

// Hono has no handler behind `onError`: rethrowing leaves the reply to whatever runs the app.
test('any other throw is the generic 500, and is logged', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const err = new Error('getaddrinfo ENOTFOUND payments.internal.corp');
    expect(await readReply(await failing(err))).toEqual(replyOf(GENERIC_500));
    expect(log).toHaveBeenCalledWith(err);
    log.mockRestore();
});

test('an HTTPException keeps its own response', async () => {
    const res = await failing(new HTTPException(418, { message: 'teapot' }));
    expect(res.status).toBe(418);
    expect(await res.text()).toBe('teapot');
});
