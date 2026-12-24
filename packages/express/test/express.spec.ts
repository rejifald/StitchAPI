// Behavioural tests for @stitchapi/express, fully offline and dependency-free at runtime: instead of
// supertest we hand-build minimal mock `req`/`res` objects and call the middleware/handler/error
// middleware directly. The seam is built with a FAKE `adapter` (no network). Asserts the three public
// contracts: `stitch()` sets `req.stitch` (root + principal-bound), `streamStitchSse` writes the
// right SSE frames for a fake stream (delta / error / disconnect teardown), and
// `stitchError.handler` maps a StitchError to 502 (and `next(err)`s everything else).
import { currentStitch, stitch, stitchError, streamStitchSse } from '../src';
import * as api from '../src';
import type {
    ExpressStreamStitchSseOptions,
    StreamStitchSseOptions,
} from '../src';

import type { Request, Response } from 'express';
import { EventEmitter } from 'node:events';
import { RateLimitError, StitchError, isSeam, seam } from 'stitchapi';
import type {
    Adapter,
    AdapterRequest,
    AdapterResult,
    StitchEvent,
} from 'stitchapi';
import { describe, expect, test } from 'vitest';

// A fake adapter: return a canned response for any request, recording what it saw.
function fakeAdapter(handler: (req: AdapterRequest) => AdapterResult): {
    adapter: Adapter;
    seen: AdapterRequest[];
} {
    const seen: AdapterRequest[] = [];
    const adapter: Adapter = async (req) => {
        seen.push(req);
        return handler(req);
    };
    return { adapter, seen };
}

// Minimal Express-ish request: just the fields the middleware/helpers touch, plus an EventEmitter so
// `req.on('close')` works for the SSE disconnect path. Cast to Request at the call site.
function mockReq(headers: Record<string, string> = {}): Request & EventEmitter {
    const req = new EventEmitter() as EventEmitter & {
        headers: Record<string, string>;
        stitch?: unknown;
    };
    req.headers = headers;
    return req as unknown as Request & EventEmitter;
}

// Minimal Express-ish response: an EventEmitter (for `res.on('close')`) that records every write so
// the SSE body can be asserted, and that fakes the `status().json()` chain + `writeHead`/`flushHeaders`.
interface MockRes extends EventEmitter {
    locals: Record<string, unknown>;
    headersSent: boolean;
    statusCode: number;
    headers: Record<string, unknown>;
    written: string[];
    ended: boolean;
    jsonBody: unknown;
    writeHead(code: number, headers?: Record<string, unknown>): MockRes;
    flushHeaders(): void;
    write(chunk: string): boolean;
    end(): void;
    status(code: number): MockRes;
    set(headers: Record<string, string>): MockRes;
    json(body: unknown): MockRes;
    body(): string;
}

function mockRes(): MockRes {
    const res = new EventEmitter() as MockRes;
    res.locals = {};
    res.headersSent = false;
    res.statusCode = 200;
    res.headers = {};
    res.written = [];
    res.ended = false;
    res.jsonBody = undefined;
    res.writeHead = (code, headers = {}) => {
        res.statusCode = code;
        res.headers = { ...res.headers, ...headers };
        res.headersSent = true;
        return res;
    };
    res.flushHeaders = () => {
        res.headersSent = true;
    };
    res.write = (chunk: string) => {
        res.written.push(chunk);
        return true;
    };
    res.end = () => {
        res.ended = true;
        res.emit('close');
    };
    res.status = (code: number) => {
        res.statusCode = code;
        return res;
    };
    res.set = (headers) => {
        res.headers = { ...res.headers, ...headers };
        return res;
    };
    res.json = (b: unknown) => {
        res.jsonBody = b;
        return res;
    };
    res.body = () => res.written.join('');
    return res;
}

