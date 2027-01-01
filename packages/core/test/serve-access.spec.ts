// Which callers `serve` answers: the `Host` it is addressed by and the browser origin asking.
// Driven over real HTTP through `node:http`, which sends `Host`, `Origin` and `Sec-Fetch-*` as given.
import {
    type ServeHandle,
    type ServeOptions,
    createServeHandler,
    serve,
} from '../src/serve';
import { stubStitch } from '../src/test-stub';

import {
    type IncomingHttpHeaders,
    type Server,
    createServer,
    request,
} from 'node:http';
import type { AddressInfo } from 'node:net';

const registry = { ping: stubStitch('OK') };

interface Reply {
    status: number;
    headers: IncomingHttpHeaders;
    body: string;
}

function send(
    port: number,
    headers: Record<string, string> = {},
    {
        method = 'POST',
        path = '/stitch/ping',
        body = '{}',
        host = '127.0.0.1',
    } = {},
): Promise<Reply> {
    return new Promise((resolve, reject) => {
        const req = request({ host, port, method, path, headers }, (res) => {
            let text = '';
            res.on('data', (c) => (text += String(c)));
            res.on('end', () => {
                resolve({
                    status: res.statusCode ?? 0,
                    headers: res.headers,
                    body: text,
                });
            });
        });
        req.on('error', reject);
        req.end(method === 'POST' ? body : undefined);
    });
}

const APP = 'http://localhost:5173';
let handle: ServeHandle | undefined;
let mounted: Server | undefined;

async function start(options: ServeOptions = {}): Promise<number> {
    handle = await serve(registry, { port: 0, ...options });
    return handle.port;
}

async function mount(
    options?: Parameters<typeof createServeHandler>[1],
): Promise<number> {
    const answer = createServeHandler(registry, options);
    const server = createServer((req, res) => void answer(req, res));
    mounted = server;
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return (server.address() as AddressInfo).port;
}

afterEach(async () => {
    await handle?.close();
    handle = undefined;
    mounted?.close();
    mounted = undefined;
});

describe('browser origins', () => {
    test('a client that sends no browser headers is answered, whatever its content type', async () => {
        const port = await start();
        const res = await send(port, {
            'content-type': 'application/x-www-form-urlencoded',
        });
        expect([res.status, res.body]).toEqual([200, '"OK"']);
        const sse = await send(port, { accept: 'text/event-stream' });
        expect(sse.status).toBe(200);
        expect(sse.body).toContain('event: result');
    });

    test.each<[string, (port: number) => Record<string, string>]>([
        [
            'Sec-Fetch-Site: same-origin',
            () => ({ 'sec-fetch-site': 'same-origin' }),
        ],
        ['Sec-Fetch-Site: none', () => ({ 'sec-fetch-site': 'none' })],
        [
            'Origin naming the Host',
            (p) => ({ origin: `http://127.0.0.1:${p}` }),
        ],
        [
            'the same names in another case',
            (p) => ({
                host: `LocalHost:${p}`,
                origin: `HTTP://localhost:${p}`,
            }),
        ],
        [
            'an https page behind a proxy',
            () => ({ host: 'localhost', origin: 'https://localhost' }),
        ],
    ])('answers %s', async (_, headers) => {
        const port = await start();
        expect((await send(port, headers(port))).status).toBe(200);
    });

    test.each<[string, (port: number) => Record<string, string>]>([
        ['another origin', () => ({ origin: 'https://other.test' })],
        [
            'another port on this host',
            (p) => ({ origin: `http://127.0.0.1:${p + 1}` }),
        ],
        ['Origin: null', () => ({ origin: 'null' })],
        [
            'cross-site without Origin',
            () => ({ 'sec-fetch-site': 'cross-site' }),
        ],
        ['same-site without Origin', () => ({ 'sec-fetch-site': 'same-site' })],
        [
            'cross-site against a matching Origin',
            (p) => ({
                'sec-fetch-site': 'cross-site',
                origin: `http://127.0.0.1:${p}`,
            }),
        ],
        [
            'same-origin against another Origin',
            () => ({
                'sec-fetch-site': 'same-origin',
                origin: 'https://other.test',
            }),
        ],
    ])('refuses %s, the list and a run alike', async (_, headers) => {
        const port = await start();
        for (const target of [{}, { method: 'GET', path: '/' }]) {
            const res = await send(port, headers(port), target);
            expect(res.status).toBe(403);
            expect(JSON.parse(res.body)).toMatchObject({
                error: { status: 403 },
            });
            expect(res.body).not.toContain('ping');
            expect(res.headers['access-control-allow-origin']).toBeUndefined();
        }
    });

    test('a refused request never runs a stitch', async () => {
        const run = vi.spyOn(registry.ping, 'stream');
        const port = await start();
        await send(port, { origin: 'https://other.test' });
        expect(run).not.toHaveBeenCalled();
        run.mockRestore();
    });

    test.each([APP, ['https://other.test', 'HTTP://LocalHost:5173/']])(
        'answers an allowed origin and lets its page read the reply (%j)',
        async (origins) => {
            const port = await start({ allow: { origins } });
            const headers = { origin: APP, 'sec-fetch-site': 'cross-site' };
            const res = await send(port, headers);
            expect(res.status).toBe(200);
            expect(res.headers['access-control-allow-origin']).toBe(APP);
            expect(res.headers.vary).toBe('origin');

            const preflight = await send(
                port,
                {
                    ...headers,
                    'access-control-request-method': 'POST',
                    'access-control-request-headers': 'content-type',
                },
                { method: 'OPTIONS' },
            );
            expect(preflight.status).toBe(204);
            expect(preflight.headers['access-control-allow-headers']).toBe(
                'content-type',
            );

            const sse = await send(port, {
                ...headers,
                accept: 'text/event-stream',
            });
            expect(sse.headers['access-control-allow-origin']).toBe(APP);
            expect(sse.body).toContain('event: result');
        },
    );

    test('an allowed origin does not admit its neighbours', async () => {
        const port = await start({ allow: { origins: APP } });
        for (const origin of [
            'https://localhost:5173',
            'http://localhost:5174',
            'null',
        ])
            expect((await send(port, { origin })).status).toBe(403);
    });

    test.each([
        '*',
        'https://*.example.com',
        'null',
        'example.com',
        'https://a.test/app',
    ])('rejects %j as an allowed origin', async (origins) => {
        expect(() =>
            createServeHandler(registry, { allow: { origins } }),
        ).toThrow('allow.origins');
        await expect(start({ allow: { origins } })).rejects.toThrow(
            'allow.origins',
        );
    });
});

