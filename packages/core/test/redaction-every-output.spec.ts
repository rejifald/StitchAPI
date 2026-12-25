// The class guard for redaction: secrets in every place a call can hold one, read back from every
// output the docs call safe. A new input is one more marker in `calls`; a new output is one more row
// in `outputs`; either way every pair is checked. The names themselves are pinned in
// `redaction-names.spec.ts`.
import { StitchError, fileSink, graphql, loggerSink, stitch } from '../src';
import type { Adapter, AdapterRequest, AuthStrategy, Stitch } from '../src';
import { apiKey, basic, bearer, oauth2 } from '../src/auth';
import { toMermaid } from '../src/diagram';
import { createMcpServer } from '../src/mcp';
import type { JsonRpcMessage } from '../src/mcp';
import { toOpenApi } from '../src/openapi';
import { otlp } from '../src/otlp';
import type { OtelSpan } from '../src/otlp';
import { consoleSink, multiplex } from '../src/trace';
import { redactEventForTransport, traceView } from '../src/trace-view';
import { asValidator } from './support/schema';

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

// Every secret value starts with this, so one search finds any of them; the rest says which it is.
const MARK = 'zq7';
const secret = (where: string): string => `${MARK}-${where}`;
const enc = encodeURIComponent;

const dir = mkdtempSync(join(tmpdir(), 'stitch-redaction-'));
const file = join(dir, 'trace.jsonl');
const consoleLines: string[] = [];
const logLines: string[] = [];
const viewLines: string[] = [];
const frames: string[] = [];
const spans: OtelSpan[] = [];

const log = (line: string): void => void logLines.push(line);
const otlpSink = otlp.sink({
    exporter: { export: (batch) => void spans.push(...batch) },
});
const trace = multiplex(
    consoleSink(),
    fileSink(file),
    loggerSink({ error: log, warn: log, info: log, debug: log }),
    otlpSink,
    {
        handle(event, ctx) {
            const view = traceView(event, ctx);
            if (view) viewLines.push(JSON.stringify(view));
            // What `stitch serve` and `stitch run` write. The response is what their caller asked
            // for, so it is the one thing they keep.
            if (event.type !== 'result')
                frames.push(JSON.stringify(redactEventForTransport(event)));
        },
    },
);

const sent: AdapterRequest[] = [];
const answer =
    (status: number, body: unknown): Adapter =>
    async (req) => {
        sent.push(req);
        return { status, headers: {}, body, url: req.url };
    };
// A transport that puts the whole request in its message, URL, headers and all, and every value of the
// URL once more with no name beside it.
const quoting: Adapter = async (req) => {
    sent.push(req);
    const { password, searchParams } = new URL(req.url);
    const bare = [
        password,
        decodeURIComponent(password),
        ...searchParams.values(),
    ];
    throw new TypeError(
        `request to ${req.url} failed: ${JSON.stringify(req.headers)} "${req.headers['authorization']}" is an invalid header value (${bare.join(' ')})`,
    );
};
// A strategy of the caller's own, whose header name says nothing about what it holds.
const own: AuthStrategy = {
    apply(req, ctx) {
        req.headers['x-acme'] = secret('own-header');
        req.url += `&member=${secret('own-pair')}`;
        ctx.emit('auth', `signed for https://h.test/?token=${secret('emit')}`);
    },
};

