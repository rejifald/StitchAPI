// What makes two keys differ besides the call's own input, over REAL stitches: the principal, the
// input bound with `.with()`, the resolved endpoint, static headers and the auth strategy.
import {
    changeKey,
    createStitchQuery,
    stitchKey,
    stitchQueryOptions,
} from '../src';
import { INSTANCE_FIXTURES, instanceKeys } from './support/key-fixtures';

import { graphql, seam, stitch } from 'stitchapi';
import type { AuthStrategy, Stitch } from 'stitchapi';
import { describe, expect, test, vi } from 'vitest';

const adapter = async () => ({ status: 200, headers: {}, body: {}, url: '' });
const bearer = (token: string): AuthStrategy => ({
    name: 'bearer',
    apply: (req) => {
        req.headers['authorization'] = `Bearer ${token}`;
    },
});
const make = (cfg: Record<string, unknown>): Stitch =>
    stitch({ ...cfg, adapter } as never) as unknown as Stitch;
const keyOf = (s: Stitch, input?: unknown): string =>
    JSON.stringify(stitchKey.of(s, input));

describe('the principal of seam.as(id)', () => {
    const api = seam({ baseUrl: 'https://h.test', adapter });
    const me = (id: string, cfg: object = {}) =>
        api.as(id).stitch({ path: '/me', ...cfg });

    test.each([{}, { name: 'getMe' }])('separates keys (%o)', (cfg) => {
        expect(keyOf(me('ada', cfg))).not.toBe(keyOf(me('bob', cfg)));
        expect(keyOf(me('ada', cfg))).toBe(keyOf(me('ada', cfg)));
        const root = api.stitch({ path: '/me', ...cfg });
        expect(keyOf(root)).not.toBe(keyOf(me('ada', cfg)));
    });

    test("takes an id of any type, `1` and `'1'` apart", () => {
        const ids: unknown[] = [1, 2, '1', '2', 1n, true, null, { id: 1 }, ''];
        const keys = ids.map((id) => keyOf(me(id as string)));
        keys.push(keyOf(api.stitch({ path: '/me' })));
        expect(new Set(keys).size).toBe(ids.length + 1);
    });

    test('never shows in clear, in either key', () => {
        const s = me('ada@h.test');
        expect(keyOf(s)).not.toContain('ada');
        expect(changeKey({}, s)).not.toContain('ada');
    });

    test('survives .with()', () => {
        const bound = (id: string) => me(id).with({ query: { a: 1 } });
        expect(keyOf(bound('ada'))).not.toBe(keyOf(bound('bob')));
    });

    test('separates two accounts of one stitch that differ only in their credential', () => {
        const getMe = make({ url: 'https://h.test/me' });
        const account = (id: string, token: string) =>
            seam({ auth: bearer(token) })
                .as(id)
                .stitch({ extends: getMe });
        expect(keyOf(account('a', 't1'))).not.toBe(keyOf(account('b', 't2')));
    });
});

describe('the input bound with .with()', () => {
    const getMe = make({ name: 'getMe', url: 'https://h.test/me' });
    const as = (token: string): Stitch =>
        getMe.with({ headers: { authorization: `Bearer ${token}` } });

    test('separates keys, by digest', () => {
        expect(keyOf(as('tok-a'))).not.toBe(keyOf(as('tok-b')));
        expect(keyOf(as('tok-a'))).toBe(keyOf(as('tok-a')));
        expect(keyOf(as('tok-a'))).not.toContain('tok-a');
        expect(
            JSON.stringify(stitchQueryOptions(as('tok-a'), {}).queryKey),
        ).toBe(keyOf(as('tok-a'), {}));
    });

    test('a bound call keys like the same call written in full', () => {
        const bound = getMe
            .with({ params: { id: '1' }, query: { page: 1 } })
            .with({ query: { sort: 'name' } });
        expect(stitchKey.of(bound, { query: { page: 2 } })).toEqual(
            stitchKey.of(getMe, {
                params: { id: '1' },
                query: { page: 2, sort: 'name' },
            }),
        );
        expect(stitchKey.of(getMe.with({ body: {} }), null)).toEqual([
            'getMe',
            { body: {} },
        ]);
    });

    test('is a change for `changeKey`, given the stitch', () => {
        expect(changeKey({}, as('tok-a'))).not.toBe(changeKey({}, as('tok-b')));
        expect(changeKey({}, as('tok-a'))).toBe(changeKey({}, as('tok-a')));
        expect(changeKey({ a: 1 }, getMe)).toBe(changeKey({ a: 1 }));
    });

    test('an unbound stitch keys by the call input as given', () => {
        expect(stitchKey.of(getMe, undefined)).toEqual(['getMe', null]);
        expect(stitchKey.of(getMe, { query: {} })).toEqual([
            'getMe',
            { query: {} },
        ]);
    });
});