describe('stitch() middleware puts a seam on req', () => {
    test('sets req.stitch + res.locals.stitch to the root seam and calls next', async () => {
        const { adapter } = fakeAdapter(() => ({
            status: 200,
            headers: {},
            body: { id: 'u1' },
        }));
        const api = seam({ baseUrl: 'https://api.test', adapter });
        const req = mockReq();
        const res = mockRes();
        let nexted = false;

        stitch({ seam: api })(req, res as unknown as Response, () => {
            nexted = true;
        });

        expect(nexted).toBe(true);
        expect(isSeam(req.stitch)).toBe(true);
        // res.locals mirrors the same handle, and currentStitch reads it back.
        expect(res.locals['stitch']).toBe(req.stitch);
        expect(currentStitch(req)).toBe(req.stitch);
        // The handle can build a member that resolves against the fake adapter.
        const me = req.stitch.stitch<{ id: string }>({ path: '/me' });
        await expect(me()).resolves.toEqual({ id: 'u1' });
        await api.close();
    });

    test('binds a request-scoped principal — a lifecycle-free PrincipalSeam', async () => {
        const api = seam({ baseUrl: 'https://api.test' });
        const mw = stitch({
            seam: api,
            principal: (r) => (r.headers['x-user'] as string) || undefined,
        });

        // With a principal header → a bound handle that lacks the root-only `close` lever (ADR 0002).
        const reqA = mockReq({ 'x-user': 'alice' });
        mw(reqA, mockRes() as unknown as Response, () => undefined);
        expect('close' in reqA.stitch).toBe(false);
        expect(reqA.stitch).not.toBe(api);

        // Without it → the root seam (has `close`), proving the binding is request-scoped.
        const reqB = mockReq();
        mw(reqB, mockRes() as unknown as Response, () => undefined);
        expect(reqB.stitch).toBe(api);
        await api.close();
    });

    test('currentStitch returns undefined (never throws) when the middleware did not run', () => {
        expect(currentStitch(mockReq())).toBeUndefined();
    });
});

