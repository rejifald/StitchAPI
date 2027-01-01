// @stitchapi/swr behaviour, driven through SWR in a jsdom env with React Testing
// Library. Driven by FAKE stitches — no engine, no network. Each render wraps SWR
// in a fresh in-memory cache so tests don't share state.
import {
    INSTANCE_FIXTURES,
    KEY_FIXTURES,
    fixtureStitch,
    instanceKeys,
} from '../../query-core/test/support/key-fixtures';
import { swrKey, useStitchSWR } from '../src';
import type { StitchLike } from '../src';

import { render, renderHook, screen, waitFor } from '@testing-library/react';
import { type ReactNode, createElement } from 'react';
import { seam, secrets, stitch } from 'stitchapi';
import type { Stitch } from 'stitchapi';
import { SWRConfig } from 'swr';
import { describe, expect, test } from 'vitest';

// --- fakes -----------------------------------------------------------------

/** A unary stitch: resolves (or rejects) after a tick. SWR only needs the
 * awaitable side, so the fake is just a thenable. `config` mirrors the real
 * `__config` slice `swrKey` reads (`name`, and — after the fix — `path`/`url`). */
function unaryStitch<T>(
    settle: (input: unknown) => Promise<T>,
    config?: { name?: string; path?: string; url?: string },
): StitchLike<T> {
    const fn = (input?: unknown): PromiseLike<T> => ({
        then: (onf, onr) => settle(input).then(onf, onr),
    });
    if (config) (fn as { __config?: unknown }).__config = config;
    return fn;
}

/** Wrap children in an isolated SWR cache (fresh Map per test). */
function wrapper({ children }: { children: ReactNode }) {
    return createElement(
        SWRConfig,
        { value: { provider: () => new Map(), dedupingInterval: 0 } },
        children,
    );
}

// --- swrKey ----------------------------------------------------------------

/** A redacted value: a 64-bit digest of the secret, never the secret and never a constant. */
const REDACTED = /^\[redacted:[0-9a-f]{16}\]$/;

// #880: swr forks query-core's key derivation (no query-core dependency, CONTRACT.md P9). This
// runs query-core's OWN fixture table — the one its `stitchKey.of` is asserted against — so the
// fork cannot drift: a row that differs fails here or there.
describe("swrKey — equals query-core's stitchKey.of on the shared fixture table", () => {
    test('the table is loaded', () => {
        expect(KEY_FIXTURES.length).toBeGreaterThan(10);
    });

    test.each(KEY_FIXTURES.map((f) => [f.title, f] as const))(
        '%s',
        (_title, f) => {
            expect(swrKey(fixtureStitch(f), f.input)).toEqual(f.key);
        },
    );

    test.each(INSTANCE_FIXTURES)('one key per instance: %s', (_title, make) => {
        const upload = fixtureStitch({ config: { name: 'upload' } });
        expect(instanceKeys((input) => swrKey(upload, input), make())).toEqual({
            same: true,
            apart: true,
            plain: true,
        });
    });
});

describe('swrKey — secrets at depth, distinct secrets (#880)', () => {
    const stitch = unaryStitch(async () => 1, { name: 'getUser' });

    test('a secret nested in query, params or body never appears in the key', () => {
        const key = swrKey(stitch, {
            query: { access_token: 'swr-q-secret' },
            params: { apiKey: 'swr-p-secret' },
            body: { user: { password: 'swr-b-secret' } },
        });
        expect(JSON.stringify(key)).not.toMatch(/swr-[qpb]-secret/);
    });

    test('two different tokens give two different keys', () => {
        const a = swrKey(stitch, { headers: { authorization: 'Bearer A' } });
        const b = swrKey(stitch, { headers: { authorization: 'Bearer B' } });
        expect(a).not.toEqual(b);
    });
});

describe('swrKey', () => {
    test('uses __config.name + input', () => {
        const stitch = unaryStitch(async () => 1, { name: 'getThing' });
        expect(swrKey(stitch, { params: { id: '7' } })).toEqual([
            'getThing',
            { params: { id: '7' } },
        ]);
    });

    test('falls back to "stitch" and normalises undefined input to null', () => {
        const stitch = unaryStitch(async () => 1);
        expect(swrKey(stitch, undefined)).toEqual(['stitch', null]);
    });
});

