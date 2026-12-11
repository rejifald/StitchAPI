// GOLDEN (#854): the SSE bytes this host writes for one fixed run, compared byte for byte with
// test/__golden__/sse-run.txt. All six hosts (`@stitchapi/{elysia,express,fastify,hono,nest,next}`)
// run the same events with default options, so their goldens side by side show where the hosts'
// wire output agrees and where it does not. The SSE event format is still being decided (#868,
// #869); this golden is expected to change when that lands. Update with
// `vitest run test/sse-golden.spec.ts -u` and review the diff as a wire change.
import { streamStitchSse } from '../src';

import Fastify from 'fastify';
import type { StitchEvent } from 'stitchapi';
import { expect, test } from 'vitest';

// The fixed run: control events (not forwarded), a string, an object and a two-line delta, then a
// terminal error whose raw message must not reach the client by default.
const RUN: StitchEvent[] = [
    {
        type: 'start',
        name: 'chat',
        method: 'POST',
        url: 'https://api.example.test/v1/chat',
        input: {},
        at: 0,
    },
    { type: 'progress', phase: 'request', attempt: 1, at: 1 },
    { type: 'delta', chunk: 'hello', at: 2 },
    { type: 'delta', chunk: { text: 'wor', n: 1 }, at: 3 },
    { type: 'delta', chunk: 'two\nlines', at: 4 },
    {
        type: 'error',
        name: 'StitchError',
        message: 'getaddrinfo ENOTFOUND upstream.internal',
        status: 502,
        attempts: 1,
        at: 5,
    },
    { type: 'delta', chunk: 'unreachable', at: 6 },
];

async function* run(): AsyncGenerator<StitchEvent, void> {
    for (const event of RUN) yield event;
}

test('the fixed run writes the golden SSE bytes', async () => {
    const app = Fastify();
    app.get('/sse', (_request, reply) => streamStitchSse(reply, run()));
    try {
        const res = await app.inject({ method: 'GET', url: '/sse' });
        await expect(res.body).toMatchFileSnapshot('./__golden__/sse-run.txt');
    } finally {
        await app.close();
    }
});