describe('streamStitchSse writes SSE frames to res', () => {
    test('only delta events become data: frames; the other events are not forwarded', async () => {
        async function* events(): AsyncGenerator<StitchEvent> {
            yield {
                type: 'start',
                name: 's',
                method: 'GET',
                url: '/x',
                input: {},
                at: 0,
            };
            yield { type: 'delta', chunk: 'hello', at: 1 };
            yield { type: 'delta', chunk: 'world', at: 2 };
            yield { type: 'done', ok: true, elapsed: 1, attempts: 1, at: 3 };
        }
        const res = mockRes();
        await streamStitchSse(res as unknown as Response, events());

        expect(res.statusCode).toBe(200);
        expect(res.headers['content-type']).toBe('text/event-stream');
        expect(res.body()).toBe(
            'data: hello\n\ndata: world\n\nevent: done\ndata: {}\n\n',
        );
        expect(res.ended).toBe(true);
    });

    test('by default an error event yields a stitch-error frame with a generic body, never the raw message', async () => {
        async function* events(): AsyncGenerator<StitchEvent> {
            yield { type: 'delta', chunk: 'partial', at: 1 };
            yield {
                type: 'error',
                name: 'StitchError',
                // A transport failure whose message discloses an internal hostname — it must NOT
                // reach the client (topology disclosure; same class PR #408 fixed on the
                // error-handler surface).
                message: 'getaddrinfo ENOTFOUND payments.internal.corp',
                status: 502,
                attempts: 1,
                at: 2,
            };
            // Never reached: the helper stops on `error`.
            yield { type: 'delta', chunk: 'unreachable', at: 3 };
        }
        const res = mockRes();
        await streamStitchSse(res as unknown as Response, events());

        // The stream still ends with a named `stitch-error` frame, but its data is generic.
        expect(res.body()).toBe(
            'data: partial\n\nevent: stitch-error\ndata: {"status":502,"message":"Bad Gateway"}\n\n',
        );
        expect(res.body()).not.toContain('payments.internal.corp');
        expect(res.body()).not.toContain('ENOTFOUND');
    });

    test('error (function shorthand) opts in to the raw message on the error frame', async () => {
        async function* events(): AsyncGenerator<StitchEvent> {
            yield { type: 'delta', chunk: 'partial', at: 1 };
            yield {
                type: 'error',
                name: 'StitchError',
                message: 'upstream blew up',
                attempts: 1,
                at: 2,
            };
        }
        const res = mockRes();
        await streamStitchSse(res as unknown as Response, events(), {
            error: (e) => e.message,
        });

        expect(res.body()).toBe(
            'data: partial\n\nevent: stitch-error\ndata: upstream blew up\n\n',
        );
    });

    test('error can be the full object: data + a custom event name + observe', async () => {
        const observed: unknown[] = [];
        async function* events(): AsyncGenerator<StitchEvent> {
            yield { type: 'delta', chunk: 'partial', at: 1 };
            yield {
                type: 'error',
                name: 'StitchError',
                message: 'upstream blew up',
                attempts: 1,
                at: 2,
            };
        }
        const res = mockRes();
        await streamStitchSse(res as unknown as Response, events(), {
            error: {
                data: (e) => e.message,
                event: 'failure',
                observe: (err) => observed.push(err),
            },
        });

        // The custom event name is used and error.data shapes the payload.
        expect(res.body()).toBe(
            'data: partial\n\nevent: failure\ndata: upstream blew up\n\n',
        );
        // observe saw the real server-side failure.
        expect(observed).toHaveLength(1);
        expect((observed[0] as Error).message).toBe('upstream blew up');
    });

    test('error.observe sees the real failure even when the client gets the generic token', async () => {
        const observed: unknown[] = [];
        async function* events(): AsyncGenerator<StitchEvent> {
            yield { type: 'delta', chunk: 'partial', at: 1 };
            yield {
                type: 'error',
                name: 'StitchError',
                message: 'getaddrinfo ENOTFOUND payments.internal.corp',
                status: 502,
                attempts: 1,
                at: 2,
            };
        }
        const res = mockRes();
        await streamStitchSse(res as unknown as Response, events(), {
            error: { observe: (err) => observed.push(err) },
        });

        // Client still gets the generic token — the raw message is withheld.
        expect(res.body()).toBe(
            'data: partial\n\nevent: stitch-error\ndata: {"status":502,"message":"Bad Gateway"}\n\n',
        );
        expect(res.body()).not.toContain('payments.internal.corp');
        // … but observe got the real failure server-side.
        expect((observed[0] as Error).message).toContain('ENOTFOUND');
    });

    test('the data mapper + named event shape each delta frame', async () => {
        async function* events(): AsyncGenerator<StitchEvent> {
            yield { type: 'delta', chunk: { text: 'a' }, at: 1 };
            yield { type: 'delta', chunk: { text: 'b' }, at: 2 };
        }
        const res = mockRes();
        await streamStitchSse(res as unknown as Response, events(), {
            delta: {
                event: 'token',
                data: (c) => (c as { text: string }).text,
            },
        });
        expect(res.body()).toBe(
            'event: token\ndata: a\n\nevent: token\ndata: b\n\nevent: done\ndata: {}\n\n',
        );
    });

    test('accepts the { stream() } arm of StitchEventSource (e.g. a StitchResult)', async () => {
        async function* events(): AsyncGenerator<StitchEvent> {
            yield { type: 'delta', chunk: 'via-stream', at: 1 };
        }
        const res = mockRes();
        await streamStitchSse(res as unknown as Response, {
            stream: () => events(),
        });
        expect(res.body()).toBe(
            'data: via-stream\n\nevent: done\ndata: {}\n\n',
        );
        expect(res.ended).toBe(true);
    });

    test('the default data mapper sends a string verbatim and JSON-stringifies an object', async () => {
        async function* events(): AsyncGenerator<StitchEvent> {
            yield { type: 'delta', chunk: 'plain', at: 1 };
            yield { type: 'delta', chunk: { a: 1 }, at: 2 };
        }
        const res = mockRes();
        await streamStitchSse(res as unknown as Response, events());

        expect(res.body()).toBe(
            'data: plain\n\ndata: {"a":1}\n\nevent: done\ndata: {}\n\n',
        );
    });

    test('delta as a function is shorthand for { data }', async () => {
        async function* events(): AsyncGenerator<StitchEvent> {
            yield { type: 'delta', chunk: { text: 'a' }, at: 1 };
            yield { type: 'delta', chunk: { text: 'b' }, at: 2 };
        }
        const res = mockRes();
        await streamStitchSse(res as unknown as Response, events(), {
            delta: (c) => (c as { text: string }).text,
        });
        expect(res.body()).toBe(
            'data: a\n\ndata: b\n\nevent: done\ndata: {}\n\n',
        );
    });

    test('the delta.id option emits an id: line per frame with the zero-based index', async () => {
        async function* events(): AsyncGenerator<StitchEvent> {
            yield { type: 'delta', chunk: 'a', at: 1 };
            yield { type: 'delta', chunk: 'b', at: 2 };
        }
        const res = mockRes();
        await streamStitchSse(res as unknown as Response, events(), {
            delta: { id: (chunk, index) => `${String(chunk)}-${index}` },
        });

        expect(res.body()).toBe(
            'id: a-0\ndata: a\n\nid: b-1\ndata: b\n\nevent: done\ndata: {}\n\n',
        );
    });

    test('a multi-line chunk gets one data: prefix per line (SSE spec)', async () => {
        async function* events(): AsyncGenerator<StitchEvent> {
            yield { type: 'delta', chunk: 'line1\nline2', at: 1 };
        }
        const res = mockRes();
        await streamStitchSse(res as unknown as Response, events());

        expect(res.body()).toBe(
            'data: line1\ndata: line2\n\nevent: done\ndata: {}\n\n',
        );
    });

    test('a client disconnect aborts the upstream iterator (iterator.return is called)', async () => {
        let returned = false;
        // A stream that blocks after the first delta until torn down — exactly the shape of a real
        // stitch `.stream()` generator: an in-flight `next()` only settles when `return()` is called,
        // so this verifies the disconnect path resolves the hanging read rather than leaking it.
        const source: AsyncIterable<StitchEvent> = {
            [Symbol.asyncIterator]() {
                let sentFirst = false;
                let resolvePending:
                    ((r: IteratorResult<StitchEvent>) => void) | undefined;
                return {
                    next() {
                        if (!sentFirst) {
                            sentFirst = true;
                            return Promise.resolve({
                                value: { type: 'delta', chunk: 'one', at: 1 },
                                done: false,
                            });
                        }
                        // Hang until `return()` settles the consumer's pending `next()`.
                        return new Promise((resolve) => {
                            resolvePending = resolve;
                        });
                    },
                    return() {
                        returned = true;
                        // A real generator's pending `next()` resolves `{ done: true }` on return().
                        resolvePending?.({ value: undefined, done: true });
                        return Promise.resolve({
                            value: undefined,
                            done: true,
                        });
                    },
                };
            },
        };

        const res = mockRes();
        const req = mockReq();
        const done = streamStitchSse(res as unknown as Response, source, {
            req,
        });
        // Let the first delta flush, then simulate the client dropping the connection.
        await Promise.resolve();
        await Promise.resolve();
        res.emit('close');
        await done;

        expect(returned).toBe(true);
        expect(res.body()).toBe('data: one\n\n');
    });

    // The throw path (not a surfaced `error` event): the upstream generator itself blows up —
    // an adapter/transport failure, a schema-drift throw, a `JSON.parse` in a `delta` mapper.
    // Without the catch arm the helper rejected out of the handler: no error frame, no
    // `error.observe` call, and the response left hanging. Peers (hono/elysia/nest/next) catch it.
    test('a throw mid-stream is caught: observe fires, a final generic stitch-error frame is written, and the response ends', async () => {
        const observed: unknown[] = [];
        async function* boom(): AsyncGenerator<StitchEvent> {
            yield { type: 'delta', chunk: 'partial', at: 1 };
            throw new Error('getaddrinfo ENOTFOUND payments.internal.corp');
        }
        const res = mockRes();

        // Resolves — the throw does not escape to the Express handler.
        await streamStitchSse(res as unknown as Response, boom(), {
            error: { observe: (err) => observed.push(err) },
        });

        expect(res.body()).toBe(
            'data: partial\n\nevent: stitch-error\ndata: {"status":500,"message":"Internal Server Error"}\n\n',
        );
        // The thrown message is withheld by default, exactly like the `error`-event path.
        expect(res.body()).not.toContain('payments.internal.corp');
        expect(res.body()).not.toContain('ENOTFOUND');
        // … but observe saw the real failure server-side.
        expect(observed).toHaveLength(1);
        expect((observed[0] as Error).message).toContain('ENOTFOUND');
        // The response is closed, not left open until the socket times out.
        expect(res.ended).toBe(true);
    });

    test('error opts in on the throw path too (the thrown error is normalised to an error event)', async () => {
        async function* boom(): AsyncGenerator<StitchEvent> {
            yield { type: 'delta', chunk: 'partial', at: 1 };
            throw new Error('stream blew up');
        }
        const res = mockRes();
        await streamStitchSse(res as unknown as Response, boom(), {
            error: { data: (e) => e.message, event: 'failure' },
        });

        expect(res.body()).toBe(
            'data: partial\n\nevent: failure\ndata: stream blew up\n\n',
        );
        expect(res.ended).toBe(true);
    });

    test('a non-Error throw is normalised too (still a generic frame by default)', async () => {
        const observed: unknown[] = [];
        async function* boom(): AsyncGenerator<StitchEvent> {
            yield { type: 'delta', chunk: 'partial', at: 1 };
            // eslint-disable-next-line @typescript-eslint/only-throw-error -- the point of the test: a non-Error throw is exactly what `toErrorEvent` has to normalise
            throw 'plain string failure';
        }
        const res = mockRes();
        await streamStitchSse(res as unknown as Response, boom(), {
            error: { observe: (err) => observed.push(err) },
        });

        expect(res.body()).toBe(
            'data: partial\n\nevent: stitch-error\ndata: {"status":500,"message":"Internal Server Error"}\n\n',
        );
        // observe gets the raw thrown value, unwrapped — it is the server-side hook.
        expect(observed).toEqual(['plain string failure']);
    });
});

