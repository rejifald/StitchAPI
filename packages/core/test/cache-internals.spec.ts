// Unit tests for the cache engine internals (ADR 0003): the 128-bit hash, the canonicalisation
// rules that decide when two requests collide, the in-process coalescer primitive, and the
// generation-bump invalidation helpers. These exercise `src/cache.ts` directly — the engine
// integration is covered by cache.spec.ts.
import { memoryStore, stitch } from '../src';
import {
    InflightCoalescer,
    type RequestDescriptor,
    bumpCacheGeneration,
    cacheStitchId,
    deriveCacheKey,
    xxh128,
} from '../src/cache';

import { getEventListeners } from 'node:events';

const GET = (extra: Partial<RequestDescriptor> = {}): RequestDescriptor => ({
    method: 'GET',
    url: 'https://api.example.test/users',
    ...extra,
});

describe('xxh128', () => {
    test('is deterministic and 128-bit (32 lowercase hex chars)', () => {
        expect(xxh128('hello')).toBe(xxh128('hello'));
        expect(xxh128('hello')).toMatch(/^[0-9a-f]{32}$/);
        expect(xxh128('')).toMatch(/^[0-9a-f]{32}$/);
    });

    test('distinguishes different inputs', () => {
        expect(xxh128('hello')).not.toBe(xxh128('world'));
        expect(xxh128('a')).not.toBe(xxh128('b'));
        // length-sensitive (the avalanche folds the length in)
        expect(xxh128('abc')).not.toBe(xxh128('abcd'));
    });

    test('handles inputs spanning the 32-byte stripe boundary', () => {
        const long = 'x'.repeat(200);
        expect(xxh128(long)).toBe(xxh128(long));
        expect(xxh128(long)).not.toBe(xxh128('x'.repeat(201)));
    });
});

