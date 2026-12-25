// Pins issue #146: cookieSession host-owned lifecycle hooks (onRefresh / onFailure).
//
// A host that owns durable, CATEGORISED auth state (active / backoff / failed / unauthenticated)
// can't drive its state machine off StitchAPI's per-call single-flight refresh — the stitch owns
// recovery and never tells the host *why* a login failed. These hooks close that gap: `onRefresh`
// fires after every (re)login attempt with its outcome; `onFailure` fires when no cookie was
// captured, with a category (unauthenticated / rate-limited / network / unknown) the host maps to
// its own status. The hooks fire ONCE per actual login attempt (inside the single-flight-guarded
// `doRefresh`), never per coalesced waiter, and a throwing hook never crashes the call.
//
// These standalone stitches share ONE session across all callers, so they pass `tenancy: 'app'`
// explicitly — the fail-closed default `'principal'` would throw (no seam binds a principal).
import { stitch } from '../../src';
import {
    type AuthFailureResult,
    type RefreshResult,
    cookieSession,
    env,
} from '../../src/auth';
import { manualClock } from '../../src/test-clock';
import { startMockServer } from '../support/mock-server';
import type { MockServer } from '../support/mock-server';

import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env['STITCH_TRACE_FILE'] = join(
    tmpdir(),
    `stitch-cookie-session-hooks-${process.pid}.jsonl`,
);

let server: MockServer;
beforeAll(async () => {
    server = await startMockServer();
});
afterAll(async () => {
    await server.close();
});
beforeEach(() => {
    server.reset();
    process.env['CSH_USER'] = 'u';
    process.env['CSH_PASS'] = 'p';
});

const credentialsOf = () => ({
    body: { u: env('CSH_USER')(), p: env('CSH_PASS')() },
});

const loginStitch = (baseUrl: string) =>
    stitch({
        method: 'POST',
        baseUrl,
        path: '/login',
        wire: { body: 'form' },
    });

// REGRESSION GUARD. Every cookie-session login stitch in the suite declares a urlencoded body, and
// none of them asserted the content-type — so when the `wire` fold left these `bodyType: 'form'`
// spellings behind, the field was silently ignored, the logins started POSTing JSON, and the whole
// suite stayed green. `stitch`'s `const C` generic suppresses excess-property checking, so nothing
// in `tsc` could catch it either. One assertion on the login's actual content-type makes the next
// such rename fail loudly instead of quietly.
test('a cookie-session login really posts urlencoded, not JSON', async () => {
    server.route('POST', '/login', {
        setCookie: { name: 'sid', value: 'ABC' },
        body: { ok: true },
    });
    server.route('GET', '/data', {
        requireCookie: { name: 'sid' },
        body: { ok: true },
    });

    await stitch({
        baseUrl: server.url,
        path: '/data',
        auth: cookieSession({
            login: loginStitch(server.url),
            cookie: 'sid',
            credentialsOf,
            key: 'csh-contenttype',
            tenancy: 'app', // standalone shared session; no principal to bind here
        }),
    })();

    const login = server.calls('/login')[0];
    expect(login?.headers['content-type']).toMatch(
        /application\/x-www-form-urlencoded/,
    );
    expect(String(login?.body)).not.toContain('{');
});

test('onRefresh fires with { ok: true, status: 200 } after a successful cold login', async () => {
    server.route('POST', '/login', {
        setCookie: { name: 'sid', value: 'ABC' },
        body: { ok: true },
    });
    server.route('GET', '/data', {
        requireCookie: { name: 'sid' },
        body: { ok: true },
    });

    const refreshes: RefreshResult[] = [];
    const failures: AuthFailureResult[] = [];

    const data = stitch({
        baseUrl: server.url,
        path: '/data',
        auth: cookieSession({
            login: loginStitch(server.url),
            cookie: 'sid',
            credentialsOf,
            tenancy: 'app',
            onRefresh: (r) => {
                refreshes.push(r);
            },
            onFailure: (f) => {
                failures.push(f);
            },
        }),
    });

    await expect(data()).resolves.toEqual({ ok: true });

    expect(refreshes).toEqual([{ ok: true, status: 200 }]);
    expect(failures).toEqual([]); // a successful login never reports a failure
    // The login posts a urlencoded body — pinned so a lost `wire.body` silently falls back to
    // JSON without a single test noticing.
    expect(server.calls('/login')[0]?.headers['content-type']).toMatch(
        /application\/x-www-form-urlencoded/,
    );
});