describe('stitchError.handler maps a StitchError to HTTP', () => {
    test('maps a StitchError to 502 by default and does not leak the upstream status', () => {
        const err = new StitchError('down', { status: 503 });
        const res = mockRes();
        let nextedWith: unknown = 'untouched';
        stitchError.handler()(
            err,
            mockReq(),
            res as unknown as Response,
            (e?: unknown) => {
                nextedWith = e;
            },
        );

        expect(res.statusCode).toBe(502); // gateway default — upstream 503 is not leaked
        // The default body is the generic, status-tied phrase — NOT the raw upstream message.
        expect(res.jsonBody).toEqual({
            error: { status: 502, message: 'Bad Gateway' },
        });
        expect(nextedWith).toBe('untouched'); // mapped, so next() was not called
    });

    test('does not leak a transport failure message (internal hostname) by default', () => {
        // The exact shape core throws for a BYO-adapter/DNS failure: message carries the host.
        const err = new StitchError(
            'getaddrinfo ENOTFOUND payments.internal.corp',
        );
        const res = mockRes();
        stitchError.handler()(
            err,
            mockReq(),
            res as unknown as Response,
            () => undefined,
        );

        expect(res.statusCode).toBe(502); // status stays masked
        const serialized = JSON.stringify(res.jsonBody);
        expect(serialized).not.toContain('payments.internal.corp');
        expect(serialized).not.toContain('ENOTFOUND');
        expect(res.jsonBody).toEqual({
            error: { status: 502, message: 'Bad Gateway' },
        });
    });

    test('does not leak the upstream status message (`HTTP 401`) by default', () => {
        // core builds `HTTP <status>` (packages/core/src/engine.ts) for an upstream error.
        const err = new StitchError('HTTP 401', { status: 401 });
        const res = mockRes();
        stitchError.handler()(
            err,
            mockReq(),
            res as unknown as Response,
            () => undefined,
        );

        expect(res.statusCode).toBe(502);
        expect(JSON.stringify(res.jsonBody)).not.toContain('HTTP 401');
        expect(res.jsonBody).toEqual({
            error: { status: 502, message: 'Bad Gateway' },
        });
    });

    test('the `body` opt-in still includes the raw message', () => {
        const err = new StitchError(
            'getaddrinfo ENOTFOUND payments.internal.corp',
        );
        const res = mockRes();
        stitchError.handler({ body: (e) => ({ error: e.message }) })(
            err,
            mockReq(),
            res as unknown as Response,
            () => undefined,
        );

        // The escape hatch is preserved — callers who want the message can still opt in.
        expect(res.jsonBody).toEqual({
            error: 'getaddrinfo ENOTFOUND payments.internal.corp',
        });
    });

    test('can propagate the upstream status', () => {
        const err = new StitchError('limited', { status: 429 });
        const res = mockRes();
        stitchError.handler({ status: (e) => e.status ?? 502 })(
            err,
            mockReq(),
            res as unknown as Response,
            () => undefined,
        );
        expect(res.statusCode).toBe(429);
    });

    test('passes a non-stitch error to next(err) untouched', () => {
        const plain = new Error('not a stitch error');
        const res = mockRes();
        let nextedWith: unknown;
        stitchError.handler()(
            plain,
            mockReq(),
            res as unknown as Response,
            (e?: unknown) => {
                nextedWith = e;
            },
        );
        expect(nextedWith).toBe(plain);
        expect(res.jsonBody).toBeUndefined(); // not handled here
    });

    test('stitchError.is recognises a StitchError, its subclasses and a name-only lookalike', () => {
        expect(stitchError.is(new StitchError('x'))).toBe(true);
        expect(
            stitchError.is(
                new RateLimitError({
                    status: 429,
                    response: { status: 429, headers: {}, body: null },
                }),
            ),
        ).toBe(true);
        // Fail-safe: an `Error` named after a stitch failure matches without core's brand (a
        // copy of the class older than the brand, or a lookalike). Over-recognising only redacts
        // more; any other name still falls through.
        for (const name of ['StitchError', 'RateLimitError'])
            expect(
                stitchError.is(Object.assign(new Error('x'), { name })),
            ).toBe(true);
        expect(
            stitchError.is(
                Object.assign(new Error('x'), { name: 'TypeError' }),
            ),
        ).toBe(false);
        expect(stitchError.is(new Error('plain'))).toBe(false);
        expect(stitchError.is('nope')).toBe(false);
    });

    // #867: `RateLimitError` sets `name = 'RateLimitError'`, so the old name check missed it and the
    // error fell through to Express's default handler with the raw upstream message.
    test('a RateLimitError gets the generic default body, never the raw message', () => {
        const err = new RateLimitError({
            status: 429,
            retryAfter: 30_000,
            response: { status: 429, headers: {}, body: null },
            message: 'quota exceeded for tenant acme on payments.internal.corp',
        });
        const res = mockRes();
        let nextedWith: unknown = 'untouched';
        stitchError.handler()(
            err,
            mockReq(),
            res as unknown as Response,
            (e?: unknown) => {
                nextedWith = e;
            },
        );

        expect(nextedWith).toBe('untouched'); // mapped here, not passed on
        expect(res.statusCode).toBe(502);
        expect(res.jsonBody).toEqual({
            error: { status: 502, message: 'Bad Gateway' },
        });
        expect(JSON.stringify(res.jsonBody)).not.toContain('payments.internal');
    });
});