describe('deriveCacheKey canonicalisation', () => {
    test('object keys are sorted recursively (order-insensitive)', () => {
        const a = deriveCacheKey(
            GET({ body: { a: 1, b: { c: 2, d: 3 } } }),
            undefined,
        );
        const b = deriveCacheKey(
            GET({ body: { b: { d: 3, c: 2 }, a: 1 } }),
            undefined,
        );
        expect(a).toBe(b);
    });

    test('array order is preserved (ordered)', () => {
        const a = deriveCacheKey(GET({ body: { ids: [1, 2, 3] } }), undefined);
        const b = deriveCacheKey(GET({ body: { ids: [3, 2, 1] } }), undefined);
        expect(a).not.toBe(b);
    });

    test('a bigint does not collide with its plain-string form', () => {
        // `42n` (bigint) and `'42n'` (string) are distinct values that can produce distinct wire
        // requests — a bigint query/param goes on the wire as `42`, the string as `42n`. The
        // canonicaliser must keep them apart so one is never served the other's cached response.
        const big = deriveCacheKey(GET({ body: { v: 42n } }), undefined);
        const str = deriveCacheKey(GET({ body: { v: '42n' } }), undefined);
        expect(big).not.toBe(str);
        // …and a bigint must still NOT collide with the equivalent number (`42n` ≠ `42`),
        // which is the distinction the original `…n` suffix was reaching for.
        const num = deriveCacheKey(GET({ body: { v: 42 } }), undefined);
        expect(big).not.toBe(num);
    });

    test('null is kept; undefined is treated as absent', () => {
        const withNull = deriveCacheKey(GET({ body: { a: null } }), undefined);
        const empty = deriveCacheKey(GET({ body: {} }), undefined);
        const withUndef = deriveCacheKey(
            GET({ body: { a: undefined } }),
            undefined,
        );
        expect(withNull).not.toBe(empty); // null is an explicit value
        expect(withUndef).toBe(empty); // undefined ≡ absent
    });

    test('URL is normalised through the platform URL (host case, default port, dot-segments)', () => {
        const a = deriveCacheKey(
            { method: 'GET', url: 'https://API.example.test:443/a/../b' },
            undefined,
        );
        const b = deriveCacheKey(
            { method: 'GET', url: 'https://api.example.test/b' },
            undefined,
        );
        expect(a).toBe(b);
    });

    test('query-param order is preserved (we own the query string)', () => {
        const a = deriveCacheKey(
            { method: 'GET', url: 'https://x.test/s?a=1&b=2' },
            undefined,
        );
        const b = deriveCacheKey(
            { method: 'GET', url: 'https://x.test/s?b=2&a=1' },
            undefined,
        );
        expect(a).not.toBe(b);
    });

    test('method is upper-cased', () => {
        expect(deriveCacheKey({ ...GET(), method: 'get' }, undefined)).toBe(
            deriveCacheKey({ ...GET(), method: 'GET' }, undefined),
        );
    });

    test('principal is folded in (scope isolation)', () => {
        const alice = deriveCacheKey(GET({ principal: 'alice' }), undefined);
        const bob = deriveCacheKey(GET({ principal: 'bob' }), undefined);
        const none = deriveCacheKey(GET(), undefined);
        expect(alice).not.toBe(bob);
        expect(alice).not.toBe(none);
    });

    test('an unhashable body yields undefined (warn-and-pass-through)', () => {
        expect(
            deriveCacheKey(GET({ body: () => 1 }), undefined),
        ).toBeUndefined();
        expect(
            deriveCacheKey(GET({ body: new Map() }), undefined),
        ).toBeUndefined();
        expect(
            deriveCacheKey(GET({ body: new Uint8Array([1, 2]) }), undefined),
        ).toBeUndefined();
    });

    test('explicit vary folds the listed request headers; others are ignored', () => {
        const en = GET({ headers: { 'accept-language': 'en' } });
        const fr = GET({ headers: { 'accept-language': 'fr' } });
        expect(deriveCacheKey(en, ['accept-language'])).not.toBe(
            deriveCacheKey(fr, ['accept-language']),
        );
        // not in the vary set → header ignored, keys collide
        expect(deriveCacheKey(en, undefined)).toBe(
            deriveCacheKey(fr, undefined),
        );
    });

    test('volatile/secret headers never enter the key, even if named in vary', () => {
        const a = GET({ headers: { authorization: 'Bearer A' } });
        const b = GET({ headers: { authorization: 'Bearer B' } });
        expect(deriveCacheKey(a, ['authorization'])).toBe(
            deriveCacheKey(b, ['authorization']),
        );
    });

    test('GraphQL body { query, variables } is canonicalised (document opaque)', () => {
        // The graphql surface packs { query, variables } into the request body, so the cache keys
        // on it uniformly (no separate graphql descriptor) — still order-independent in variables.
        const v1 = deriveCacheKey(
            {
                method: 'POST',
                url: 'https://x.test/graphql',
                body: { query: 'query Q { me }', variables: { a: 1, b: 2 } },
            },
            undefined,
        );
        const v2 = deriveCacheKey(
            {
                method: 'POST',
                url: 'https://x.test/graphql',
                body: { query: 'query Q { me }', variables: { b: 2, a: 1 } },
            },
            undefined,
        );
        const v3 = deriveCacheKey(
            {
                method: 'POST',
                url: 'https://x.test/graphql',
                body: {
                    query: 'query OTHER { me }',
                    variables: { a: 1, b: 2 },
                },
            },
            undefined,
        );
        expect(v1).toBe(v2); // variable key order irrelevant
        expect(v1).not.toBe(v3); // different document → different key
    });

    test('the cache.key sugar override replaces the request seed but keeps principal isolation', () => {
        const alice = deriveCacheKey(
            GET({ principal: 'alice' }),
            undefined,
            'custom',
        );
        const bob = deriveCacheKey(
            GET({ principal: 'bob' }),
            undefined,
            'custom',
        );
        const sameAlice = deriveCacheKey(
            GET({ principal: 'alice', url: 'https://other.test/x' }),
            undefined,
            'custom',
        );
        expect(alice).not.toBe(bob); // principal still isolates
        expect(alice).toBe(sameAlice); // the request itself no longer matters
    });
});

