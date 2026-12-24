// `stitch serve`'s run of the shared host table (support/host-parity.ts), on a real socket, plus the
// one part of the wire that is its own: the SSE dialect that forwards every engine event.
import { stitch } from '../src';
import type { Stitch, StitchEvent } from '../src';
import type { StitchErrorLike } from '../src/http-error';
import { type StitchRegistry } from '../src/registry';
import { createServeHandler } from '../src/serve';
import { stubStitch } from '../src/test-stub';
import {
    GENERIC_500,
    PASSED_THROUGH,
    describeGone,
    describeRelease,
    readReply,
    replyOf,
    visitGoneNode,
    visitNode,
} from './support/host-parity';

const visit = (
    registry: StitchRegistry,
    path = '/stitch/run',
    init: RequestInit = {},
) =>
    visitNode(
        createServeHandler(registry),
        { method: 'POST', body: '{}', ...init },
        path,
    );

const stub = (...events: StitchEvent[]) =>
    stubStitch(null, { events: () => events });

const result = (data: unknown): StitchEvent => ({
    type: 'result',
    data,
    status: 200,
    attempts: 1,
    at: 0,
});

describe('host parity: a failed stitch', () => {
    test.each(PASSED_THROUGH)('$name', async (row) => {
        const { status, retryAfter } = row.error as StitchErrorLike;
        const run = stub({
            type: 'error',
            name: row.error.name,
            message: row.error.message,
            attempts: 1,
            at: 0,
            ...(status === undefined ? {} : { status }),
            ...(retryAfter === undefined ? {} : { retryAfter }),
        });
        const { response } = await visit({ run });
        expect(await readReply(response)).toEqual(replyOf(row));
    });

    test('any other throw is the generic 500', async () => {
        const run = stubStitch(null, {
            events: () => {
                throw new Error('ENOTFOUND payments.internal.corp');
            },
        });
        const { response } = await visit({ run });
        expect(await readReply(response)).toEqual(replyOf(GENERIC_500));
    });
});

describe('the requests `serve` refuses itself answer in the same shape', () => {
    const run = stub(result(1));
    const refusals: [string, string, RequestInit, number, string][] = [
        ['an unknown path', '/nope', {}, 404, 'Not Found'],
        [
            'an unknown stitch',
            '/stitch/nope',
            {},
            404,
            'unknown stitch "nope". Available: run',
        ],
        [
            'another method',
            '/stitch/run',
            { method: 'PUT' },
            405,
            'Method Not Allowed',
        ],
        [
            'a body that is not JSON',
            '/stitch/run',
            { body: '{ nope' },
            400,
            'invalid JSON body',
        ],
        [
            'a name it cannot decode',
            '/stitch/%E0%A4%A',
            {},
            400,
            'malformed request path',
        ],
        ...['[1]', '"q"', '7', 'true'].map(
            (body): [string, string, RequestInit, number, string] => [
                `the JSON body ${body}`,
                '/stitch/run',
                { body },
                400,
                'request body must be a JSON object',
            ],
        ),
    ];
    test.each(refusals)('%s', async (_what, path, init, status, message) => {
        const { response } = await visit({ run }, path, init);
        expect(await readReply(response)).toEqual(replyOf({ status, message }));
    });

    test.each(['', ' ', 'null'])('the body %j is no input', async (body) => {
        const seen = vi.fn();
        const echo = {
            stream: (input: object) => {
                seen(Object.keys(input));
                return run.stream();
            },
        } as unknown as Stitch;
        const { response } = await visit({ run: echo }, '/stitch/run', {
            body,
        });
        expect(response.status).toBe(200);
        expect(seen).toHaveBeenCalledWith(['signal']);
    });

    test('a URL it cannot parse is a 400, and the handler resolves', async () => {
        const handler = createServeHandler({ run });
        const { response } = await visitNode((req, res) => {
            req.url = '//';
            return handler(req, res);
        });
        expect(await readReply(response)).toEqual(
            replyOf({
                status: 400,
                message: 'malformed request path',
            }),
        );
    });
});

