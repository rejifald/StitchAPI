// One table for every HTTP host. `@stitchapi/{elysia,express,fastify,hono,nest,next}` and
// `stitch serve` each run it from their own `host-parity.spec.ts`, so a host that answers a failure,
// frames a stream or lets go of an upstream differently from the others fails its own suite.
import { RateLimitError, StitchError } from '../../src';
import type { Stitch, StitchEvent, StitchEventSource } from '../../src';
import type { StitchErrorOptions } from '../../src/http-error';
import { sse } from '../../src/sse';
import type { SseEmitOptions } from '../../src/sse-emit';

import {
    type IncomingMessage,
    type ServerResponse,
    createServer,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, test, vi } from 'vitest';

// ---- the failure reply ------------------------------------------------------

const JSON_TYPE = 'application/json; charset=utf-8';

const failed = (status: number): StitchError =>
    new StitchError(`HTTP ${status} from payments.internal.corp`, { status });

const limited = (retryAfter: number): RateLimitError =>
    new RateLimitError({
        status: 429,
        retryAfter,
        response: { status: 429, headers: {}, body: null },
        message: 'quota exceeded for tenant acme',
    });

const passThrough: StitchErrorOptions = { status: (e) => e.status ?? 502 };

export interface FailureRow {
    name: string;
    error: StitchError;
    options?: StitchErrorOptions;
    status: number;
    message: string;
    retryAfter?: string;
}

/** The rows `serve` answers too: it passes an upstream's error status through. */
export const PASSED_THROUGH: FailureRow[] = [
    {
        name: 'a 401 passed through',
        error: failed(401),
        options: passThrough,
        status: 401,
        message: 'Unauthorized',
    },
    {
        name: 'a 404 passed through',
        error: failed(404),
        options: passThrough,
        status: 404,
        message: 'Not Found',
    },
    {
        name: 'a 429 that says when to retry',
        error: limited(1500),
        options: passThrough,
        status: 429,
        message: 'Too Many Requests',
        retryAfter: '2',
    },
];

const MAPPED: FailureRow[] = [
    ...PASSED_THROUGH,
    {
        name: 'a 401 with no options',
        error: failed(401),
        status: 502,
        message: 'Bad Gateway',
    },
    {
        name: 'a rate limit with no options keeps its Retry-After',
        error: limited(30_000),
        status: 502,
        message: 'Bad Gateway',
        retryAfter: '30',
    },
    {
        name: 'a 401 with `disclose`',
        error: failed(401),
        options: { disclose: true },
        status: 502,
        message: 'HTTP 401 from payments.internal.corp',
    },
];

/** What a client reads of a reply. */
export const readReply = async (res: Response): Promise<unknown> => ({
    status: res.status,
    type: res.headers.get('content-type'),
    retryAfter: res.headers.get('retry-after'),
    body: await res.text(),
});

/** The shared shape for `want`, as {@link readReply} gives it. */
export const replyOf = ({
    status,
    message,
    retryAfter = null,
}: {
    status: number;
    message: string;
    retryAfter?: string | null;
}): unknown => ({
    status,
    type: JSON_TYPE,
    retryAfter,
    body: JSON.stringify({ error: { status, message } }),
});

export const GENERIC_500 = { status: 500, message: 'Internal Server Error' };

/** Run the failure table: `answer` throws `err` inside the host's handler and returns the reply. */
export function describeFailureParity(
    answer: (err: Error, options?: StitchErrorOptions) => Promise<Response>,
): void {
    describe('host parity: a failed stitch', () => {
        test.each(MAPPED)('$name', async (row) => {
            const reply = await answer(row.error, row.options);
            expect(await readReply(reply)).toEqual(replyOf(row));
        });
    });
}

// ---- the SSE bytes ----------------------------------------------------------

const at = 0;
const delta = (chunk: unknown): StitchEvent => ({ type: 'delta', chunk, at });
const errorEvent: StitchEvent = {
    type: 'error',
    name: 'StitchError',
    message: 'getaddrinfo ENOTFOUND payments.internal.corp',
    status: 401,
    attempts: 1,
    at,
};
const doneEvent: StitchEvent = {
    type: 'done',
    ok: true,
    elapsed: 1,
    attempts: 1,
    at,
};

async function* play(
    steps: readonly (StitchEvent | Error)[],
): AsyncGenerator<StitchEvent, void> {
    for (const step of steps) {
        await Promise.resolve();
        if (step instanceof Error) throw step;
        yield step;
    }
}