describe('InflightCoalescer', () => {
    test('the first caller leads; the rest follow one shared promise', async () => {
        const c = new InflightCoalescer<number>();
        const a = c.join('k');
        const b = c.join('k');
        expect(a.leader).toBe(true);
        expect(b.leader).toBe(false);
        expect(c.size).toBe(1);
        if (a.leader) a.settle(42);
        expect(await b.promise).toBe(42);
        expect(c.size).toBe(0); // settle drops the in-flight entry
    });

    test('a leader failure rejects the shared promise (the engine re-runs followers)', async () => {
        const c = new InflightCoalescer<number>();
        const a = c.join('k');
        const b = c.join('k');
        if (a.leader) a.fail(new Error('boom'));
        await expect(b.promise).rejects.toThrow('boom');
        expect(c.size).toBe(0);
    });

    test('a LONE leader failure is not an unhandled rejection (#670)', async () => {
        // The coalescer's own half of the engine-level guard in cache.spec.ts: with no follower,
        // nothing awaits the shared promise, so rejecting it would go unobserved and terminate the
        // process under Node's default `--unhandled-rejections=throw`. The promise carries a
        // terminal handler from construction, so `fail()` stays safe with an audience of nobody.
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
            unhandled.push(reason);
        };
        process.on('unhandledRejection', onUnhandled);
        try {
            const c = new InflightCoalescer<number>();
            const a = c.join('k');
            if (a.leader) a.fail(new Error('boom'));
            expect(c.size).toBe(0);
            await new Promise((r) => setTimeout(r, 0));
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
        expect(unhandled).toEqual([]);
    });

    test('distinct keys do not coalesce', () => {
        const c = new InflightCoalescer<number>();
        expect(c.join('a').leader).toBe(true);
        expect(c.join('b').leader).toBe(true);
        expect(c.size).toBe(2);
    });

    test('aborts are ref-counted: the run drops only when the LAST participant aborts', () => {
        const c = new InflightCoalescer<number>();
        let cancelled = 0;
        const s0 = new AbortController();
        const s1 = new AbortController();
        const s2 = new AbortController();
        c.join('k', { signal: s0.signal, onCancel: () => (cancelled += 1) });
        c.join('k', { signal: s1.signal });
        c.join('k', { signal: s2.signal });
        expect(c.size).toBe(1);

        s1.abort();
        expect(cancelled).toBe(0);
        expect(c.size).toBe(1);

        s2.abort();
        expect(cancelled).toBe(0);
        expect(c.size).toBe(1);

        s0.abort(); // last waiter
        expect(cancelled).toBe(1);
        expect(c.size).toBe(0);
    });

    test('a participant that aborts gets its own reason; the shared promise goes on', async () => {
        const c = new InflightCoalescer<number>();
        const lead = c.join('k');
        const ctrl = new AbortController();
        const quitter = c.join('k', { signal: ctrl.signal });
        const stayer = c.join('k', { signal: new AbortController().signal });
        const reason = new Error('left');
        ctrl.abort(reason);
        await expect(quitter.promise).rejects.toBe(reason);
        if (lead.leader) lead.settle(42);
        expect(await stayer.promise).toBe(42);
    });

    test.each(['settle', 'fail'] as const)(
        'no listener is left on a signal after %s (#705)',
        async (how) => {
            const c = new InflightCoalescer<number>();
            const { signal } = new AbortController();
            const lead = c.join('k', { signal });
            const follow = c.join('k', { signal });
            expect(getEventListeners(signal, 'abort')).toHaveLength(2);
            if (lead.leader) lead[how](1);
            await follow.promise.catch(() => undefined);
            expect(getEventListeners(signal, 'abort')).toHaveLength(0);
        },
    );

    test('a stitch leaves no listener on a long-lived signal it shared a run under (#705)', async () => {
        const { signal } = new AbortController();
        let fail = false;
        const call = stitch({
            url: 'https://api.example.test/users/{id}',
            trace: false,
            cache: { ttl: '1m', tenancy: 'app' },
            adapter: () =>
                fail
                    ? Promise.reject(new Error('down'))
                    : Promise.resolve({ status: 200, headers: {}, body: {} }),
        });
        const pair = (id: number): Promise<unknown> =>
            Promise.allSettled([
                call({ params: { id }, signal }),
                call({ params: { id }, signal }),
            ]);
        await pair(1);
        expect(getEventListeners(signal, 'abort')).toHaveLength(0);
        fail = true;
        await pair(2);
        expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    });
});

describe('generation helpers', () => {
    test('cacheStitchId prefers name, then path, then a fallback', () => {
        expect(cacheStitchId({ name: 'foo' })).toBe('foo');
        expect(cacheStitchId({ path: '/bar' })).toBe('/bar');
        expect(cacheStitchId({})).toBe('stitch');
    });

    test('bumpCacheGeneration moves the cache-wide and per-stitch generations independently', async () => {
        // A bump only has to CHANGE the generation (#882): a fresh integer written with `set`,
        // so it needs no `increment` and every store can do it.
        const store = memoryStore();
        await bumpCacheGeneration(store);
        const first = await store.get('cache:gen');
        await bumpCacheGeneration(store);
        const second = await store.get('cache:gen');
        expect(Number.isSafeInteger(first)).toBe(true);
        expect(Number.isSafeInteger(second)).toBe(true);
        expect(second).not.toBe(first);

        await bumpCacheGeneration(store, 'users');
        expect(Number.isSafeInteger(await store.get('cache:gen:users'))).toBe(
            true,
        );
        expect(await store.get('cache:gen')).toBe(second); // untouched
    });
});
