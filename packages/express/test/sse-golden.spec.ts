// GOLDEN (#854): the SSE bytes this host writes for one fixed run, compared byte for byte with
// test/__golden__/sse-run.txt. All six hosts (`@stitchapi/{elysia,express,fastify,hono,nest,next}`)
// run the same events with default options, so their goldens side by side show where the hosts'
// wire output agrees and where it does not. The SSE event format is still being decided (#868,
// #869); this golden is expected to change when that lands. Update with
// `vitest run test/sse-golden.spec.ts -u` and review the diff as a wire change.
import { streamStitchSse } from '../src';

import type { Response } from 'express';
import { EventEmitter } from 'node:events';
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

// A minimal in-house `Response`: the helper writes frames straight to it (a Node ServerResponse).
function recordingRes(): { res: Response; body: () => string } {
    const written: string[] = [];
    const res = Object.assign(new EventEmitter(), {
        headersSent: false,
        statusCode: 200,
        writeHead(this: { headersSent: boolean }) {
            this.headersSent = true;
            return res;
        },
        flushHeaders(this: { headersSent: boolean }) {
            this.headersSent = true;
        },
        write(chunk: string) {
            written.push(chunk);
            return true;
        },
        end() {
            res.emit('close');
        },
    });
    return { res: res as unknown as Response, body: () => written.join('') };
}

test('the fixed run writes the golden SSE bytes', async () => {
    const { res, body } = recordingRes();
    await streamStitchSse(res, run());
    await expect(body()).toMatchFileSnapshot('./__golden__/sse-run.txt');
});