test('onRefresh fires ONCE (not per-waiter) under concurrent cold callers sharing one login', async () => {
    server.route('POST', '/login', {
        // Hold the first login in flight long enough that every concurrent cold
        // caller has already taken the cache-miss branch — making the race
        // deterministic, the same trick the single-flight token test uses.
        delay: 50,
        setCookie: { name: 'sid', value: 'ABC' },
        body: { ok: true },
    });
    server.route('GET', '/data', {
        requireCookie: { name: 'sid' },
        body: { ok: true },
    });

    let refreshCount = 0;

    const data = stitch({
        baseUrl: server.url,
        path: '/data',
        auth: cookieSession({
            login: loginStitch(server.url),
            cookie: 'sid',
            credentialsOf,
            tenancy: 'app',
            onRefresh: () => {
                refreshCount++;
            },
        }),
    });

    // Fire 5 cold calls at once — none awaited before the others start.
    const results = await Promise.all(Array.from({ length: 5 }, () => data()));

    expect(results).toEqual(Array.from({ length: 5 }, () => ({ ok: true })));
    expect(server.callCount('/login')).toBe(1); // single-flight: one real login
    expect(refreshCount).toBe(1); // ...so the hook fires once, not per waiter
}, 10000);

test("onFailure fires category 'unauthenticated' when the login returns 401 and sets no cookie", async () => {
    // No setCookie + a 401 status: the login responded but captured nothing, and 401 is a
    // `refresh` (`refresh.on`) status → the host hears "the creds were rejected".
    server.route('POST', '/login', {
        statuses: [401],
        body: { error: 'bad creds' },
    });
    server.route('GET', '/data', {
        requireCookie: { name: 'sid' },
        body: { ok: true },
    });

    const failures: AuthFailureResult[] = [];
    const refreshes: RefreshResult[] = [];

    const data = stitch({
        baseUrl: server.url,
        path: '/data',
        auth: cookieSession({
            login: loginStitch(server.url),
            cookie: 'sid',
            credentialsOf,
            tenancy: 'app',
            onFailure: (f) => {
                failures.push(f);
            },
            onRefresh: (r) => {
                refreshes.push(r);
            },
        }),
    });

    // /data still 401s (no cookie was ever captured), so the call itself fails — the point of this
    // test is the categorised hook, not the call's success.
    await expect(data()).rejects.toThrow();

    expect(failures).toEqual([
        { step: 'apply', status: 401, category: 'unauthenticated' },
    ]);
    // onRefresh still fired, reporting the failed outcome.
    expect(refreshes).toEqual([{ ok: false, status: 401 }]);
});

test("onFailure fires category 'rate-limited' + retryAfter when the login returns 429 with Retry-After", async () => {
    server.route('POST', '/login', {
        statuses: [429],
        retryAfterSeconds: 7, // seconds → 7000ms
        body: { error: 'slow down' },
    });
    server.route('GET', '/data', {
        requireCookie: { name: 'sid' },
        body: { ok: true },
    });

    const failures: AuthFailureResult[] = [];

    const data = stitch({
        baseUrl: server.url,
        path: '/data',
        auth: cookieSession({
            login: loginStitch(server.url),
            cookie: 'sid',
            credentialsOf,
            tenancy: 'app',
            onFailure: (f) => {
                failures.push(f);
            },
        }),
    });

    await expect(data()).rejects.toThrow();

    expect(failures).toEqual([
        {
            step: 'apply',
            status: 429,
            category: 'rate-limited',
            retryAfter: 7000,
        },
    ]);
});