const DONE = 'event: done\ndata: {}\n\n';
const GATEWAY =
    'event: stitch-error\ndata: {"status":502,"message":"Bad Gateway"}\n\n';
const INTERNAL =
    'event: stitch-error\ndata: {"status":500,"message":"Internal Server Error"}\n\n';

interface SseRow {
    name: string;
    steps: (StitchEvent | Error)[];
    options?: SseEmitOptions;
    body: string;
}

const FRAMES: SseRow[] = [
    {
        name: 'a run that succeeds ends with a `done` frame',
        steps: [
            delta('hello'),
            delta({ n: 1 }),
            delta('two\nlines'),
            doneEvent,
        ],
        body: `data: hello\n\ndata: {"n":1}\n\ndata: two\ndata: lines\n\n${DONE}`,
    },
    {
        name: '`done: false` leaves the `done` frame out',
        steps: [delta('hello'), doneEvent],
        options: { done: false },
        body: 'data: hello\n\n',
    },
    {
        name: 'an `error` event becomes a `stitch-error` frame and stops the stream',
        steps: [delta('hello'), errorEvent, delta('unreachable')],
        body: `data: hello\n\n${GATEWAY}`,
    },
    {
        name: 'a stitch failure thrown mid-stream reads the same',
        steps: [delta('hello'), failed(503)],
        body: `data: hello\n\n${GATEWAY}`,
    },
    {
        name: 'any other throw mid-stream is a 500',
        steps: [delta('hello'), new Error('ENOTFOUND payments.internal.corp')],
        body: `data: hello\n\n${INTERNAL}`,
    },
    {
        name: '`error.event` and `error.data` still override the frame',
        steps: [errorEvent],
        options: {
            error: { event: 'failure', data: (e) => ({ code: e.status }) },
        },
        body: 'event: failure\ndata: {"code":401}\n\n',
    },
    {
        name: '`delta.data` may return an object',
        steps: [delta({ text: 'hi', id: 7n })],
        options: { delta: { data: (c) => ({ wrapped: c }) } },
        body: `data: {"wrapped":{"text":"hi","id":"7"}}\n\n${DONE}`,
    },
    {
        name: 'every line ending in the data starts a new `data:` line',
        steps: [delta('a\r\nb\rc')],
        body: `data: a\ndata: b\ndata: c\n\n${DONE}`,
    },
    {
        name: '`event`, `id` and `retry` lines come before the data',
        steps: [delta('a'), delta('b')],
        options: {
            delta: { event: 'token', id: (_c, i) => `t-${i}` },
            retry: '3s',
        },
        body: `event: token\nid: t-0\nretry: 3000\ndata: a\n\nevent: token\nid: t-1\ndata: b\n\n${DONE}`,
    },
    {
        name: 'a line break in `delta.event` ends the stream as a failure',
        steps: [delta('a'), delta('b\nc')],
        options: { delta: { event: String } },
        body: `event: a\ndata: a\n\n${INTERNAL}`,
    },
    {
        name: 'a carriage return in `delta.id` ends the stream as a failure',
        steps: [delta('a'), delta('b\rc')],
        options: { delta: { id: String } },
        body: `id: a\ndata: a\n\n${INTERNAL}`,
    },
    {
        name: 'a line break in `error.event` falls back to the default frame',
        steps: [errorEvent],
        options: { error: { event: 'a\nb' } },
        body: GATEWAY,
    },
];

/** One streamed response, and the client walking away from it. */
export interface SseVisit {
    response: Response;
    leave: () => void | Promise<void>;
}

/** What every host answers a stream with; Nest writes its own (`headers: false`). */
export function describeSseParity(
    visit: (
        source: StitchEventSource,
        options?: SseEmitOptions,
    ) => Promise<SseVisit>,
    { headers = true }: { headers?: boolean } = {},
): void {
    describe('host parity: the SSE bytes', () => {
        test.each(FRAMES)('$name', async ({ steps, options, body }) => {
            const { response } = await visit(play(steps), options);
            expect(await response.text()).toBe(body);
        });

        test('the line-break error names the field, server-side', async () => {
            const observe = vi.fn();
            const { response } = await visit(play([delta('a\nb')]), {
                delta: { event: String },
                error: { observe },
            });
            await response.text();
            expect(observe).toHaveBeenCalledTimes(1);
            expect(String(observe.mock.calls[0]?.[0])).toMatch(
                /`event`.*line break/,
            );
        });

        test.runIf(headers)('the response headers', async () => {
            const { response } = await visit(play([delta('a')]));
            await response.text();
            expect(response.status).toBe(200);
            expect(response.headers.get('content-type')).toBe(
                'text/event-stream',
            );
            expect(response.headers.get('cache-control')).toBe(
                'no-cache, no-transform',
            );
            expect(response.headers.get('connection')).toBe('keep-alive');
        });
    });

    describeRelease((chat) => visit(chat.stream()));
}

