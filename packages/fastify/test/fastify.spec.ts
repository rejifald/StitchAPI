// Behavioural tests for @stitchapi/fastify, fully offline: the seam is built with a FAKE
// `adapter` (no network), so every stitch call resolves against canned responses. We drive the
// app with `fastify.inject()` and assert the four contracts: the seam is decorated, the
// request-scoped principal binds (a route reads `currentStitch()` and `request.stitch`),
// `streamStitchSse` streams events, and `stitchError.handler` maps a StitchError to a status.
import {
    currentStitch,
    stitchError,
    stitchPlugin,
    streamStitchSse,
} from '../src';
import * as api from '../src';

import Fastify from 'fastify';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import type {
    Adapter,
    AdapterRequest,
    AdapterResult,
    Seam,
    StitchEvent,
} from 'stitchapi';
import { RateLimitError, StitchError, isSeam } from 'stitchapi';
import { afterEach, describe, expect, test } from 'vitest';

// A fake adapter: route by URL path so one seam serves several test endpoints. It records the
// requests it sees so a test can assert the principal-scoped auth state, etc.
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

const apps: { close: () => Promise<void> }[] = [];
afterEach(async () => {
    while (apps.length) await apps.pop()!.close();
});

describe('stitchPlugin', () => {
    test('decorates the app with the seam (built from a seam config)', async () => {
        const { adapter } = fakeAdapter(() => ({
            status: 200,
            headers: {},
            body: { ok: true },
        }));
        const app = Fastify();
        apps.push(app);
        await app.register(stitchPlugin, {
            seam: { baseUrl: 'https://api.test', adapter },
            logger: false,
        });
        await app.ready();

        expect(isSeam(app.stitch)).toBe(true);
        // The decorated seam can build a member that hits the fake adapter.
        const me = app.stitch.stitch<{ ok: boolean }>({ path: '/me' });
        await expect(me()).resolves.toEqual({ ok: true });
    });

    test('borrows a prebuilt seam and never closes it by default', async () => {
        const { adapter } = fakeAdapter(() => ({
            status: 200,
            headers: {},
            body: { ok: true },
        }));
        const { seam } = await import('stitchapi');
        let closed = false;
        const borrowed = seam({ baseUrl: 'https://api.test', adapter });
        const origClose = borrowed.close.bind(borrowed);
        borrowed.close = async () => {
            closed = true;
            await origClose();
        };

        const app = Fastify();
        await app.register(stitchPlugin, { seam: borrowed });
        await app.ready();
        expect(app.stitch).toBe(borrowed);
        await app.close();
        // A borrowed seam is the app's to dispose — the plugin must not close it.
        expect(closed).toBe(false);
    });

    test('closes a seam it BUILT on app close (ownsSeam = closeSeam ?? built)', async () => {
        // The build/borrow discriminant is now `isSeam(options.seam)` rather than a
        // `seamConfig` key, so pin the ownership rule it feeds: a BUILT seam is owned.
        const { adapter } = fakeAdapter(() => ({
            status: 200,
            headers: {},
            body: {},
        }));
        const app = Fastify();
        await app.register(stitchPlugin, {
            seam: { baseUrl: 'https://api.test', adapter },
            logger: false,
        });
        await app.ready();

        let closed = false;
        const built = app.stitch;
        const origClose = built.close.bind(built);
        built.close = async () => {
            closed = true;
            await origClose();
        };
        await app.close();
        expect(closed).toBe(true);
    });

    test('binds a request-scoped principal on request.stitch and currentStitch()', async () => {
        const { adapter } = fakeAdapter((req) => ({
            status: 200,
            headers: {},
            // Echo back the request URL so the test can confirm the call went through.
            body: { url: req.url },
        }));
        const app = Fastify();
        apps.push(app);
        await app.register(stitchPlugin, {
            seam: { baseUrl: 'https://api.test', adapter },
            principal: (r) => (r.headers['x-tenant'] as string) || undefined,
            logger: false,
        });

        app.get('/whoami', async (request) => {
            // request.stitch and currentStitch() must be the SAME per-request host.
            const ambient = currentStitch();
            const fromReq = request.stitch;
            const sameHost = ambient === fromReq;
            // The host has a principal bound → its __config is the shared (redacted) fragment;
            // the important contract is that a principal-bound handle has no lifecycle levers.
            const isPrincipalBound =
                !('close' in fromReq) && !('flush' in fromReq);
            return { sameHost, isPrincipalBound };
        });
        await app.ready();

        const res = await app.inject({
            method: 'GET',
            url: '/whoami',
            headers: { 'x-tenant': 'acme' },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ sameHost: true, isPrincipalBound: true });
    });

    test('falls back to the root seam when no principal is resolved', async () => {
        const { adapter } = fakeAdapter(() => ({
            status: 200,
            headers: {},
            body: {},
        }));
        const app = Fastify();
        apps.push(app);
        await app.register(stitchPlugin, {
            seam: { baseUrl: 'https://api.test', adapter },
            principal: () => undefined, // anonymous
            logger: false,
        });
        app.get('/root', async (request) => ({
            isRoot: request.stitch === app.stitch,
        }));
        await app.ready();

        const res = await app.inject({ method: 'GET', url: '/root' });
        expect(res.json()).toEqual({ isRoot: true });
    });

    test('streamStitchSse streams delta events to the reply', async () => {
        // A hand-built event stream — the SSE bridge consumes any AsyncIterable<StitchEvent>.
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
        const app = Fastify();
        apps.push(app);
        await app.register(stitchPlugin, {
            seam: {
                baseUrl: 'https://api.test',
                adapter: fakeAdapter(() => ({
                    status: 200,
                    headers: {},
                    body: {},
                })).adapter,
            },
            logger: false,
        });
        app.get('/sse', (_request, reply) => streamStitchSse(reply, events()));
        await app.ready();

        const res = await app.inject({ method: 'GET', url: '/sse' });
        expect(res.statusCode).toBe(200);
        expect(res.headers['content-type']).toContain('text/event-stream');
        // Only the two delta chunks become frames; control events are not forwarded.
        expect(res.body).toBe(
            'data: hello\n\ndata: world\n\nevent: done\ndata: {}\n\n',
        );
    });

    test('accepts the { stream() } arm of StitchEventSource', async () => {
        async function* events(): AsyncGenerator<StitchEvent> {
            yield { type: 'delta', chunk: 'via-stream()', at: 1 };
            yield { type: 'done', ok: true, elapsed: 1, attempts: 1, at: 2 };
        }
        // Anything with a `.stream()` handing back the iterable — e.g. a StitchResult.
        const source = { stream: () => events() };
        const app = Fastify();
        apps.push(app);
        await app.register(stitchPlugin, {
            seam: {
                baseUrl: 'https://api.test',
                adapter: fakeAdapter(() => ({
                    status: 200,
                    headers: {},
                    body: {},
                })).adapter,
            },
            logger: false,
        });
        app.get('/sse-source', (_request, reply) =>
            streamStitchSse(reply, source),
        );
        await app.ready();

        const res = await app.inject({ method: 'GET', url: '/sse-source' });
        expect(res.body).toBe(
            'data: via-stream()\n\nevent: done\ndata: {}\n\n',
        );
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
        }
        const app = Fastify();
        apps.push(app);
        await app.register(stitchPlugin, {
            seam: {
                baseUrl: 'https://api.test',
                adapter: fakeAdapter(() => ({
                    status: 200,
                    headers: {},
                    body: {},
                })).adapter,
            },
            logger: false,
        });
        app.get('/sse-err', (_request, reply) =>
            streamStitchSse(reply, events()),
        );
        await app.ready();

        const res = await app.inject({ method: 'GET', url: '/sse-err' });
        // The stream still ends with a named `error` frame, but the data is a generic token.
        expect(res.body).toBe(
            'data: partial\n\nevent: stitch-error\ndata: {"status":502,"message":"Bad Gateway"}\n\n',
        );
        expect(res.body).not.toContain('payments.internal.corp');
        expect(res.body).not.toContain('ENOTFOUND');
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
        const app = Fastify();
        apps.push(app);
        await app.register(stitchPlugin, {
            seam: {
                baseUrl: 'https://api.test',
                adapter: fakeAdapter(() => ({
                    status: 200,
                    headers: {},
                    body: {},
                })).adapter,
            },
            logger: false,
        });
        app.get('/sse-err', (_request, reply) =>
            streamStitchSse(reply, events(), { error: (e) => e.message }),
        );
        await app.ready();

        const res = await app.inject({ method: 'GET', url: '/sse-err' });
        expect(res.body).toBe(
            'data: partial\n\nevent: stitch-error\ndata: upstream blew up\n\n',
        );
    });

    test('error.observe sees the real failure while the client gets the generic token', async () => {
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
        const app = Fastify();
        apps.push(app);
        await app.register(stitchPlugin, {
            seam: {
                baseUrl: 'https://api.test',
                adapter: fakeAdapter(() => ({
                    status: 200,
                    headers: {},
                    body: {},
                })).adapter,
            },
            logger: false,
        });
        app.get('/sse-err', (_request, reply) =>
            streamStitchSse(reply, events(), {
                error: { observe: (err) => observed.push(err) },
            }),
        );
        await app.ready();

        const res = await app.inject({ method: 'GET', url: '/sse-err' });
        // Client still gets the generic token — the raw message is withheld.
        expect(res.body).toBe(
            'data: partial\n\nevent: stitch-error\ndata: {"status":502,"message":"Bad Gateway"}\n\n',
        );
        expect(res.body).not.toContain('payments.internal.corp');
        // … but observe got the real failure server-side.
        expect((observed[0] as Error).message).toContain('ENOTFOUND');
    });

    test('a throw mid-stream still ends the reply with a stitch-error frame', async () => {
        // The upstream generator THROWS instead of surfacing an `error` event — an adapter socket
        // that dies mid-stream, a `transform` that blows up on a chunk. Without the consume
        // loop's catch arm the hijacked reply just ended: no error frame reached the
        // client and `error.observe` never fired (CONTRACT.md P16 — the four peer hosts all
        // handle it).
        const observed: unknown[] = [];
        async function* events(): AsyncGenerator<StitchEvent> {
            yield { type: 'delta', chunk: 'partial', at: 1 };
            throw new Error('getaddrinfo ENOTFOUND payments.internal.corp');
        }
        const app = Fastify();
        apps.push(app);
        await app.register(stitchPlugin, {
            seam: {
                baseUrl: 'https://api.test',
                adapter: fakeAdapter(() => ({
                    status: 200,
                    headers: {},
                    body: {},
                })).adapter,
            },
            logger: false,
        });
        app.get('/sse-throw', (_request, reply) =>
            streamStitchSse(reply, events(), {
                error: { observe: (err) => observed.push(err) },
            }),
        );
        await app.ready();

        const res = await app.inject({ method: 'GET', url: '/sse-throw' });
        expect(res.body).toBe(
            'data: partial\n\nevent: stitch-error\ndata: {"status":500,"message":"Internal Server Error"}\n\n',
        );
        // The throw is framed with the SAME generic token as a surfaced error event — the raw
        // message can disclose internal topology.
        expect(res.body).not.toContain('payments.internal.corp');
        expect(res.body).not.toContain('ENOTFOUND');
        // … while `error.observe` still sees the real throw server-side.
        expect((observed[0] as Error).message).toContain('ENOTFOUND');
    });

    test('error.data shapes a throw exactly as it shapes an error event', async () => {
        // `toErrorEvent` normalises the throw, so an `error.data` opt-in sees one consistent
        // shape whether the failure arrived as an event or as an exception.
        async function* events(): AsyncGenerator<StitchEvent> {
            yield { type: 'delta', chunk: 'partial', at: 1 };
            throw new Error('upstream blew up');
        }
        const app = Fastify();
        apps.push(app);
        await app.register(stitchPlugin, {
            seam: {
                baseUrl: 'https://api.test',
                adapter: fakeAdapter(() => ({
                    status: 200,
                    headers: {},
                    body: {},
                })).adapter,
            },
            logger: false,
        });
        app.get('/sse-throw', (_request, reply) =>
            streamStitchSse(reply, events(), { error: (e) => e.message }),
        );
        await app.ready();

        const res = await app.inject({ method: 'GET', url: '/sse-throw' });
        expect(res.body).toBe(
            'data: partial\n\nevent: stitch-error\ndata: upstream blew up\n\n',
        );
    });

    test('the registered error handler maps a StitchError to 502 by default', async () => {
        // The fake adapter returns 503 → the stitch throws a StitchError with status 503.
        const { adapter } = fakeAdapter(() => ({
            status: 503,
            headers: {},
            body: { message: 'down' },
        }));
        const app = Fastify();
        apps.push(app);
        await app.register(stitchPlugin, {
            seam: { baseUrl: 'https://api.test', adapter },
            logger: false,
        });
        app.get('/fail', async (request) => {
            // No try/catch — the thrown StitchError is mapped by the plugin's error handler.
            return request.stitch.stitch({ path: '/down' })();
        });
        await app.ready();

        const res = await app.inject({ method: 'GET', url: '/fail' });
        expect(res.statusCode).toBe(502); // gateway default — upstream 503 is not leaked
        // The default body is the generic, status-tied phrase — NOT the raw upstream message.
        expect(res.json()).toEqual({
            error: { status: 502, message: 'Bad Gateway' },
        });
    });

    test('the error handler can propagate the upstream status', async () => {
        const { adapter } = fakeAdapter(() => ({
            status: 429,
            headers: {},
            body: {},
        }));
        const app = Fastify();
        apps.push(app);
        await app.register(stitchPlugin, {
            seam: { baseUrl: 'https://api.test', adapter },
            logger: false,
            errorHandler: { status: (e) => e.status ?? 502 },
        });
        app.get('/limited', async (request) =>
            request.stitch.stitch({ path: '/limited' })(),
        );
        await app.ready();

        const res = await app.inject({ method: 'GET', url: '/limited' });
        expect(res.statusCode).toBe(429);
    });

    // #867, the audit probe: `RateLimitError` sets `name = 'RateLimitError'`, so the old
    // `name === 'StitchError'` guard rethrew it and Fastify's default handler answered 429 with the
    // raw upstream message. A real delegate-backoff stitch reproduces it end to end.
    test('a RateLimitError gets the generic default body, never the raw message', async () => {
        const { adapter } = fakeAdapter(() => ({
            status: 429,
            headers: { 'retry-after': '30' },
            body: { error: 'quota exceeded on payments.internal.corp' },
        }));
        const app = Fastify();
        apps.push(app);
        await app.register(stitchPlugin, {
            seam: { baseUrl: 'https://api.test', adapter },
            logger: false,
        });
        app.get('/limited', async (request) =>
            request.stitch.stitch({
                path: '/limited',
                throttle: { delegate: true },
            })(),
        );
        await app.ready();

        const res = await app.inject({ method: 'GET', url: '/limited' });
        expect(res.statusCode).toBe(502);
        expect(res.json()).toEqual({
            error: { status: 502, message: 'Bad Gateway' },
        });
        expect(res.body).not.toContain('rate limited');
        expect(res.body).not.toContain('payments.internal');
    });

    // A copy of the class older than core's brand (or a lookalike) carries no brand, so core's guard
    // says no; the host also matches on the known stitch-error names, or Fastify's default handler
    // would answer with the message. Over-recognising only redacts more.
    test('a name-only lookalike gets the generic default body, never the raw message', async () => {
        const { adapter } = fakeAdapter(() => ({
            status: 200,
            headers: {},
            body: {},
        }));
        const app = Fastify();
        apps.push(app);
        await app.register(stitchPlugin, {
            seam: { baseUrl: 'https://api.test', adapter },
            logger: false,
        });
        app.get('/lookalike', async () => {
            throw Object.assign(
                new Error('getaddrinfo ENOTFOUND payments.internal.corp'),
                { name: 'RateLimitError', status: 429 },
            );
        });
        await app.ready();

        const res = await app.inject({ method: 'GET', url: '/lookalike' });
        expect(res.statusCode).toBe(502);
        expect(res.json()).toEqual({
            error: { status: 502, message: 'Bad Gateway' },
        });
        expect(res.body).not.toContain('payments.internal');
    });

    test('errorHandler:true registers the default mapping (the new P13 spelling, at runtime)', async () => {
        // `true` never type-checked before, so this asserts the RUNTIME honours it — not just
        // that the signature widened. It must behave exactly like omitting the key: register
        // the 502-by-default mapping, NOT pass `true` through to `stitchError.handler`.
        const { adapter } = fakeAdapter(() => ({
            status: 503,
            headers: {},
            body: {},
        }));
        const app = Fastify();
        apps.push(app);
        await app.register(stitchPlugin, {
            seam: { baseUrl: 'https://api.test', adapter },
            logger: false,
            errorHandler: true,
        });
        app.get('/boom', async (request) =>
            request.stitch.stitch({ path: '/boom' })(),
        );
        await app.ready();

        const res = await app.inject({ method: 'GET', url: '/boom' });
        expect(res.statusCode).toBe(502);
    });

    test('the empty errorHandler bag is rejected (compile-time, P20)', () => {
        const _compileOnly = () =>
            Fastify().register(stitchPlugin, {
                seam: { baseUrl: 'https://api.test' },
                // @ts-expect-error — `{}` is not a valid bag: enable-with-defaults is `true`
                errorHandler: {},
            });
        expect(_compileOnly).toBeDefined();
    });

    // --- the `seam` field: ONE slot, two things it accepts -------------------
    //
    // `seam` used to be half of an XOR pair (`seam` / `seamConfig`, each `?: never` on the
    // other's variant), and `seamConfig: {}` type-checked — an opaque empty object that silently
    // BUILT a seam with every default (CONTRACT.md P20). It is now one field taking either a
    // prebuilt `Seam` or a >=1-field `SeamConfig`, discriminated at runtime by `isSeam`. The
    // assertions that matter below are the `@ts-expect-error` directives, enforced by
    // `check:types` (an unused directive is itself an error) — the closures are never invoked.
    const prebuilt = null as unknown as Seam;

    test('the opaque `seam: {}` is rejected (compile-time, P20)', () => {
        const _compileOnly = () =>
            // @ts-expect-error — `{}` is neither a prebuilt Seam nor a >=1-field SeamConfig.
            // Build an all-defaults seam yourself (`seam: seam()`) and pass it prebuilt.
            Fastify().register(stitchPlugin, { seam: {} });
        expect(_compileOnly).toBeDefined();
    });

    test('both a prebuilt seam and a >=1-field config compile', () => {
        const _compileOnly = () => [
            Fastify().register(stitchPlugin, { seam: prebuilt }),
            Fastify().register(stitchPlugin, { seam: { retry: 3 } }),
        ];
        expect(_compileOnly).toBeDefined();
    });

    test('`logger` on a BORROWED seam is rejected (compile-time, P13)', () => {
        const _compileOnly = () =>
            // @ts-expect-error — `logger` is honoured only when the plugin BUILDS the seam. On a
            // borrowed one the bridge has nothing to inject, so `logger: true` (the documented
            // default!) was a silent no-op; it is unrepresentable here instead.
            Fastify().register(stitchPlugin, { seam: prebuilt, logger: true });
        expect(_compileOnly).toBeDefined();
    });

    test('`logger` on a BUILT seam still compiles', () => {
        const _compileOnly = () => [
            Fastify().register(stitchPlugin, {
                seam: { baseUrl: 'https://api.test' },
                logger: true,
            }),
            Fastify().register(stitchPlugin, {
                seam: { baseUrl: 'https://api.test' },
                logger: { lifecycle: false },
            }),
        ];
        expect(_compileOnly).toBeDefined();
    });

    test('non-stitch errors are rethrown for Fastify default handling', async () => {
        const { adapter } = fakeAdapter(() => ({
            status: 200,
            headers: {},
            body: {},
        }));
        const app = Fastify();
        apps.push(app);
        await app.register(stitchPlugin, {
            seam: { baseUrl: 'https://api.test', adapter },
            logger: false,
        });
        app.get('/boom', async () => {
            throw new Error('not a stitch error');
        });
        await app.ready();

        const res = await app.inject({ method: 'GET', url: '/boom' });
        // Fastify's default handler renders an unmapped error as 500.
        expect(res.statusCode).toBe(500);
    });
});