describe('a result is serialised before the reply starts', () => {
    const big = { id: 9007199254740993n, rows: [{ n: 1n }] };

    test('a BigInt anywhere in it is a decimal string', async () => {
        const { response } = await visit({ run: stub(result(big)) });
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(
            '{"id":"9007199254740993","rows":[{"n":"1"}]}',
        );
    });

    test('and in an SSE frame too', async () => {
        const { response } = await visit(
            { run: stub(result(big)) },
            '/stitch/run?stream=1',
        );
        expect(await response.text()).toContain(
            '"data":{"id":"9007199254740993","rows":[{"n":"1"}]}',
        );
    });

    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    test.each([
        ['a circular structure', circular],
        ['a function', () => 1],
    ])('%s answers the generic 500', async (_what, value) => {
        const { response } = await visit({ run: stub(result(value)) });
        expect(await readReply(response)).toEqual(replyOf(GENERIC_500));
    });

    test('no value at all is `null`', async () => {
        const { response } = await visit({ run: stub(result(undefined)) });
        expect(await response.text()).toBe('null');
    });
});

// GOLDEN (#868): `serve` keeps its own SSE dialect, one frame per engine event named after its
// `type`. New event types may be added; a frame that is already here changes only as a wire change.
describe('the `serve` SSE dialect', () => {
    const EVENTS: StitchEvent[] = [
        {
            type: 'start',
            name: 'chat',
            method: 'POST',
            url: 'https://api.example.test/v1/chat',
            input: {},
            at: 0,
        },
        { type: 'progress', phase: 'request', attempt: 1, at: 1 },
        { type: 'delta', chunk: 'two\nlines', at: 2 },
        result({ id: 1n }),
        { type: 'done', ok: true, elapsed: 3, attempts: 1, at: 3 },
    ];

    test('a run that succeeds, then one that throws, write the golden bytes', async () => {
        vi.useFakeTimers({ now: 0, toFake: ['Date'] });
        try {
            const run = stub(...EVENTS);
            const broken = {
                ...run,
                stream: async function* () {
                    await Promise.resolve();
                    yield EVENTS[2];
                    throw new Error('ENOTFOUND payments.internal.corp');
                },
            };
            const registry = { run, broken } as unknown as StitchRegistry;
            const ok = await visit(registry, '/stitch/run?stream=1');
            const bad = await visit(registry, '/stitch/broken?stream=1');
            await expect(
                `${await ok.response.text()}--- broken ---\n${await bad.response.text()}`,
            ).toMatchFileSnapshot('./__golden__/serve-sse.txt');
            expect(ok.response.headers.get('content-type')).toBe(
                'text/event-stream',
            );
            expect(ok.response.headers.get('cache-control')).toBe(
                'no-cache, no-transform',
            );
        } finally {
            vi.useRealTimers();
        }
    });
});

describeRelease((run) => visit({ run }, '/stitch/run?stream=1'));

describeGone((source) =>
    visitGoneNode(
        createServeHandler({
            run: { stream: () => source } as unknown as Stitch,
        }),
        { method: 'POST', body: '{}' },
        '/stitch/run',
    ),
);

test('a stitch bound with `.with()` streams, and is released, like its root', async () => {
    let signal: AbortSignal | undefined;
    const bound = stitch({
        url: 'https://api.example.test/{id}',
        adapter: (req) => {
            signal = req.signal;
            return new Promise(() => undefined);
        },
    }).with({ params: { id: 1 } });
    const { leave } = await visit({ run: bound }, '/stitch/run?stream=1');
    await vi.waitFor(() => {
        expect(signal).toBeDefined();
    });
    await leave();
    await vi.waitFor(() => {
        expect(signal?.aborted).toBe(true);
    });
});