const url = `https://svc:${secret("user'info")}@api.test/v1/{token}/{id}?api-key=${secret('url-query')}&page=2`;
const headers = {
    'x-authorization': secret('config-header'),
    referer: `https://h.test/?sig=${secret('header-url')}`,
};
const input = {
    params: { token: secret('path param'), id: 'order-7' },
    query: {
        pass: secret('query'),
        filter: { sig: secret('bracket') },
        otp: [secret('indexed')],
        access_token: secret("it's"),
        next: `https://o.test/?token=${secret('nested')}&to=${enc(`https://o.test/?jwt=${secret('nested-twice')}`)}`,
        q: 'plain-query',
    },
    headers: { 'x-session-id': secret('call-header') },
};
const body = {
    user: 'ada',
    pass: secret('body'),
    login: { passphrase: secret('body-deep'), private_key: secret('pem\nkey') },
    callback: `https://o.test/?token=${secret('body-url')}`,
};
const echo = asValidator({
    '~standard': {
        version: 1,
        vendor: 'test',
        validate: (value: unknown) => ({
            issues: [
                {
                    code: 'invalid_type',
                    expected: 'number',
                    message: `expected number, received ${JSON.stringify(value)}`,
                    path: ['amount'],
                },
            ],
        }),
    },
});
const response = {
    order: 'plain-response',
    access_token: secret('response'),
    next: `https://api.test/?page_token=${secret('response-url')}`,
};

const base = { method: 'POST', url, headers, trace } as const;
const stitches: Record<string, Stitch> = {
    ok: stitch({
        ...base,
        auth: bearer(secret('bearer')),
        adapter: answer(200, response),
    }),
    refused: stitch({
        ...base,
        auth: apiKey({ in: 'query', name: 'acme', secret: secret('api-key') }),
        adapter: answer(401, response),
    }),
    limited: stitch({
        ...base,
        throttle: { delegate: true },
        adapter: answer(429, response),
    }),
    broken: stitch({
        ...base,
        auth: bearer(secret('bearer')),
        adapter: quoting,
        retry: { attempts: 2, backoff: { curve: 'fixed', base: 1 } },
    }),
    keyed: stitch({
        ...base,
        auth: apiKey({ in: 'query', name: 'acme', secret: secret('api-key') }),
        adapter: quoting,
    }),
    own: stitch({ ...base, auth: own, adapter: quoting }),
    drifting: stitch({
        ...base,
        adapter: answer(200, { amount: secret('invalid-output') }),
        output: echo,
    }),
    rejecting: stitch({ ...base, input: { body: echo } }),
    scheme: stitch({
        ...base,
        auth: oauth2({
            tokenUrl: `https://svc:${secret('token-user')}@id.test/token?key=${secret('token-query')}`,
            client: { id: 'app', secret: secret('client') },
        }),
    }),
};
const query = graphql({
    url: 'https://api.test/graphql',
    document: 'mutation login($password: String!) { login }',
    trace,
    adapter: async (req) => {
        const { variables } = req.body as {
            variables: { password: string };
        };
        return {
            status: 200,
            headers: {},
            body: {
                errors: [
                    {
                        message: `Variable "$password" got invalid value "${variables.password}"\nplain-reason`,
                    },
                ],
            },
        };
    },
});

const errors: StitchError[] = [];
const reports: string[] = [];
const mcp: string[] = [];

beforeAll(async () => {
    const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation((line) => {
            consoleLines.push(String(line));
            return true;
        });
    const callTool = async (
        server: ReturnType<typeof createMcpServer>,
        name: string,
        args: unknown,
    ): Promise<void> => {
        const res = (await server.handle({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args as Record<string, unknown> },
        })) as JsonRpcMessage;
        mcp.push(JSON.stringify(res));
    };
    try {
        for (const [name, call] of Object.entries(stitches)) {
            if (name === 'scheme') continue;
            for (const sentBody of [
                body,
                JSON.stringify(body),
                `user=ada&pass=${secret('form')}`,
            ]) {
                const result = await call.safe({ ...input, body: sentBody });
                if (result.error) errors.push(result.error);
            }
            const report = await call.report({ ...input, body });
            // `data` is the response itself; everything around it is the report's own.
            reports.push(JSON.stringify({ ...report, data: undefined }));
        }
        const failed = await query.safe({
            variables: { user: 'ada', password: secret('variable') },
        });
        if (failed.error) errors.push(failed.error);
        await callTool(createMcpServer({ query }), 'run_stitch', {
            name: 'query',
            input: { variables: { password: secret('variable') } },
        });
        const server = createMcpServer(stitches);
        for (const name of ['refused', 'broken', 'keyed', 'own', 'rejecting'])
            await callTool(server, 'run_stitch', {
                name,
                input: { ...input, body },
            });
        for (const name of Object.keys(stitches))
            await callTool(server, 'describe_stitch', { name });
        await otlpSink.flush?.();
    } finally {
        stderr.mockRestore();
    }
});
afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
});