// --- swrKey: cache-key derivation regressions ------------------------------
// These pin the three bugs the derivation used to have (all shared with
// `@stitchapi/react`'s `stitchQueryOptions`). Each FAILED before the fix.

describe('swrKey — no cache collision between nameless stitches', () => {
    // Bug 1 (correctness): `name ?? 'stitch'` keyed EVERY nameless stitch as the
    // literal 'stitch', so two distinct endpoints with same-shaped input collided
    // on one SWR entry and served each other's data. The fix mirrors core's
    // `nameOf` (name ?? path ?? url ?? 'stitch').
    test('two nameless stitches with different paths get DIFFERENT keys', () => {
        const getUser = unaryStitch(async () => 1, { path: '/users/{id}' });
        const getOrder = unaryStitch(async () => 1, { path: '/orders/{id}' });
        const input = { params: { id: '1' } };

        const userKey = swrKey(getUser, input);
        const orderKey = swrKey(getOrder, input);

        // Distinct endpoints must not share a cache entry.
        expect(userKey).not.toEqual(orderKey);
        expect(userKey[0]).toBe('/users/{id}');
        expect(orderKey[0]).toBe('/orders/{id}');
    });
});

describe('swrKey — no secret leak in the cache key', () => {
    // Bug 2 (security): the raw `input` went straight into the key, so a per-call
    // `authorization` header serialised the bearer token into the SWR key — which
    // is persisted by cache providers and shown in devtools. The fix redacts
    // denylisted header VALUES (keeping the header present so it still varies the
    // cache), never the token itself.
    test('a per-call authorization header does not put the token in the key', () => {
        const getUser = unaryStitch(async () => 1, { name: 'getUser' });
        const key = swrKey(getUser, {
            params: { id: '1' },
            headers: { authorization: 'Bearer SECRET123' },
        });

        expect(JSON.stringify(key)).not.toContain('SECRET123');
    });

    test('redacts the secret header but keeps a benign one (no fresh collision)', () => {
        const getUser = unaryStitch(async () => 1, { name: 'getUser' });
        const [, keyInput] = swrKey(getUser, {
            params: { id: '1' },
            headers: {
                authorization: 'Bearer SECRET123',
                'accept-language': 'en-US',
            },
        });

        const headers = (keyInput as { headers: Record<string, string> })
            .headers;
        // Secret value gone, header slot retained…
        expect(headers['authorization']).not.toContain('SECRET123');
        // …and the non-secret header is preserved so callers who legitimately
        // vary by `accept-language` still get separate cache entries.
        expect(headers['accept-language']).toBe('en-US');
    });

    // The header-name table shared with core and query-core (`packages/core/test/
    // scrub-url-text.spec.ts`, `packages/query-core/test/query.spec.ts` pin the same rows): this
    // package forks the header rule set, so a row added there fails here until the fork follows.
    test.each([
        ['authorization', true],
        ['Proxy-Authorization', true],
        ['cookie', true],
        ['Set-Cookie', true],
        ['x-api-key', true],
        ['api-key', true],
        ['Ocp-Apim-Subscription-Key', true],
        ['X-RapidAPI-Key', true],
        ['x-goog-api-key', true],
        ['x-session-id', true],
        ['x-auth-token', true],
        ['x-csrf-token', true],
        ['x-client-secret', true],
        ['x-amz-signature', true],
        ['Idempotency-Key', false],
        ['x-idempotency-key', false],
        ['Sec-WebSocket-Key', false],
        ['Surrogate-Key', false],
        ['X-Cache-Key', false],
        ['accept', false],
        ['accept-language', false],
        ['content-type', false],
        ['user-agent', false],
        ['x-request-id', false],
        ['if-none-match', false],
    ])('header name table (mirrors core): %s → secret: %s', (name, secret) => {
        const getUser = unaryStitch(async () => 1, { name: 'getUser' });
        const [, keyInput] = swrKey(getUser, { headers: { [name]: 'value' } });
        const headers = (keyInput as { headers: Record<string, string> })
            .headers;
        expect(REDACTED.test(String(headers[name]))).toBe(secret);
        expect(headers[name] === 'value').toBe(!secret);
    });

    // The parity pin against `@stitchapi/query-core`. Its `isSecretHeader` ends in
    // `|| secrets.has(k)`, which pulls in core's secret STEMS and anything a host
    // widened via `secrets.register`; this package forks that helper (no query-core
    // dependency — CONTRACT.md P9), and the clause was missing, so a registered
    // credential was redacted from the query key by react/vue/svelte/solid/angular
    // and written to the SWR key in cleartext. Mirrors query-core's
    // "reuses core's secrets.has" test in `test/query.spec.ts`.
    test("reuses core's secrets.has: secrets.register widens header redaction", () => {
        // `x-acme-cred` is NEUTRAL by construction — it matches neither the static
        // `SECRET_HEADERS` list, nor the `-token` / `-api-key` suffix rules, nor any
        // built-in stem ('cred' is not the `credential` stem). So the registration
        // below is the ONLY thing that can redact it, and dropping the `secrets.has`
        // clause fails this test rather than passing it for the wrong reason.
        secrets.register('x-acme-cred');
        const getUser = unaryStitch(async () => 1, { name: 'getUser' });
        const [, keyInput] = swrKey(getUser, {
            headers: { 'x-acme-cred': 'SECRET123', 'x-acme-region': 'eu' },
        });

        const headers = (keyInput as { headers: Record<string, string> })
            .headers;
        expect(headers['x-acme-cred']).toMatch(REDACTED);
        // An unregistered neutral header is untouched, so it still varies the cache.
        expect(headers['x-acme-region']).toBe('eu');
    });
});