// --- public-surface pin: the error family is ONE namespace -------------------
//
// This package has no dedicated public-surface spec (only core does), so the pin lives here,
// beside the behaviour it guards. It mirrors the intent of core's `REMOVED_SECRET_FUNCTIONS`
// in `packages/core/test/public-api-surface.spec.ts`, in both directions:
//
//  - PRESENT, as a WHOLE: `stitchError` is an OBJECT whose members are exactly `is` and `handler` (no `map`: an Express error
//    middleware writes onto the mutable `res` and returns no mapped value to hand back).
//    The key set is pinned rather than each member independently, so adding or dropping one is
//    a deliberate edit here — the same call core's `SECRET_NAMESPACE_MEMBERS` makes. Object-ness
//    is asserted explicitly because `stitchError` was a FUNCTION in `@stitchapi/hono` before the
//    fold, and a bare `typeof === 'function'` check would have passed for it.
//  - ABSENT: every verb-prefixed spelling the namespace replaced, across all six adapters — not
//    only the ones this package carried. Pre-GA `rc`, so they were removed outright rather than
//    aliased (CONTRACT.md P19); re-adding one would put two spellings of one call back on the
//    barrel, which is exactly the drift this fold closes.
describe('public surface: the stitchError namespace', () => {
    const MEMBERS = ['is', 'handler'] as const;

    test('exports stitchError as a namespace object', () => {
        expect(typeof api.stitchError).toBe('object');
        expect(Object.keys(api.stitchError).sort()).toEqual(
            [...MEMBERS].sort(),
        );
    });

    test.each(MEMBERS)('exports stitchError.%s as a function', (member) => {
        expect(
            typeof (api.stitchError as Record<string, unknown>)[member],
        ).toBe('function');
    });

    test.each([
        'isStitchError',
        'stitchErrorHandler',
        'stitchOnError',
        'stitchErrorResponse',
        'toHttpException',
    ] as const)('does NOT export %s — the namespace replaced it', (name) => {
        expect(name in (api as Record<string, unknown>)).toBe(false);
    });
});

