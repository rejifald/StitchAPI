// Focused tests for @stitchapi/hono's `streamStitchSse`. The behavioural
// `hono.spec.ts` only exercises the basic delta→`data:` path (always with a
// custom `data` mapper) and the error-event frame. This drives the helper
// directly with hand-rolled `StitchEvent` generators (its `StitchEventSource`
// accepts any event iterable — no seam, no adapter) to cover the untested
// surface: the DEFAULT data mapper, the `event:` label, the `onError` callback,
// control events not being forwarded, and the throw-mid-stream catch path.
import { streamStitchSse } from '../src';

import { Hono } from 'hono';
import type { StitchEvent } from 'stitchapi';
import { describe, expect, test } from 'vitest';

/** An async event source over a fixed list, yielding on a microtask per event. */
async function* gen(events: StitchEvent[]): AsyncGenerator<StitchEvent, void> {
    for (const e of events) {
        await Promise.resolve();
        yield e;
    }
}

/** The `data:` lines of an SSE body, in order. */
function dataLines(body: string): string[] {
    return body
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.trimEnd());
}

describe('streamStitchSse — delta mapping', () => {
    test('the default data mapper sends a string verbatim and JSON-stringifies an object', async () => {
        const app = new Hono();
        app.get('/x', (c) =>
            streamStitchSse(
                c,
                gen([
                    { type: 'delta', chunk: 'hello', at: 0 },
                    { type: 'delta', chunk: { a: 1 }, at: 0 },
                    { type: 'done', ok: true, elapsed: 1, attempts: 1, at: 0 },
                ]),
            ),
        );

        const res = await app.request('/x');
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('text/event-stream');
        const body = await res.text();
        expect(body).toContain('data: hello');
        expect(body).toContain('data: {"a":1}');
    });

    test('the event option labels each delta message', async () => {
        const app = new Hono();
        app.get('/x', (c) =>
            streamStitchSse(
                c,
                gen([
                    { type: 'delta', chunk: 't1', at: 0 },
                    { type: 'delta', chunk: 't2', at: 0 },
                    { type: 'done', ok: true, elapsed: 1, attempts: 1, at: 0 },
                ]),
                { delta: { event: 'token' } },
            ),
        );

        const body = await (await app.request('/x')).text();
        expect(body).toContain('event: token');
        expect(body).toContain('data: t1');
        expect(body).toContain('data: t2');
    });

    test('a { stream() } holder (StitchResult-shaped source) is unwrapped and driven', async () => {
        const app = new Hono();
        const holder = {
            stream: () =>
                gen([
                    { type: 'delta', chunk: 'held', at: 0 },
                    { type: 'done', ok: true, elapsed: 1, attempts: 1, at: 0 },
                ]),
        };
        app.get('/x', (c) => streamStitchSse(c, holder));

        const body = await (await app.request('/x')).text();
        expect(dataLines(body)).toEqual(['data: held', 'data: {}']);
    });

    test('a custom data mapper pulls text out of a structured chunk', async () => {
        const app = new Hono();
        app.get('/x', (c) =>
            streamStitchSse(
                c,
                gen([
                    { type: 'delta', chunk: { text: 'pulled' }, at: 0 },
                    { type: 'done', ok: true, elapsed: 1, attempts: 1, at: 0 },
                ]),
                { delta: (chunk) => (chunk as { text: string }).text },
            ),
        );

        const body = await (await app.request('/x')).text();
        expect(body).toContain('data: pulled');
    });

    test('delta.id emits an id: line per message with the zero-based index', async () => {
        const app = new Hono();
        app.get('/x', (c) =>
            streamStitchSse(
                c,
                gen([
                    { type: 'delta', chunk: 'a', at: 0 },
                    { type: 'delta', chunk: 'b', at: 0 },
                    { type: 'done', ok: true, elapsed: 1, attempts: 1, at: 0 },
                ]),
                {
                    delta: {
                        id: (chunk, index) => `${String(chunk)}-${index}`,
                    },
                },
            ),
        );

        const body = await (await app.request('/x')).text();
        expect(body).toContain('id: a-0');
        expect(body).toContain('id: b-1');
    });
});