// ---- letting go of an idle upstream -----------------------------------------

/**
 * A client leaves while the upstream is silent. `return()` on the stitch's generator waits behind the
 * pending `next()`, so only aborting the run itself reaches the request.
 */
export function describeRelease(
    visit: (chat: Stitch) => Promise<SseVisit>,
): void {
    describe('host parity: a client that leaves an idle stream', () => {
        const idle = (firstToken: boolean) => {
            const seen: { signal?: AbortSignal } = {};
            const chat = sse({
                url: 'https://llm.example.test/chat',
                adapter: (req) => {
                    if (req.signal) seen.signal = req.signal;
                    if (!firstToken)
                        return new Promise((_, reject) => {
                            req.signal?.addEventListener('abort', () => {
                                reject(new Error('aborted'));
                            });
                        });
                    return Promise.resolve({
                        status: 200,
                        headers: {},
                        // One token, then silence: the body never ends on its own.
                        body: new ReadableStream<Uint8Array>({
                            start(controller) {
                                controller.enqueue(
                                    new TextEncoder().encode('data: tok\n\n'),
                                );
                            },
                        }),
                    });
                },
            }) as unknown as Stitch;
            return { chat, seen };
        };

        test.each([
            ['before the first token', false],
            ['between two tokens', true],
        ])('aborts the stitch %s', async (_when, firstToken) => {
            const { chat, seen } = idle(firstToken);
            const { response, leave } = await visit(chat);
            const reader = response.body?.getReader();
            const read = reader?.read().catch(() => undefined);
            if (firstToken) await read;
            await vi.waitFor(() => {
                expect(seen.signal).toBeDefined();
            });
            expect(seen.signal?.aborted).toBe(false);

            reader?.releaseLock();
            await leave();
            await vi.waitFor(() => {
                expect(seen.signal?.aborted).toBe(true);
            });
        });
    });
}

// ---- a client that has already left ------------------------------------------

/**
 * The client leaves before the route opens the stream (an `await` in the handler, a slow guard), so
 * no event announces it any more. `visitGone` drives the host to that point and through it.
 */
export function describeGone(
    visitGone: (source: StitchEventSource) => Promise<unknown>,
): void {
    test('host parity: a client that has already left never starts the stitch', async () => {
        const adapter = vi.fn(() =>
            Promise.reject(new Error('the stitch ran for nobody')),
        );
        const chat = sse({
            url: 'https://llm.example.test/chat',
            adapter,
        }) as unknown as Stitch;
        await visitGone(chat.stream());
        // Long enough for a run that did start to reach its adapter.
        await new Promise((r) => setTimeout(r, 20));
        expect(adapter).not.toHaveBeenCalled();
    });
}

/** Hand a Node handler a request whose client is already gone; resolves once the handler has. */
export async function visitGoneNode(
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>,
    init: RequestInit = {},
    path = '/',
): Promise<void> {
    const ctrl = new AbortController();
    const server = createServer();
    const handled = new Promise<unknown>((resolve) => {
        server.once('request', (req, res) => {
            res.once('close', () => {
                resolve(handler(req, res));
            });
            ctrl.abort();
        });
    });
    await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    await fetch(`http://127.0.0.1:${port}${path}`, {
        ...init,
        signal: ctrl.signal,
    }).catch(() => undefined);
    await handled;
    server.close();
}

// ---- drivers ----------------------------------------------------------------

/** Visit a Web `Response` a host returned; leaving cancels its body. */
export const visitResponse = (response: Response): SseVisit => ({
    response,
    leave: async () => {
        await response.body?.cancel();
    },
});

/** Fetch once from a Node handler on a real socket; leaving aborts the request. */
export async function visitNode(
    handler: (req: IncomingMessage, res: ServerResponse) => unknown,
    init: RequestInit = {},
    path = '/',
): Promise<SseVisit> {
    const server = createServer((req, res) => {
        void handler(req, res);
    });
    await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    const ctrl = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        ...init,
        signal: ctrl.signal,
    });
    // Stops accepting now; the open connection is let go once this visit ends.
    server.close();
    return {
        response,
        leave: () => {
            ctrl.abort();
        },
    };
}