// --- public-surface pin: the SSE option types are P9-clean -------------------
//
// `StreamStitchSseOptions` is what FOUR peer hosts (elysia/fastify/hono/nest) export as a bare
// alias of core's `SseEmitOptions`. Express used to export that same name for a DIFFERENT shape —
// it added an Express-typed `req` — so one exported identifier denoted two structural contracts
// (P9). The divergent side is now framework-qualified, `ExpressStreamStitchSseOptions`, per ADR
// 0012 rule 6 (the `SolidStitchStore`/`SvelteStitchStore` precedent).
//
// Types vanish at runtime, so this pin is a COMPILE-time one: `check:types` typechecks `test/**`
// (tsconfig `include`), and the `@ts-expect-error` below turns into a build failure the moment
// `req` creeps back onto the shared name.
describe('public surface: the SSE option types are P9-clean', () => {
    test('req lives on the Express-qualified type, never on the host-parity one', () => {
        const shared: StreamStitchSseOptions = {
            delta: (c) => String(c),
            // @ts-expect-error — `req` is not part of the host-parity shape: it belongs to
            // ExpressStreamStitchSseOptions. If this line stops erroring, the P9 clash is back.
            req: mockReq(),
        };
        const expressOnly: ExpressStreamStitchSseOptions = {
            delta: (c) => String(c),
            req: mockReq(),
        };

        // The qualified type is a superset, so the shared shape is still a valid argument.
        expect(typeof shared.delta).toBe('function');
        expect(expressOnly.req).toBeDefined();
    });
});
