// Fastify's run of the shared host table (packages/core/test/support/host-parity.ts), on a real app
// and a real socket.
import {
    type SseVisit,
    describeFailureParity,
    describeGone,
    describeSseParity,
    visitGoneNode,
} from '../../core/test/support/host-parity';
import { stitchError, streamStitchSse } from '../src';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, expect, test } from 'vitest';

const open: FastifyInstance[] = [];
afterEach(async () => {
    await Promise.all(open.splice(0).map((app) => app.close()));
});

async function visit(app: FastifyInstance): Promise<SseVisit> {
    open.push(app);
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    const ctrl = new AbortController();
    return {
        response: await fetch(url, { signal: ctrl.signal }),
        leave: () => {
            ctrl.abort();
        },
    };
}

const failing = (
    err: Error,
    options?: Parameters<typeof stitchError.handler>[0],
) => {
    const app = Fastify({ forceCloseConnections: true });
    app.setErrorHandler(stitchError.handler(options));
    app.get('/', () => {
        throw err;
    });
    return visit(app);
};

describeFailureParity(
    async (err, options) => (await failing(err, options)).response,
);

describeSseParity((source, options) => {
    const app = Fastify({ forceCloseConnections: true });
    app.get('/', (_req, reply) => streamStitchSse(reply, source, options));
    return visit(app);
});

describeGone(async (source) => {
    const app = Fastify();
    open.push(app);
    const streamed = new Promise((resolve) => {
        app.get('/', (_req, reply) => {
            const done = streamStitchSse(reply, source);
            resolve(done);
            return done;
        });
    });
    await app.ready();
    await visitGoneNode((req, res) => {
        app.routing(req, res);
        return streamed;
    });
});

test('any other throw stays with Fastify, which answers 500', async () => {
    const { response } = await failing(new Error('not a stitch failure'));
    expect(response.status).toBe(500);
});

// #886: `reply.hijack()` skips Fastify's own header write, so what a plugin set (a CORS policy, a
// request id) was lost.
test('headers a plugin or the route set reach the client, under the SSE ones', async () => {
    const app = Fastify({ forceCloseConnections: true });
    app.addHook('onRequest', (_req, reply, done) => {
        reply.header('access-control-allow-origin', 'https://app.example.test');
        reply.header('cache-control', 'public');
        done();
    });
    app.get('/', (_req, reply) => {
        reply.header('x-request-id', 'r-1');
        return streamStitchSse(
            reply,
            (async function* () {
                yield { type: 'delta', chunk: 'a', at: 0 } as const;
            })(),
        );
    });
    const { response } = await visit(app);
    await response.text();
    expect(response.headers.get('access-control-allow-origin')).toBe(
        'https://app.example.test',
    );
    expect(response.headers.get('x-request-id')).toBe('r-1');
    expect(response.headers.get('cache-control')).toBe(
        'no-cache, no-transform',
    );
    expect(response.headers.get('content-type')).toBe('text/event-stream');
});