describe('the config of a nameless stitch', () => {
    test('a function endpoint is resolved, and digested', () => {
        const a = make({ url: () => 'https://a.test/me' });
        const b = make({ url: () => 'https://b.test/me' });
        expect(keyOf(a)).not.toBe(keyOf(b));
        expect(keyOf(a)).not.toContain('a.test');
        // The address counts, not the function: an inline stitch keys alike on every render.
        expect(keyOf(a)).toBe(keyOf(make({ url: () => 'https://a.test/me' })));
    });

    test('a baseUrl that moves to another host moves the key', () => {
        let tenant = 'a';
        const s = make({ baseUrl: () => `https://${tenant}.test`, path: '/x' });
        const before = keyOf(s);
        expect(keyOf(s)).toBe(before);
        tenant = 'b';
        expect(keyOf(s)).not.toBe(before);
    });

    test('an address that differs on every read stays out of the key', () => {
        let i = 0;
        const s = make({
            baseUrl: () => `https://h${String(i++ % 3)}.test`,
            path: '/x',
        });
        expect(stitchKey.name(s)).toBe('/x');
        expect(stitchKey.name(s)).toBe('/x');
    });

    test('operationName separates two operations of one document', () => {
        const op = (operationName: string) =>
            graphql({
                url: 'https://h.test/graphql',
                document: 'query A { a } query B { b }',
                operationName,
            });
        expect(keyOf(op('A'))).not.toBe(keyOf(op('B')));
    });

    test('a function that throws does not break the key', () => {
        const s = make({
            baseUrl: () => {
                throw new Error('missing env var API_URL');
            },
            path: '/x',
        });
        expect(stitchKey.of(s, null)).toEqual(['/x', null]);
    });

    test('static headers separate keys, without showing', () => {
        const as = (authorization: string) =>
            make({ url: 'https://h.test/me', headers: { authorization } });
        expect(keyOf(as('tok-a'))).not.toBe(keyOf(as('tok-b')));
        expect(keyOf(as('tok-a'))).not.toContain('tok-a');
    });

    test('a stitch with auth does not share a key with one without', () => {
        const url = 'https://h.test/me';
        const authed = make({ url, auth: bearer('tok-a') });
        expect(stitchKey.name(authed)).toBe(`${url} auth:bearer`);
        expect(stitchKey.name(make({ url }))).toBe(url);
        // A rotated credential keeps its entry; `seam.as(id)` is what tells two accounts apart.
        expect(keyOf(make({ url, auth: bearer('tok-b') }))).toBe(keyOf(authed));
    });
});

describe('objects in the input that serialise themselves', () => {
    const s = make({ name: 'login' });

    test('a DTO with toJSON is redacted in what it returns', () => {
        class Login {
            constructor(readonly inner: { password: string }) {}
            toJSON(): object {
                return { ...this.inner, user: 'ada' };
            }
        }
        const key = keyOf(s, { body: new Login({ password: 'pw-1' }) });
        expect(key).not.toContain('pw-1');
        expect(key).toContain('ada');
        expect(key).not.toBe(
            keyOf(s, { body: new Login({ password: 'pw-2' }) }),
        );
    });

    test('a cycle through toJSON still throws, naming the path', () => {
        const node: Record<string, unknown> = {};
        node['toJSON'] = () => ({ next: node });
        expect(() => stitchKey.of(s, { body: node })).toThrow('body.next');
    });
});

describe('files, streams and binary data in the input', () => {
    const upload = make({ name: 'upload' });

    test.each(INSTANCE_FIXTURES)('one key per instance: %s', (_title, of) => {
        expect(
            instanceKeys((input) => stitchKey.of(upload, input), of()),
        ).toEqual({ same: true, apart: true, plain: true });
    });

    test('a large Buffer is not written out', () => {
        const toJSON = vi.spyOn(Buffer.prototype, 'toJSON');
        const body = Buffer.alloc(2_000_000);
        expect(keyOf(upload, { body }).length).toBeLessThan(200);
        expect(changeKey({ body }).length).toBeLessThan(10_000);
        expect(toJSON).not.toHaveBeenCalled();
        toJSON.mockRestore();
    });

    test('for `changeKey`, bytes count by content: a fresh copy is no change', () => {
        const of = (n: number, size: number) =>
            changeKey({ body: new Uint8Array(size).fill(n) });
        for (const size of [3, 5_000]) {
            expect(of(1, size)).toBe(of(1, size));
            expect(of(1, size)).not.toBe(of(2, size));
            expect(of(1, size)).not.toBe(of(1, size + 1));
        }
        const text = (s: string) => new TextEncoder().encode(s).subarray(1);
        expect(changeKey(text('xab'))).toBe(changeKey(text('yab')));
        expect(changeKey(text('xab'))).not.toBe(changeKey(text('xac')));
    });
});

describe('a signal bound with .with()', () => {
    /** Runs until its signal aborts. */
    const waiting = stitch({
        name: 'wait',
        url: 'https://h.test/x',
        adapter: (req) =>
            new Promise((_, reject) => {
                req.signal?.addEventListener('abort', () => {
                    reject(req.signal?.reason as Error);
                });
            }),
    });

    test('ends the run of a query', async () => {
        const mine = new AbortController();
        const q = createStitchQuery(waiting.with({ signal: mine.signal }), {});
        q.subscribe(() => undefined);
        mine.abort(new Error('mine'));
        await vi.waitFor(() => {
            expect(q.getSnapshot().status).toBe('error');
        });
    });

    test('ends a `queryFn`, beside the signal of the library', async () => {
        const mine = new AbortController();
        const { queryFn } = stitchQueryOptions(
            waiting.with({ signal: mine.signal }),
            {},
        );
        const run = queryFn({ signal: new AbortController().signal });
        mine.abort(new Error('mine'));
        await expect(run).rejects.toThrow('mine');
    });
});
