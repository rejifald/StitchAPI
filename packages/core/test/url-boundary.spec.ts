// A template decides where a call goes; a value only fills it in. So a value never changes the host
// and never adds a `.` / `..` path segment, and the call fails before auth or the transport runs.
import { stitch } from '../src';
import type { StitchConfig } from '../src';
import { bearer } from '../src/auth';
import { expandPath } from '../src/util';

const sent: string[] = [];
beforeEach(() => {
    sent.length = 0;
});

const call = (
    cfg: Partial<StitchConfig>,
    params: Record<string, unknown>,
): Promise<unknown> =>
    (
        stitch({
            auth: bearer('t'),
            adapter: (req) => {
                sent.push(req.url);
                return Promise.resolve({ status: 200, headers: {}, body: {} });
            },
            ...cfg,
        } as StitchConfig) as unknown as (i: object) => Promise<unknown>
    )({ params });

const base = 'https://api.test/v1';

describe('the host comes from the template', () => {
    test.each<[string, Partial<StitchConfig>, Record<string, unknown>]>([
        [
            'an absolute value in `path`',
            { baseUrl: base, path: '{+next}' },
            { next: 'https://other.test/x' },
        ],
        [
            'another scheme',
            { baseUrl: base, path: '{+next}' },
            { next: 'http://api.test/x' },
        ],
        [
            'another port',
            { baseUrl: base, path: '{+next}' },
            { next: 'https://api.test:8443/x' },
        ],
        [
            'a `baseUrl` function',
            { baseUrl: () => base, path: '{+next}' },
            { next: 'https://other.test/x' },
        ],
        [
            'a value right after the host',
            { url: 'https://api.test{+rest}' },
            { rest: '.other.test/x' },
        ],
        [
            'a value that turns the host into userinfo',
            { url: 'https://api.test{+rest}' },
            { rest: '@other.test/x' },
        ],
        [
            'a value right after a templated host',
            { url: 'https://{sub}.test{+rest}' },
            { sub: 'api', rest: '.other.test/x' },
        ],
        [
            'a value right after a host with no scheme',
            { url: '//api.test{+rest}' },
            { rest: '.other.test/x' },
        ],
        [
            'an empty first segment of a relative path',
            { path: '/{a}/{b}' },
            { a: '', b: 'other.test' },
        ],
        [
            'a leading slash after a relative `baseUrl`',
            { baseUrl: '/', path: '/{+rest}' },
            { rest: '/other.test/x' },
        ],
        [
            'the same with a relative `url`',
            { url: '/{+rest}' },
            { rest: '/other.test/x' },
        ],
    ])('%s fails the call', async (_n, cfg, params) => {
        const failed = await call(cfg, params).then(
            () => undefined,
            (e: unknown) => e as Error,
        );
        expect(failed?.message).toMatch(/is not on the stitch host/);
        expect(sent).toEqual([]);
    });

    test('the message carries no secret from the value', async () => {
        await expect(
            call(
                { baseUrl: base, path: '{+next}' },
                { next: 'https://u:hunter2@other.test/x?api_key=K3Y' },
            ),
        ).rejects.not.toThrow(/hunter2|K3Y/);
    });

    test.each<[string, Partial<StitchConfig>, Record<string, unknown>, string]>(
        [
            [
                'an absolute link on the same origin',
                { baseUrl: base, path: '{+next}' },
                { next: 'https://api.test/v1/items?page=2' },
                'https://api.test/v1/items?page=2',
            ],
            [
                'a relative value',
                { baseUrl: base, path: '{+next}' },
                { next: 'items/1' },
                `${base}/items/1`,
            ],
            [
                'a path after a literal host',
                { url: 'https://api.test{+rest}' },
                { rest: '/a/b' },
                'https://api.test/a/b',
            ],
            [
                'a simple variable inside the host',
                { url: 'https://{region}.api.test/x' },
                { region: 'eu' },
                'https://eu.api.test/x',
            ],
            [
                'an endpoint that is all value',
                { url: '{+endpoint}' },
                { endpoint: 'https://any.test/x' },
                'https://any.test/x',
            ],
            [
                'the same, as a `path` with no base',
                { path: '{+endpoint}' },
                { endpoint: 'https://any.test/x' },
                'https://any.test/x',
            ],
            [
                'an absolute `path` the author wrote',
                { baseUrl: base, path: 'https://other.test/{id}' },
                { id: 1 },
                'https://other.test/1',
            ],
            [
                'a relative path',
                { baseUrl: '/api', path: '/{+rest}' },
                { rest: 'a//b' },
                '/api/a//b',
            ],
            [
                'a `//host` the author wrote',
                { baseUrl: '//cdn.test', path: '/{id}' },
                { id: 1 },
                '//cdn.test/1',
            ],
            [
                'a simple variable inside a host with no scheme',
                { url: '//{region}.api.test/x' },
                { region: 'eu' },
                '//eu.api.test/x',
            ],
            [
                '`params: null`, as a JSON caller may send it',
                { baseUrl: base, path: '/search{?q}' },
                null as unknown as Record<string, unknown>,
                `${base}/search`,
            ],
        ],
    )('%s works', async (_n, cfg, params, expected) => {
        await call(cfg, params);
        expect(sent).toEqual([expected]);
    });
});

describe('a value adds no dot segment', () => {
    test.each<[string, Record<string, unknown>]>([
        ['/users/{id}/orders', { id: '..' }],
        ['/users/{id}', { id: '.' }],
        ['/users/{+id}', { id: '%2e%2E' }],
        ['/users/{+id}', { id: '.%2e/admin' }],
        ['/users/{+id}', { id: 'a/../../admin' }],
        ['/users/{a}{b}/x', { a: '.', b: '.' }],
        ['/users/.{a}/x', { a: '.' }],
        ['/users{/path*}', { path: ['a', '..', 'b'] }],
        ['{+path}', { path: '../x' }],
    ])('%s with %j throws', (tpl, params) => {
        expect(() => expandPath(tpl, params)).toThrow(/dot segment/);
    });

    test.each<[string, Record<string, unknown>, string]>([
        ['/v/{id}', { id: 'v1.2' }, '/v/v1.2'],
        ['/v/{id}', { id: '...' }, '/v/...'],
        ['/v/{id}', { id: '.env' }, '/v/.env'],
        ['/f/{name}.{ext}', { name: 'a', ext: 'json' }, '/f/a.json'],
        ['/a/../b/./{id}', { id: 1 }, '/a/../b/./1'],
        ['/x{?q}', { q: '../..' }, '/x?q=..%2F..'],
        ['/x{+rest}', { rest: '?to=/../y' }, '/x?to=/../y'],
        ['/x{#frag}', { frag: '/../y' }, '/x#/../y'],
        ['/x/{+id}', { id: 'a|b' }, '/x/a%7Cb'],
    ])('%s with %j is left alone', (tpl, params, expected) => {
        expect(expandPath(tpl, params)).toBe(expected);
    });

    test('the call fails as a config error, and nothing is sent', async () => {
        const failed = await call(
            { baseUrl: base, path: '/users/{id}' },
            { id: '..' },
        ).then(
            () => undefined,
            (e: unknown) => e as Error,
        );
        expect(failed?.message).toMatch(/dot segment/);
        expect(sent).toEqual([]);
    });
});
