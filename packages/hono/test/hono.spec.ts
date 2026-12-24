// @stitchapi/hono integration tests. Everything runs over Hono's `app.request()` test client and a
// FAKE adapter (no socket): a stitch's `adapter` is just `(req) => Promise<AdapterResult>`, so we
// inject canned responses — buffered JSON for the middleware/error paths, a live `ReadableStream`
// for the SSE path (mirroring core's test/support/streams.ts, inlined here to avoid a cross-package
// import). Asserts the three public surfaces: seam-on-context (+ principal binding), the SSE bridge,
// and the Stitch-error → HTTP mapping.
import { type StitchEnv, stitch } from '../src';
import { stitchError } from '../src';
import { streamStitchSse } from '../src';
import * as api from '../src';

import { Hono } from 'hono';
import { RateLimitError, StitchError, seam } from 'stitchapi';
import type { Adapter } from 'stitchapi';
import { sseSurface } from 'stitchapi/sse';
import { describe, expect, test } from 'vitest';

const enc = new TextEncoder();

/** A ReadableStream that emits each chunk as its own read, then closes (precise SSE boundaries). */
function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
    let i = 0;
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            if (i >= chunks.length) {
                controller.close();
                return;
            }
            controller.enqueue(enc.encode(chunks[i++]));
        },
    });
}

/** A buffered adapter that returns the same canned JSON for any request. */
function jsonAdapter(status: number, body: unknown): Adapter {
    return () => Promise.resolve({ status, headers: {}, body });
}

/** A streaming adapter that hands back `body` as the live (`req.stream`) response body. */
function sseAdapter(chunks: string[]): Adapter {
    return (req) => {
        if (!req.stream)
            return Promise.reject(new Error('expected req.stream to be set'));
        return Promise.resolve({
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
            body: streamOf(chunks),
        });
    };
}

describe('stitch() middleware puts a seam on the context', () => {
    test('handlers read the seam via c.get("stitch") and it resolves a call', async () => {
        const api = seam({ baseUrl: 'https://api.test' });
        const app = new Hono<StitchEnv>();
        app.use(stitch({ seam: api }));
        app.get('/me', async (c) => {
            const s = c.get('stitch');
            const data = await s.stitch({
                path: '/me',
                adapter: jsonAdapter(200, { id: 'u1' }),
            })();
            return c.json(data);
        });

        const res = await app.request('/me');
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ id: 'u1' });
        await api.close();
    });

    test('principal binds the request seam — it is the lifecycle-free PrincipalSeam', async () => {
        const api = seam({ baseUrl: 'https://api.test' });
        const app = new Hono<StitchEnv>();
        app.use(
            stitch({ seam: api, principal: (c) => c.req.header('x-user') }),
        );

        let boundIsPrincipal = false;
        let boundIsRoot = false;
        app.get('/whoami', (c) => {
            const s = c.get('stitch');
            // A principal handle is lifecycle-free: it lacks `close` (a root-only lever, ADR 0002).
            boundIsPrincipal = !('close' in s);
            boundIsRoot = 'close' in s;
            return c.text('ok');
        });

        // With a principal header → bound PrincipalSeam (no `close`).
        await app.request('/whoami', { headers: { 'x-user': 'alice' } });
        expect(boundIsPrincipal).toBe(true);
        expect(boundIsRoot).toBe(false);

        // Without it → the root seam (has `close`), proving the binding is request-scoped.
        await app.request('/whoami');
        expect(boundIsRoot).toBe(true);
        await api.close();
    });

    test('the bound principal cannot be named in a call argument (closure-only)', async () => {
        // The principal lives in the `.as(id)` closure, never in StitchInput — there is no call
        // argument a handler (or attacker) could set to impersonate another identity.
        const api = seam();
        const app = new Hono<StitchEnv>();
        app.use(stitch({ seam: api, principal: () => 'svc' }));
        app.get('/x', (c) => {
            const s = c.get('stitch');
            // `as` exists (re-bind), but the principal is not surfaced as data on the handle.
            return c.json({ hasAs: typeof s.as === 'function' });
        });
        const res = await app.request('/x');
        expect(await res.json()).toEqual({ hasAs: true });
        await api.close();
    });
});