describe('swrKey — no refetch storm from runtime-only input fields', () => {
    // Bug 2 (reliability): `signal`/`onProgress` are runtime-only (never
    // serialised, per CONTRACT.md). An inline `onProgress` mints a fresh function
    // identity every render, so serialising it churned the key every render →
    // endless refetch. The fix excludes both fields from the key.
    test('two distinct inline onProgress functions produce EQUAL keys', () => {
        const getUser = unaryStitch(async () => 1, { name: 'getUser' });
        const base = { params: { id: '1' } };

        const keyA = swrKey(getUser, { ...base, onProgress: () => {} });
        const keyB = swrKey(getUser, { ...base, onProgress: () => {} });

        expect(keyA).toEqual(keyB);
    });

    test('a per-call signal does not enter the key', () => {
        const getUser = unaryStitch(async () => 1, { name: 'getUser' });
        const controller = new AbortController();

        const withSignal = swrKey(getUser, {
            params: { id: '1' },
            signal: controller.signal,
        });
        const without = swrKey(getUser, { params: { id: '1' } });

        expect(withSignal).toEqual(without);
    });
});

// --- useStitchSWR ----------------------------------------------------------

describe('useStitchSWR', () => {
    test('fetches through the stitch and exposes the validated data', async () => {
        const getUser = unaryStitch(async () => ({ name: 'Ada' }));
        const { result } = renderHook(
            () => useStitchSWR(getUser, { params: { id: '1' } }),
            { wrapper },
        );

        expect(result.current.isLoading).toBe(true);
        await waitFor(() =>
            expect(result.current.data).toEqual({ name: 'Ada' }),
        );
        expect(result.current.error).toBeUndefined();
    });

    test('surfaces a thrown reason on SWR `error`', async () => {
        const boom = new Error('nope');
        const getUser = unaryStitch<{ name: string }>(async () => {
            throw boom;
        });
        const { result } = renderHook(() => useStitchSWR(getUser, {}), {
            wrapper,
        });

        await waitFor(() => expect(result.current.error).toBe(boom));
        expect(result.current.data).toBeUndefined();
    });

    test('dedupes two components with the same stitch + input', async () => {
        let calls = 0;
        const getUser = unaryStitch(async () => {
            calls++;
            return { name: 'Ada' };
        });

        function Twice() {
            const a = useStitchSWR(getUser, { params: { id: '1' } });
            const b = useStitchSWR(getUser, { params: { id: '1' } });
            return createElement(
                'div',
                null,
                `${a.data?.name ?? ''}|${b.data?.name ?? ''}`,
            );
        }

        render(createElement(Twice), { wrapper });
        await waitFor(() => screen.getByText('Ada|Ada'));
        // One shared cache entry → the fetcher runs once for both hooks.
        expect(calls).toBe(1);
    });

    test('forwards the SWR options (third argument) to useSWR', async () => {
        const getUser = unaryStitch(async () => ({ name: 'fresh' }));
        const { result } = renderHook(
            () =>
                useStitchSWR(
                    getUser,
                    { params: { id: '1' } },
                    { fallbackData: { name: 'cached' } },
                ),
            { wrapper },
        );

        // `fallbackData` is an SWR option, so its presence proves the third
        // argument reached useSWR: the cached value shows immediately…
        expect(result.current.data).toEqual({ name: 'cached' });
        // …then the stitch fetcher revalidates to the fresh value.
        await waitFor(() =>
            expect(result.current.data).toEqual({ name: 'fresh' }),
        );
    });

    test('passing `fetcher` as an option is a type error (the stitch is the fetcher)', () => {
        const getUser = unaryStitch(async () => ({ name: 'x' }));
        // The assertion is the compile-time one: the suppression below fails
        // typecheck as "unused" if `fetcher` ever becomes accepted again.
        const { result } = renderHook(
            () =>
                useStitchSWR(
                    getUser,
                    { params: { id: '1' } },
                    // @ts-expect-error `fetcher` is omitted from the options type
                    { fetcher: async () => ({ name: 'ignored' }) },
                ),
            { wrapper },
        );
        expect(result.current).toBeDefined();
    });
});