const registry = { ...stitches, query };
// `shows` is something ordinary the output has to keep: an output that says nothing would pass too.
const outputs: { name: string; read: () => string; shows: string }[] = [
    {
        name: 'consoleSink',
        read: () => consoleLines.join('\n'),
        shows: '/order-7?',
    },
    {
        name: 'fileSink',
        read: () => readFileSync(file, 'utf8'),
        shows: 'plain-response',
    },
    { name: 'loggerSink', read: () => logLines.join('\n'), shows: '/order-7' },
    { name: 'traceView', read: () => viewLines.join('\n'), shows: '/order-7' },
    {
        name: 'otlp.json',
        read: () => JSON.stringify(otlp.json(spans)),
        shows: 'q=plain-query',
    },
    {
        name: 'the frames of `stitch serve` and `stitch run`',
        read: () => frames.join('\n'),
        shows: '"id":"order-7"',
    },
    {
        name: 'StitchError.message',
        read: () => errors.map((e) => e.message).join('\n'),
        shows: 'plain-reason',
    },
    {
        name: 'JSON.stringify(StitchError)',
        read: () => JSON.stringify(errors),
        shows: '/order-7?',
    },
    {
        name: 'the enumerable keys of a StitchError',
        read: () => inspect(errors.map((e) => Object.assign({}, e))),
        shows: 'status: 401',
    },
    {
        name: 'the stack of a StitchError',
        read: () => errors.map((e) => e.stack).join('\n'),
        shows: 'HTTP 401',
    },
    { name: '.report()', read: () => reports.join('\n'), shows: 'page=2' },
    {
        name: 'the MCP server',
        read: () => mcp.join('\n'),
        shows: 'plain-reason',
    },
    {
        name: '__config',
        read: () =>
            JSON.stringify(Object.values(registry).map((s) => s.__config)),
        shows: 'https://id.test/token?key=REDACTED',
    },
    {
        name: 'toMermaid',
        read: () => toMermaid(registry).diagram,
        shows: 'api.test',
    },
    {
        name: 'toOpenApi',
        // One at a time: the document has one operation per path, and these share theirs.
        read: () =>
            Object.entries(registry)
                .map(([name, s]) =>
                    JSON.stringify(toOpenApi({ [name]: s }).document),
                )
                .join('\n'),
        shows: 'https://id.test/token?key=REDACTED',
    },
];

describe('no secret of a call reaches an output that is safe to log', () => {
    test('the requests carried them all: redaction is for output only', () => {
        const wire = JSON.stringify(sent);
        for (const where of [
            'url-query',
            'config-header',
            'header-url',
            'query',
            'bracket',
            'indexed',
            'nested',
            'nested-twice',
            'call-header',
            'body',
            'body-deep',
            'body-url',
            'form',
            'bearer',
            'api-key',
            'own-header',
            'own-pair',
        ])
            expect(wire).toContain(secret(where));
        expect(wire).toContain(enc(secret('path param')));
        expect(errors.length).toBeGreaterThan(10);
    });

    test.each(outputs)('$name', ({ read, shows }) => {
        const text = read();
        expect(text).toContain(shows);
        // Name what is left, in place of printing the whole output.
        const left = [...new Set(text.match(/zq7.{0,24}/gs) ?? [])];
        expect(left).toEqual([]);
    });

    test('the live error keeps what a caller reads on purpose', () => {
        const refused = errors.find((e) => e.status === 401)!;
        expect(refused.url).toContain(secret('url-query'));
        expect(refused.body).toEqual(response);
        expect(Object.keys(refused).sort()).toEqual([
            'attempts',
            'name',
            'status',
        ]);
    });

    test('a rejected input keeps its author’s message, without the secret values', () => {
        const rejected = errors.find((e) =>
            e.message.startsWith('invalid body'),
        )!;
        expect(rejected.message).toBe(
            `invalid body: amount: expected number, received ${JSON.stringify({
                user: 'ada',
                pass: 'REDACTED',
                login: { passphrase: 'REDACTED', private_key: 'REDACTED' },
                callback: 'https://o.test/?token=REDACTED',
            })}`,
        );
        // What the validator wrote, for a caller that reads it on purpose.
        const { issues } = rejected.cause as { issues: { message: string }[] };
        expect(issues[0]!.message).toContain(secret('body'));
    });
});