describe('streamStitchSse bridges a stitch stream to an SSE body', () => {
    test('each delta becomes a data: message in the SSE response body', async () => {
        const api = seam({ baseUrl: 'https://api.test' });
        const app = new Hono<StitchEnv>();
        app.use(stitch({ seam: api }));
        app.get('/events', (c) => {
            const events = c.get('stitch').stitch({
                kind: sseSurface,
                path: '/events',
                adapter: sseAdapter(['data: one\n\n', 'data: two\n\n']),
            });
            return streamStitchSse(c, events.stream(), {
                // The sse surface parses each frame to `{ data: 'one' }`; pull the text back out.
                delta: (chunk) => (chunk as { data: string }).data,
            });
        });

        const res = await app.request('/events');
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('text/event-stream');
        const body = await res.text();
        expect(body).toContain('data: one');
        expect(body).toContain('data: two');
    });

    test('a mid-stream / upstream error ends with an stitch-error frame', async () => {
        const api = seam({ baseUrl: 'https://api.test' });
        const app = new Hono<StitchEnv>();
        app.use(stitch({ seam: api }));
        app.get('/events', (c) => {
            const events = c.get('stitch').stitch({
                kind: sseSurface,
                path: '/events',
                // A >=400 open fails before any delta → the stream yields an `error` event.
                adapter: (req) => {
                    if (!req.stream)
                        return Promise.reject(new Error('expected stream'));
                    return Promise.resolve({
                        status: 500,
                        headers: {},
                        body: streamOf(['data: nope\n\n']),
                    });
                },
            });
            return streamStitchSse(c, events.stream());
        });

        const res = await app.request('/events');
        const body = await res.text();
        expect(body).toContain('event: stitch-error');
        // By default the raw upstream message (`HTTP 500`) is withheld — a generic token is sent.
        expect(body).toContain('data: {"status":502,"message":"Bad Gateway"}');
        expect(body).not.toContain('HTTP 500');
    });
});