describe('streamStitchSse — control events', () => {
    test('start/progress/result/done are consumed but not forwarded — only deltas reach the client', async () => {
        const app = new Hono();
        app.get('/x', (c) =>
            streamStitchSse(
                c,
                gen([
                    {
                        type: 'start',
                        name: 'x',
                        method: 'GET',
                        url: 'https://api.test/x',
                        input: {},
                        at: 0,
                    },
                    { type: 'progress', phase: 'request', attempt: 1, at: 0 },
                    { type: 'delta', chunk: 'only-this', at: 0 },
                    {
                        type: 'result',
                        data: { leak: 'SHOULD-NOT-APPEAR' },
                        status: 200,
                        attempts: 1,
                        at: 0,
                    },
                    { type: 'done', ok: true, elapsed: 1, attempts: 1, at: 0 },
                ]),
            ),
        );

        const body = await (await app.request('/x')).text();
        expect(dataLines(body)).toEqual(['data: only-this', 'data: {}']);
        // The result value is a control payload — it must never reach the wire.
        expect(body).not.toContain('SHOULD-NOT-APPEAR');
    });
});

describe('streamStitchSse — error paths', () => {
    test('by default an error event writes a generic stitch-error frame (raw message withheld), while error.observe still gets the real failure', async () => {
        let captured: unknown;
        const app = new Hono();
        app.get('/x', (c) =>
            streamStitchSse(
                c,
                gen([
                    { type: 'delta', chunk: 'a', at: 0 },
                    {
                        type: 'error',
                        name: 'StitchError',
                        // Discloses an internal hostname — must NOT reach the client (topology
                        // disclosure; same class PR #408 fixed on the error-handler surface).
                        message: 'getaddrinfo ENOTFOUND payments.internal.corp',
                        status: 502,
                        attempts: 1,
                        at: 0,
                    },
                    // Anything after the error must not be forwarded.
                    { type: 'delta', chunk: 'never', at: 0 },
                ]),
                {
                    error: {
                        observe: (e) => {
                            captured = e;
                        },
                    },
                },
            ),
        );

        const body = await (await app.request('/x')).text();
        expect(body).toContain('data: a');
        expect(body).toContain('event: stitch-error');
        expect(body).toContain('data: {"status":502,"message":"Bad Gateway"}');
        // The raw message is withheld from the client by default …
        expect(body).not.toContain('payments.internal.corp');
        expect(body).not.toContain('ENOTFOUND');
        expect(body).not.toContain('never');
        // … but error.observe still sees the real failure server-side (for logging).
        expect(captured).toBeInstanceOf(Error);
        expect((captured as Error).message).toBe(
            'getaddrinfo ENOTFOUND payments.internal.corp',
        );
    });

    test('error (function shorthand) opts in to the raw message on the error frame', async () => {
        const app = new Hono();
        app.get('/x', (c) =>
            streamStitchSse(
                c,
                gen([
                    { type: 'delta', chunk: 'a', at: 0 },
                    {
                        type: 'error',
                        name: 'StitchError',
                        message: 'upstream failed',
                        attempts: 1,
                        at: 0,
                    },
                ]),
                { error: (e) => e.message },
            ),
        );

        const body = await (await app.request('/x')).text();
        expect(body).toContain('event: stitch-error');
        expect(body).toContain('data: upstream failed');
    });

    test('a throw mid-stream is caught: error.observe fires and a final generic stitch-error frame is written (raw message withheld)', async () => {
        let captured: unknown;
        async function* boom(): AsyncGenerator<StitchEvent, void> {
            yield { type: 'delta', chunk: 'a', at: 0 };
            throw new Error('getaddrinfo ENOTFOUND payments.internal.corp');
        }

        const app = new Hono();
        app.get('/x', (c) =>
            streamStitchSse(c, boom(), {
                error: {
                    observe: (e) => {
                        captured = e;
                    },
                },
            }),
        );

        const body = await (await app.request('/x')).text();
        expect(body).toContain('data: a');
        expect(body).toContain('event: stitch-error');
        expect(body).toContain(
            'data: {"status":500,"message":"Internal Server Error"}',
        );
        expect(body).not.toContain('payments.internal.corp');
        expect(body).not.toContain('ENOTFOUND');
        // error.observe still sees the real thrown error server-side.
        expect((captured as Error).message).toBe(
            'getaddrinfo ENOTFOUND payments.internal.corp',
        );
    });

    test('error opts in on the throw path too (thrown error normalised to an error event)', async () => {
        async function* boom(): AsyncGenerator<StitchEvent, void> {
            yield { type: 'delta', chunk: 'a', at: 0 };
            throw new Error('stream blew up');
        }

        const app = new Hono();
        app.get('/x', (c) =>
            streamStitchSse(c, boom(), { error: (e) => e.message }),
        );

        const body = await (await app.request('/x')).text();
        expect(body).toContain('event: stitch-error');
        expect(body).toContain('data: stream blew up');
    });
});
