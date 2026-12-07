// GOLDEN (#854): the serialized outputs a consumer parses, pinned byte for byte. A dashboard, an
// agent, a log pipeline or a second process reads these as text, so a renamed key, a reordered key,
// a dropped field or a changed default is a break for that reader even when every type still
// compiles. Each golden is a file under test/__golden__/ compared EXACTLY (`toMatchFileSnapshot` on a
// string): a byte change fails.
//
// Updating one is a deliberate act: `pnpm --filter stitchapi exec vitest run
// test/golden-serialized.spec.ts -u`, then review the file diff like an API-report diff. A field
// removed or renamed there needs a `type!:` commit and a BREAKING CHANGE CHANGELOG entry
// (CONTRIBUTING.md § API reports). The formats of the JSONL record (#874) and the MCP payloads
// (#864) are still being decided; their goldens are expected to change when those land.
//
// Every input is fixed: hand-built events, a fixed in-house adapter (no network), a frozen `Date`,
// hand-built spans. One value is masked: the package version in the OTLP scope, so a release bump
// does not rewrite a golden.
import { RateLimitError, StitchError, fileSink, stitch } from '../src';
import type { Adapter, StitchEvent } from '../src';
import { createMcpServer } from '../src/mcp';
import type { JsonRpcMessage } from '../src/mcp';
import { otlp } from '../src/otlp';
import type { OtelSpan } from '../src/otlp';

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const GOLDEN = './__golden__';
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

// A fixed in-house adapter: the body and status it is built with, every call.
const fixed =
    (status: number, body: unknown): Adapter =>
    () =>
        Promise.resolve({
            status,
            headers: { 'content-type': 'application/json' },
            body,
        });

describe('__config JSON (CONTRACT.md P0)', () => {
    test('a representative config serializes in authoring order, secrets scrubbed', async () => {
        const getUser = stitch({
            name: 'getUser',
            baseUrl: 'https://user:pass@api.example.test',
            path: '/users/{id}?sig=abc',
            method: 'GET',
            headers: {
                accept: 'application/json',
                authorization: 'Bearer t0k',
            },
            timeout: '5s',
            retry: { attempts: 3 },
            throttle: '10/s',
            cache: '1m',
            pick: 'data',
            trace: false,
        });
        await expect(json(getUser.__config)).toMatchFileSnapshot(
            `${GOLDEN}/config.json`,
        );
    });

    test('`timeout: 5000` and `timeout: "5s"` serialize as written, not as one form', async () => {
        const ms = stitch({
            url: 'https://api.example.test/a',
            timeout: 5000,
            trace: false,
        });
        const text = stitch({
            url: 'https://api.example.test/a',
            timeout: '5s',
            trace: false,
        });
        await expect(
            json({ ms: ms.__config, text: text.__config }),
        ).toMatchFileSnapshot(`${GOLDEN}/config-timeout-forms.json`);
    });

    test('`kind` is always present: the surface id, `http` for a plain stitch', () => {
        const plain = stitch({
            url: 'https://api.example.test/a',
            trace: false,
        });
        expect(plain.__config.kind).toBe('http');
        expect(Object.keys(plain.__config)).toContain('kind');
    });
});

describe('StitchError JSON', () => {
    test('each error class serializes to its fixed JSON view', async () => {
        const errors = {
            stitchError: new StitchError(
                'HTTP 404 from https://api.example.test/users/7?token=s3cr3t',
                {
                    status: 404,
                    attempts: 2,
                    body: { secret: 'never in JSON' },
                    url: 'https://u:p@api.example.test/users/7?token=s3cr3t',
                    cause: new Error('never in JSON'),
                },
            ),
            transport: new StitchError('fetch failed', { attempts: 1 }),
            rateLimit: new RateLimitError({
                status: 429,
                retryAfter: 1500,
                attempts: 3,
                response: {
                    status: 429,
                    headers: { 'set-cookie': 'never in JSON' },
                    body: 'slow down',
                },
            }),
        };
        await expect(json(errors)).toMatchFileSnapshot(
            `${GOLDEN}/stitch-error.json`,
        );
    });
});

describe('RunReport JSON (.report())', () => {
    // The engine times a run with `Date.now()`, so freezing `Date` makes `timing.elapsed` exact.
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    test('a successful and a failed run serialize to fixed JSON', async () => {
        const ok = stitch({
            name: 'getUser',
            url: 'https://api.example.test/users/7',
            adapter: fixed(200, { data: { id: 7, name: 'Ada' } }),
            pick: 'data',
            trace: false,
        });
        const missing = stitch({
            name: 'getMissing',
            url: 'https://api.example.test/users/0',
            adapter: fixed(404, { error: 'not found' }),
            trace: false,
        });
        const reports = {
            ok: await ok.report(),
            failed: await missing.report(),
        };
        await expect(json(reports)).toMatchFileSnapshot(
            `${GOLDEN}/run-report.json`,
        );
    });
});