describe('stitchError.map / stitchError.handler map a StitchError to HTTP', () => {
    test('a thrown StitchError becomes a 502 by default via the onError handler', async () => {
        const api = seam({ baseUrl: 'https://api.test' });
        const app = new Hono<StitchEnv>();
        app.use(stitch({ seam: api }));
        app.onError(stitchError.handler());
        app.get('/boom', async (c) => {
            // The upstream 404 is thrown as a StitchError; the handler does NOT catch it.
            const data = await c.get('stitch').stitch({
                path: '/missing',
                adapter: jsonAdapter(404, { error: 'not found' }),
            })();
            return c.json(data);
        });

        const res = await app.request('/boom');
        // 502 by default — the upstream 404 is NOT leaked to the client.
        expect(res.status).toBe(502);
        // The default body is the generic, status-tied phrase — NOT the raw upstream message
        // (core throws `HTTP 404` for the upstream error; that must not reach the client).
        const body = await res.text();
        expect(body).not.toContain('HTTP 404');
        expect(JSON.parse(body)).toEqual({
            error: { status: 502, message: 'Bad Gateway' },
        });
        await api.close();
    });

    test('status override propagates the upstream status', async () => {
        const api = seam({ baseUrl: 'https://api.test' });
        const app = new Hono<StitchEnv>();
        app.use(stitch({ seam: api }));
        app.onError(stitchError.handler({ status: (e) => e.status ?? 502 }));
        app.get('/boom', async (c) => {
            const data = await c.get('stitch').stitch({
                path: '/missing',
                adapter: jsonAdapter(404, { error: 'not found' }),
            })();
            return c.json(data);
        });

        const res = await app.request('/boom');
        expect(res.status).toBe(404);
        await api.close();
    });

    // #867: `RateLimitError` sets `name = 'RateLimitError'`, so the old `name === 'StitchError'`
    // guard rethrew it out of `onError` with the raw upstream message instead of mapping it.
    test('a RateLimitError gets the generic default body, never the raw message', async () => {
        const api = seam({ baseUrl: 'https://api.test' });
        const app = new Hono<StitchEnv>();
        app.use(stitch({ seam: api }));
        app.onError(stitchError.handler());
        app.get('/limited', async (c) => {
            const data = await c.get('stitch').stitch({
                path: '/limited',
                throttle: { delegate: true },
                adapter: () =>
                    Promise.resolve({
                        status: 429,
                        headers: { 'retry-after': '30' },
                        body: { error: 'quota exceeded on payments.internal' },
                    }),
            })();
            return c.json(data);
        });

        const res = await app.request('/limited');
        expect(res.status).toBe(502);
        const body = await res.text();
        expect(JSON.parse(body)).toEqual({
            error: { status: 502, message: 'Bad Gateway' },
        });
        expect(body).not.toContain('rate limited');
        expect(body).not.toContain('payments.internal');
        await api.close();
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
    });

    test('stitchError.map returns undefined for a non-Stitch error (caller rethrows)', () => {
        expect(stitchError.map(new Error('plain'))).toBeUndefined();
        const mapped = stitchError.map(
            new StitchError('upstream', { status: 503 }),
            { status: (e) => e.status ?? 502 },
        );
        expect(mapped?.status).toBe(503);
    });

    // Regression: the rendered response body must not echo the raw upstream/transport message,
    // which can disclose internal network topology (a transport error names the host it failed
    // to reach) or the upstream's status semantics to an untrusted client. `stitchError.map` returns
    // an `HTTPException`; `.getResponse()` is exactly what Hono sends, so we assert on that body.
    describe('does not leak the raw error message by default', () => {
        test('a transport failure with an internal hostname is not disclosed', async () => {
            // The exact shape core throws for a BYO-adapter/DNS failure: message carries the host.
            const mapped = stitchError.map(
                new StitchError('getaddrinfo ENOTFOUND payments.internal.corp'),
            );
            const res = mapped!.getResponse();
            expect(res.status).toBe(502); // status stays masked
            const body = await res.text();
            expect(body).not.toContain('payments.internal.corp');
            expect(body).not.toContain('ENOTFOUND');
            expect(JSON.parse(body)).toEqual({
                error: { status: 502, message: 'Bad Gateway' },
            });
        });

        test("an upstream 401 does not surface as 'HTTP 401' in the body", async () => {
            // core builds `HTTP <status>` (packages/core/src/engine.ts) for an upstream error.
            const mapped = stitchError.map(
                new StitchError('HTTP 401', { status: 401 }),
            );
            const res = mapped!.getResponse();
            expect(res.status).toBe(502);
            expect(await res.text()).not.toContain('HTTP 401');
        });

        test('the `body` opt-in still includes the raw message', async () => {
            const mapped = stitchError.map(
                new StitchError('getaddrinfo ENOTFOUND payments.internal.corp'),
                { body: (e) => ({ error: e.message }) },
            );
            // The escape hatch is preserved — callers who want the message can still opt in.
            expect(await mapped!.getResponse().json()).toEqual({
                error: 'getaddrinfo ENOTFOUND payments.internal.corp',
            });
        });
    });
});

// --- public-surface pin: the error family is ONE namespace -------------------
//
// This package has no dedicated public-surface spec (only core does), so the pin lives here,
// beside the behaviour it guards. It mirrors the intent of core's `REMOVED_SECRET_FUNCTIONS`
// in `packages/core/test/public-api-surface.spec.ts`, in both directions:
//
//  - PRESENT, as a WHOLE: `stitchError` is an OBJECT whose members are exactly `is`, `map` and `handler`.
//    The key set is pinned rather than each member independently, so adding or dropping one is
//    a deliberate edit here — the same call core's `SECRET_NAMESPACE_MEMBERS` makes. Object-ness
//    is asserted explicitly because `stitchError` was a FUNCTION in `@stitchapi/hono` before the
//    fold, and a bare `typeof === 'function'` check would have passed for it.
//  - ABSENT: every verb-prefixed spelling the namespace replaced, across all six adapters — not
//    only the ones this package carried. Pre-GA `rc`, so they were removed outright rather than
//    aliased (CONTRACT.md P19); re-adding one would put two spellings of one call back on the
//    barrel, which is exactly the drift this fold closes.
describe('public surface: the stitchError namespace', () => {
    const MEMBERS = ['is', 'map', 'handler'] as const;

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