describe('useStitchSWR — one page cache, two callers', () => {
    const adapter = async (req: { headers: Record<string, string> }) => ({
        status: 200,
        headers: {},
        body: req.headers['authorization'] ?? 'none',
    });
    const getMe = stitch({ name: 'getMe', url: 'https://h.test/me', adapter });

    test('a handle bound to another credential gets its own entry', async () => {
        const as = (authorization: string): Stitch =>
            getMe.with({ headers: { authorization } });
        const { result, rerender } = renderHook(
            ({ of }: { of: Stitch }) => useStitchSWR(of, {}),
            { wrapper, initialProps: { of: as('tok-a') } },
        );
        await waitFor(() => {
            expect(result.current.data).toBe('tok-a');
        });
        rerender({ of: as('tok-b') });
        expect(result.current.data).toBeUndefined();
        await waitFor(() => {
            expect(result.current.data).toBe('tok-b');
        });
    });

    test('members of two principals get different keys', () => {
        const api = seam({ baseUrl: 'https://h.test', adapter });
        const me = (id: string) =>
            swrKey(api.as(id).stitch({ name: 'me', path: '/me' }), {});
        expect(me('ada')).not.toEqual(me('bob'));
        expect(me('ada')).toEqual(me('ada'));
        expect(JSON.stringify(me('ada'))).not.toContain('ada');
    });
});

describe('useStitchSWR — a file, and an address that is a function', () => {
    test('another file is another request, whatever its own fields', async () => {
        const file = (text: string): File =>
            Object.assign(new File([text], 'a.png'), { path: './a.png' });
        let requests = 0;
        const ocr = unaryStitch(async () => (requests += 1));
        const files = [file('one'), file('two')];
        const { result, rerender } = renderHook(
            ({ i }) => useStitchSWR(ocr, { body: { file: files[i] } }),
            { wrapper, initialProps: { i: 0 } },
        );
        await waitFor(() => {
            expect(result.current.data).toBe(1);
        });
        rerender({ i: 1 });
        await waitFor(() => {
            expect(result.current.data).toBe(2);
        });
    });

    const open = (baseUrl: () => string) => {
        const seen: string[] = [];
        const me = stitch({
            baseUrl,
            path: '/me',
            adapter: async (req) => {
                seen.push(req.url);
                return { status: 200, headers: {}, body: req.url };
            },
        });
        const hook = renderHook(() => useStitchSWR(me, {}), { wrapper });
        return { seen, ...hook };
    };
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

    test('an address that moved asks again', async () => {
        let host = 'a';
        const { result, rerender } = open(() => `https://${host}.test`);
        await waitFor(() => {
            expect(result.current.data).toBe('https://a.test/me');
        });
        host = 'b';
        rerender();
        await waitFor(() => {
            expect(result.current.data).toBe('https://b.test/me');
        });
    });

    test('an address that is new over time asks once', async () => {
        const from = performance.now();
        const { seen, result, rerender } = open(
            () =>
                `https://h.test/${String(Math.floor(performance.now() - from))}`,
        );
        await waitFor(() => {
            expect(result.current.data).toBeDefined();
        });
        for (let i = 0; i < 5; i++) {
            rerender();
            await pause(10);
        }
        expect(seen).toHaveLength(1);
    });
});