describe('Host', () => {
    test.each([
        '127.0.0.1:8787',
        '192.168.1.20',
        '[::1]:8787',
        '[2001:db8::1]',
        'localhost',
        'LOCALHOST:8787',
        'localhost.',
        'app.localhost:3000',
    ])('serve() answers %s', async (host) => {
        const port = await start();
        expect((await send(port, { host })).status).toBe(200);
    });

    test.each([
        'other.test',
        'other.test:8787',
        'localhost.other.test',
        '127.0.0.1.other.test',
        '[localhost]',
        'user@localhost',
    ])('serve() refuses %s', async (host) => {
        const port = await start();
        const res = await send(port, { host });
        expect(res.status).toBe(403);
        expect(res.body).toContain('allow.hosts');
    });

    test('a page on an unknown name is refused though its Origin and Host agree', async () => {
        const port = await start();
        const res = await send(port, {
            host: `other.test:${port}`,
            origin: `http://other.test:${port}`,
            'sec-fetch-site': 'same-origin',
        });
        expect(res.status).toBe(403);
    });

    test.each(['stitch', ['Stitch', 'api.example.com']])(
        'answers an allowed host name in any case (%j)',
        async (hosts) => {
            const port = await start({ allow: { hosts } });
            const res = await send(port, { host: 'STITCH:8787' });
            expect(res.status).toBe(200);
        },
    );

    test('answers the name it was bound to', async () => {
        const port = await start({ host: 'LocalHost' });
        const res = await send(
            port,
            { host: 'localhost' },
            {
                host: 'localhost',
            },
        );
        expect(res.status).toBe(200);
    });

    test('an IPv6 bind reports a bracketed URL that works', async () => {
        await start({ host: '::1' });
        expect(handle?.url).toBe(`http://[::1]:${handle?.port}`);
        const res = await fetch(`${handle?.url}/stitch/ping`, {
            method: 'POST',
            body: '{}',
        });
        expect(res.status).toBe(200);
    });

    test.each(['*', 'http://stitch', 'stitch/x'])(
        'rejects %j as an allowed host',
        (hosts) => {
            expect(() =>
                createServeHandler(registry, { allow: { hosts } }),
            ).toThrow('allow.hosts');
        },
    );

    test('a mounted handler checks Host only when `allow.hosts` is given', async () => {
        let port = await mount();
        expect((await send(port, { host: 'public.example.com' })).status).toBe(
            200,
        );
        mounted?.close();

        port = await mount({ allow: { hosts: 'api.example.com' } });
        expect((await send(port, { host: 'api.example.com' })).status).toBe(
            200,
        );
        expect((await send(port, { host: 'other.test' })).status).toBe(403);
    });

    test('a mounted handler still refuses another origin', async () => {
        const port = await mount();
        const res = await send(port, { origin: 'https://other.test' });
        expect(res.status).toBe(403);
    });
});