describe('a message that repeats a value of the call bare', () => {
    const failing =
        (message: string): Adapter =>
        async () => {
            throw new Error(message);
        };
    const S = 'k y!té-99';
    const spellings = [S, enc(S), String(new URLSearchParams({ S })).slice(2)];

    test('an API key reads the same from a query as from a header', async () => {
        for (const where of ['query', 'header'] as const) {
            const call = stitch({
                url: 'https://api.test/x?page=2024',
                auth: apiKey({ in: where, name: 'appid', secret: S }),
                adapter: failing(`bad key ${spellings.join(' ')} on page 2024`),
            });
            expect((await call.safe()).error?.message).toBe(
                'bad key REDACTED REDACTED REDACTED on page 2024',
            );
        }
    });

    test('a GraphQL server that quotes the key of the URL', async () => {
        const call = graphql({
            url: 'https://api.test/graphql',
            document: '{ a }',
            auth: apiKey({ in: 'query', name: 'appid', secret: S }),
            adapter: answer(200, { errors: [{ message: `no key ${S}` }] }),
        });
        expect((await call.safe()).error?.message).toBe(
            'GraphQL: no key REDACTED',
        );
    });

    test('a password in the URL or in a Basic header, and not the user name', async () => {
        const inUrl = stitch({
            url: 'https://admin:pw%40word@api.test/x',
            adapter: failing('admin refused with pw@word'),
        });
        expect((await inUrl.safe()).error?.message).toBe(
            'admin refused with REDACTED',
        );
        const inHeader = stitch({
            url: 'https://api.test/x',
            auth: basic({ user: 'admin', pass: S }),
            adapter: failing(`login refused for admin:${S}`),
        });
        expect((await inHeader.safe()).error?.message).toBe(
            'login refused for admin:REDACTED',
        );
    });

    test('a user name with no password beside it is the credential', async () => {
        const call = stitch({
            url: 'https://api.test/x',
            auth: basic({ user: 'sk-live-77', pass: '' }),
            adapter: failing('unknown account sk-live-77'),
        });
        expect((await call.safe()).error?.message).toBe(
            'unknown account REDACTED',
        );
    });

    test('a body field that throws when it is read does not replace the failure', async () => {
        const body = {
            get lazy(): string {
                throw new Error('not loaded');
            },
            password: 'hunter22',
        };
        const call = stitch({
            url: 'https://api.test/x',
            method: 'POST',
            adapter: failing('refused hunter22'),
        });
        expect((await call.safe({ body })).error?.message).toBe(
            'refused REDACTED',
        );
    });

    test('a long text body costs little to look through', async () => {
        const call = stitch({
            url: 'https://api.test/x',
            method: 'POST',
            adapter: failing('refused'),
        });
        const body = 'plain words, '.repeat(400_000);
        const from = process.cpuUsage();
        expect((await call.safe({ body })).error?.message).toBe('refused');
        expect(process.cpuUsage(from).user / 1000).toBeLessThan(500);
    });
});