describe('JSONL trace record — one per event type', () => {
    test('the file sink writes one fixed line per event type', async () => {
        const events: StitchEvent[] = [
            {
                type: 'start',
                name: 'getUser',
                method: 'GET',
                url: 'https://u:p@api.example.test/users/7?token=s3cr3t&page=2',
                input: {
                    params: { id: 7 },
                    query: { page: 2, api_key: 'k3y' },
                    headers: {
                        authorization: 'Bearer t0k',
                        accept: 'application/json',
                    },
                    body: { password: 'hunter2', note: 'kept' },
                },
                surface: 'http',
                transport: 'http',
                template: '/users/{id}',
                at: 1000,
                spanId: '00f067aa0ba902b7',
                traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
            },
            {
                type: 'progress',
                phase: 'retry',
                attempt: 2,
                detail: 'HTTP 503',
                waited: 200,
                status: 503,
                errorType: '503',
                spanId: 'b7ad6b7169203331',
                parentSpanId: '00f067aa0ba902b7',
                at: 1200,
            },
            {
                type: 'info',
                topic: 'throttle.per-process',
                detail: 'rate: the store has no reserve or increment',
                at: 1201,
            },
            {
                type: 'drift',
                finding: {
                    level: 'warn',
                    path: 'data.email',
                    change: 'invalid',
                    detail: 'expected string',
                    sample: 'undefined',
                },
                at: 1300,
            },
            { type: 'delta', chunk: { text: 'hel' }, at: 1301 },
            {
                type: 'result',
                data: { id: 7, access_token: 'tok' },
                status: 200,
                attempts: 2,
                at: 1400,
            },
            {
                type: 'error',
                name: 'RateLimitError',
                message: 'HTTP 429',
                errorType: '429',
                status: 429,
                retryAfter: 1500,
                attempts: 3,
                at: 1500,
            },
            { type: 'done', ok: false, elapsed: 500, attempts: 3, at: 1500 },
        ];
        const dir = mkdtempSync(join(tmpdir(), 'stitch-golden-'));
        try {
            const path = join(dir, 'run.jsonl');
            const sink = fileSink(path);
            for (const event of events) sink.handle(event, { name: 'getUser' });
            await sink.flush?.();
            await expect(readFileSync(path, 'utf8')).toMatchFileSnapshot(
                `${GOLDEN}/trace-record.jsonl`,
            );
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('OTLP/JSON body', () => {
    test('a fixed span tree and resource encode to fixed OTLP/JSON', async () => {
        const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
        const spans: OtelSpan[] = [
            {
                name: 'getUser',
                kind: 'INTERNAL',
                traceId,
                spanId: '00f067aa0ba902b7',
                startUnixMs: 1000,
                endUnixMs: 1500,
                attributes: { 'stitch.name': 'getUser', 'stitch.attempts': 2 },
                status: { code: 'ERROR', message: 'HTTP 429' },
                events: [
                    {
                        name: 'stitch.drift',
                        timeUnixMs: 1300,
                        attributes: { 'stitch.drift.path': 'data.email' },
                    },
                ],
            },
            {
                name: 'GET /users/{id}',
                kind: 'CLIENT',
                traceId,
                spanId: 'b7ad6b7169203331',
                parentSpanId: '00f067aa0ba902b7',
                startUnixMs: 1001,
                endUnixMs: 1199,
                attributes: {
                    'http.request.method': 'GET',
                    'http.response.status_code': 503,
                    'url.full': 'https://api.example.test/users/7',
                    'stitch.tags': ['a', 'b'],
                    'stitch.ratio': 0.5,
                    'stitch.cached': false,
                },
                status: { code: 'ERROR' },
                events: [],
            },
        ];
        const body = otlp.json(spans, {
            'service.name': 'golden',
            'telemetry.sdk.version': '0.0.0-golden',
        });
        const version = (
            JSON.parse(readFileSync('package.json', 'utf8')) as {
                version: string;
            }
        ).version;
        await expect(
            json(body).replaceAll(`"${version}"`, '"<version>"'),
        ).toMatchFileSnapshot(`${GOLDEN}/otlp.json`);
    });
});

describe('MCP payloads', () => {
    const req = (method: string, params?: unknown): JsonRpcMessage => ({
        jsonrpc: '2.0',
        id: 1,
        method,
        params,
    });
    const server = createMcpServer(
        {
            getUser: stitch({
                name: 'getUser',
                baseUrl: 'https://api.example.test',
                path: '/users/{id}?sig=s3cr3t',
                method: 'GET',
                retry: { attempts: 3 },
                adapter: fixed(200, {}),
                trace: false,
            }),
            createNote: stitch({
                baseUrl: 'https://api.example.test',
                path: '/notes',
                method: 'POST',
                adapter: fixed(201, {}),
                trace: false,
            }),
        },
        { name: 'golden', version: '0.0.0-golden' },
    );

    test('tools/list', async () => {
        await expect(
            json(await server.handle(req('tools/list'))),
        ).toMatchFileSnapshot(`${GOLDEN}/mcp-tools-list.json`);
    });

    test('describe_stitch', async () => {
        await expect(
            json(
                await server.handle(
                    req('tools/call', {
                        name: 'describe_stitch',
                        arguments: { name: 'getUser' },
                    }),
                ),
            ),
        ).toMatchFileSnapshot(`${GOLDEN}/mcp-describe-stitch.json`);
    });
});