describe('stitchError.is / stitchError.handler unit', () => {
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

    test('stitchError.handler rethrows a non-stitch error', () => {
        const handler = stitchError.handler();
        const plain = new Error('plain') as never;
        expect(() =>
            handler(
                plain,
                {} as never,
                {
                    status: () => ({ send: () => undefined }),
                } as never,
            ),
        ).toThrow('plain');
    });

    // A fake reply capturing the `.status(code).headers(…).send(body)` chain, so the handler can be driven
    // directly (no Fastify instance) to assert exactly what body leaves the process.
    function captureReply(): {
        reply: FastifyReply;
        statusCode: number | undefined;
        sent: unknown;
    } {
        const captured: { statusCode: number | undefined; sent: unknown } = {
            statusCode: undefined,
            sent: undefined,
        };
        const reply = {
            status(code: number) {
                captured.statusCode = code;
                return this;
            },
            headers() {
                return this;
            },
            send(body: unknown) {
                captured.sent = body;
                return this;
            },
        };
        return {
            reply: reply as unknown as FastifyReply,
            get statusCode() {
                return captured.statusCode;
            },
            get sent() {
                return captured.sent;
            },
        };
    }

    test('does not leak a transport failure message (internal hostname) by default', () => {
        // The exact shape core throws for a BYO-adapter/DNS failure: message carries the host.
        const err = new StitchError(
            'getaddrinfo ENOTFOUND payments.internal.corp',
        ) as unknown as FastifyError;
        const cap = captureReply();
        stitchError.handler()(err, {} as FastifyRequest, cap.reply);

        expect(cap.statusCode).toBe(502); // status stays masked
        const serialized = JSON.stringify(cap.sent);
        expect(serialized).not.toContain('payments.internal.corp');
        expect(serialized).not.toContain('ENOTFOUND');
        expect(cap.sent).toEqual({
            error: { status: 502, message: 'Bad Gateway' },
        });
    });

    test('does not leak the upstream status message (`HTTP 401`) by default', () => {
        // core builds `HTTP <status>` (packages/core/src/engine.ts) for an upstream error.
        const err = new StitchError('HTTP 401', {
            status: 401,
        }) as unknown as FastifyError;
        const cap = captureReply();
        stitchError.handler()(err, {} as FastifyRequest, cap.reply);

        expect(cap.statusCode).toBe(502);
        expect(JSON.stringify(cap.sent)).not.toContain('HTTP 401');
        expect(cap.sent).toEqual({
            error: { status: 502, message: 'Bad Gateway' },
        });
    });

    test('the `body` opt-in still includes the raw message', () => {
        const err = new StitchError(
            'getaddrinfo ENOTFOUND payments.internal.corp',
        ) as unknown as FastifyError;
        const cap = captureReply();
        stitchError.handler({ body: (e) => ({ error: e.message }) })(
            err,
            {} as FastifyRequest,
            cap.reply,
        );

        // The escape hatch is preserved — callers who want the message can still opt in.
        expect(cap.sent).toEqual({
            error: 'getaddrinfo ENOTFOUND payments.internal.corp',
        });
    });
});

// --- public-surface pin: the error family is ONE namespace -------------------
//
// This package has no dedicated public-surface spec (only core does), so the pin lives here,
// beside the behaviour it guards. It mirrors the intent of core's `REMOVED_SECRET_FUNCTIONS`
// in `packages/core/test/public-api-surface.spec.ts`, in both directions:
//
//  - PRESENT, as a WHOLE: `stitchError` is an OBJECT whose members are exactly `is` and `handler` (no `map`: a Fastify error
//    handler writes onto the mutable `reply` and returns no mapped value to hand back).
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