describe('the message of a rejected input', () => {
    // `quote` is the schema author's text, given the value.
    const reject = (
        value: unknown,
        quote: (value: never) => string,
        path: string[] = [],
    ): Stitch =>
        stitch({
            url: 'https://api.test/x',
            method: 'POST',
            input: {
                body: asValidator({
                    '~standard': {
                        version: 1,
                        vendor: 'test',
                        validate: () => ({
                            issues: [{ message: quote(value as never), path }],
                        }),
                    },
                }),
            },
            adapter: answer(200, {}),
        });
    const messageOf = async (
        value: unknown,
        quote: (value: never) => string,
        path?: string[],
    ): Promise<string | undefined> =>
        (await reject(value, quote, path).safe({ body: value })).error?.message;

    test('tells the caller which field and why', async () => {
        const quote = (v: { plan: string }): string =>
            `use "free" or "team", not "${v.plan}"`;
        const body = { plan: 'gold', items: [] };
        const text = 'invalid body: plan: use "free" or "team", not "gold"';
        expect(await messageOf(body, quote, ['plan'])).toBe(text);
        // A model corrects its next call by it.
        const res = (await createMcpServer({
            order: reject(body, quote, ['plan']),
        }).handle({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
                name: 'run_stitch',
                arguments: { name: 'order', input: { body } },
            },
        })) as JsonRpcMessage;
        expect(res.result).toMatchObject({
            content: [{ type: 'text', text }],
        });
    });

    test.each<[string, unknown, (value: never) => string, string]>([
        [
            'a string under a secret name',
            { password: 'hunter22' },
            (v: { password: string }) => `"${v.password}" is too weak`,
            '"REDACTED" is too weak',
        ],
        [
            'a string that JSON escapes',
            { password: 'a"b\nc' },
            (v: object) => `got ${JSON.stringify(v)}`,
            'got {"password":"REDACTED"}',
        ],
        [
            'a number that is the secret',
            { pin: 482913, token: 771204 },
            (v: object) => `got ${JSON.stringify(v)}`,
            'got {"pin":REDACTED,"token":REDACTED}',
        ],
        [
            'a string under a secret parent',
            { credentials: { user: 'svc-acct', value: ['s3cr3t'] } },
            (v: object) => `got ${JSON.stringify(v)}`,
            'got {"credentials":{"user":"REDACTED","value":["REDACTED"]}}',
        ],
        [
            'a body sent as JSON text',
            '{"password":"hunter22"}',
            (v: string) => `got ${v}`,
            'got {"password":"REDACTED"}',
        ],
        [
            'a body sent as form text',
            'user=ada&password=hunter22',
            (v: string) => `got ${v}`,
            'got user=ada&password=REDACTED',
        ],
        [
            'counts, codes and ordinary fields, which stay',
            { max_tokens: 4096, tokenCount: 1250, code: 'E-1001', name: 'Ada' },
            (v: object) => `got ${JSON.stringify(v)}`,
            'got {"max_tokens":4096,"tokenCount":1250,"code":"E-1001","name":"Ada"}',
        ],
        [
            'a value under four characters, which stays',
            { pin: 'abc' },
            (v: { pin: string }) => `"${v.pin}" is not a number`,
            '"abc" is not a number',
        ],
    ])('%s', async (_name, value, quote, text) => {
        expect(await messageOf(value, quote)).toBe(`invalid body: ${text}`);
    });

    test('a body that holds itself, or bytes, keeps the message', async () => {
        const loop: Record<string, unknown> = {};
        loop['password'] = 'hunter22';
        loop['self'] = loop;
        // Before and after the field that closes the loop.
        loop['token'] = 'hunter33';
        expect(
            await messageOf(
                loop,
                (v: Record<string, string>) =>
                    `${v['password']} ${v['token']} refused`,
            ),
        ).toBe('invalid body: REDACTED REDACTED refused');
        const from = process.cpuUsage();
        expect(
            await messageOf(new Uint8Array(2_000_000), () => 'no bytes'),
        ).toBe('invalid body: no bytes');
        expect(process.cpuUsage(from).user / 1000).toBeLessThan(500);
    });
});