const NOW = Date.UTC(2023, 10, 14, 22, 13, 20);
test.each([
    ['0', {}],
    ['Tue, 14 Nov 2023 22:13:27 GMT', { retryAfter: 7000 }], // 7 s after NOW
])(
    'a rate-limited login with Retry-After: %s is measured on the injected clock',
    async (header, expected) => {
        server.route('POST', '/login', {
            statuses: [429],
            headers: { 'Retry-After': header },
            body: { error: 'slow down' },
        });
        server.route('GET', '/data', {
            requireCookie: { name: 'sid' },
            body: { ok: true },
        });

        const failures: AuthFailureResult[] = [];

        const data = stitch({
            baseUrl: server.url,
            path: '/data',
            clock: manualClock(NOW),
            auth: cookieSession({
                login: loginStitch(server.url),
                cookie: 'sid',
                credentialsOf,
                tenancy: 'app',
                key: `csh-clock-${header}`,
                onFailure: (f) => {
                    failures.push(f);
                },
            }),
        });

        await expect(data()).rejects.toThrow();

        expect(failures).toStrictEqual([
            {
                step: 'apply',
                status: 429,
                category: 'rate-limited',
                ...expected,
            },
        ]);
    },
);

test("onFailure fires category 'network' + error when the login stitch throws", async () => {
    // Point the login at a dead address (a port that refuses connections) so `__raw` throws before
    // any response — the transport-failure path, distinct from an HTTP error status.
    const deadUrl = 'http://127.0.0.1:1'; // port 1 is not listening

    server.route('GET', '/data', {
        requireCookie: { name: 'sid' },
        body: { ok: true },
    });

    const failures: AuthFailureResult[] = [];
    const refreshes: RefreshResult[] = [];

    const data = stitch({
        baseUrl: server.url,
        path: '/data',
        auth: cookieSession({
            login: loginStitch(deadUrl),
            cookie: 'sid',
            credentialsOf,
            tenancy: 'app',
            onFailure: (f) => {
                failures.push(f);
            },
            onRefresh: (r) => {
                refreshes.push(r);
            },
        }),
    });

    await expect(data()).rejects.toThrow();

    expect(failures).toHaveLength(1);
    const f = failures[0]!;
    expect(f.step).toBe('apply');
    expect(f.category).toBe('network');
    expect(f.status).toBeUndefined(); // no response, so no status
    expect(f.error).toBeInstanceOf(Error); // the thrown transport error rides along
    // onRefresh still reports the failed outcome (no status, since nothing responded).
    expect(refreshes).toEqual([{ ok: false }]);
});

test('a throwing hook does not crash the stitch call', async () => {
    server.route('POST', '/login', {
        setCookie: { name: 'sid', value: 'ABC' },
        body: { ok: true },
    });
    server.route('GET', '/data', {
        requireCookie: { name: 'sid' },
        body: { ok: true },
    });

    const data = stitch({
        baseUrl: server.url,
        path: '/data',
        auth: cookieSession({
            login: loginStitch(server.url),
            cookie: 'sid',
            credentialsOf,
            tenancy: 'app',
            onRefresh: () => {
                throw new Error('host bookkeeping blew up');
            },
        }),
    });

    // The hook throws on a SUCCESSFUL login, but the cookie was still captured and replayed,
    // so the call must succeed regardless — a buggy host hook can't take the stitch down.
    await expect(data()).resolves.toEqual({ ok: true });
    expect(server.callCount('/login')).toBe(1);
});

test('hooks are absent → cookieSession behaves exactly as before (additive, no regression)', async () => {
    server.route('POST', '/login', {
        setCookie: { name: 'sid', value: 'ABC' },
        body: { ok: true },
    });
    server.route('GET', '/data', {
        requireCookie: { name: 'sid' },
        body: { ok: true },
    });

    const data = stitch({
        baseUrl: server.url,
        path: '/data',
        auth: cookieSession({
            login: loginStitch(server.url),
            cookie: 'sid',
            credentialsOf,
            tenancy: 'app',
        }),
    });

    await expect(data()).resolves.toEqual({ ok: true });
    expect(server.callCount('/login')).toBe(1);
    const req = server.calls('/data')[0]!;
    expect(req.cookies['sid']).toBe('ABC');
});
