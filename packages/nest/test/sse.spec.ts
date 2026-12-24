import { streamStitchSse } from '../src';
import type { MessageEventLike } from '../src';

import type { StitchEvent } from 'stitchapi';
import { describe, expect, it } from 'vitest';

// Subscribe and collect messages until the observable terminates.
const collect = (
    obs: ReturnType<typeof streamStitchSse>,
): Promise<{ messages: MessageEventLike[]; error?: Error }> =>
    new Promise((resolve) => {
        const messages: MessageEventLike[] = [];
        obs.subscribe({
            next: (m) => messages.push(m),
            error: (error: Error) => resolve({ messages, error }),
            complete: () => resolve({ messages }),
        });
    });

const dataOf = (messages: MessageEventLike[]): unknown[] =>
    messages.map((m) => m.data);

async function* events(
    ...evs: StitchEvent[]
): AsyncGenerator<StitchEvent, void> {
    for (const e of evs) yield e;
}

describe('streamStitchSse', () => {
    it('forwards delta chunks as messages and completes at stream end', async () => {
        const { messages, error } = await collect(
            streamStitchSse(
                events(
                    {
                        type: 'start',
                        name: 'x',
                        method: 'GET',
                        url: 'u',
                        input: {},
                        at: 0,
                    },
                    { type: 'delta', chunk: 'a', at: 0 },
                    { type: 'delta', chunk: 'b', at: 0 },
                    { type: 'done', ok: true, elapsed: 1, attempts: 1, at: 0 },
                ),
            ),
        );
        expect(error).toBeUndefined();
        expect(dataOf(messages)).toEqual(['a', 'b', '{}']); // control events not forwarded
    });

    it('accepts a { stream() } source (the core StitchEventSource intake)', async () => {
        const source = {
            stream: () => events({ type: 'delta', chunk: 'a', at: 0 }),
        };
        const { messages, error } = await collect(streamStitchSse(source));
        expect(error).toBeUndefined();
        expect(dataOf(messages)).toEqual(['a', '{}']);
    });

    it('by default an error event becomes a generic stitch-error message, withholding the raw upstream message', async () => {
        const { messages, error } = await collect(
            streamStitchSse(
                events(
                    { type: 'delta', chunk: 'a', at: 0 },
                    {
                        type: 'error',
                        name: 'StitchError',
                        // Discloses an internal hostname — must NOT reach the client (topology
                        // disclosure; same class the exception filter fixed on the HTTP surface).
                        message: 'getaddrinfo ENOTFOUND payments.internal.corp',
                        status: 502,
                        attempts: 1,
                        at: 0,
                    },
                ),
            ),
        );
        // Prior deltas are still delivered, and the observable completes: Nest would write an
        // errored one as `event: error` with the error's own message.
        expect(error).toBeUndefined();
        expect(messages).toEqual([
            { data: 'a' },
            {
                type: 'stitch-error',
                data: '{"status":502,"message":"Bad Gateway"}',
            },
        ]);
    });

    it('error.data shapes the client-facing error frame (raw message opt-in)', async () => {
        const raw = await collect(
            streamStitchSse(
                events({
                    type: 'error',
                    name: 'StitchError',
                    message: 'upstream blew up',
                    attempts: 1,
                    at: 0,
                }),
                { error: (e) => e.message },
            ),
        );
        expect(dataOf(raw.messages)).toEqual(['upstream blew up']);

        const curated = await collect(
            streamStitchSse(
                events({
                    type: 'error',
                    name: 'StitchError',
                    message: 'boom',
                    status: 503,
                    attempts: 1,
                    at: 0,
                }),
                { error: (e) => `upstream ${e.status ?? '???'}` },
            ),
        );
        expect(dataOf(curated.messages)).toEqual(['upstream 503']);
    });

    it('error.observe sees the real failure server-side without shaping the client frame', async () => {
        const seen: unknown[] = [];
        const { messages } = await collect(
            streamStitchSse(
                events({
                    type: 'error',
                    name: 'StitchError',
                    message: 'getaddrinfo ENOTFOUND payments.internal.corp',
                    attempts: 1,
                    at: 0,
                }),
                { error: { observe: (err) => seen.push(err) } },
            ),
        );
        expect(seen).toHaveLength(1);
        expect((seen[0] as Error).message).toBe(
            'getaddrinfo ENOTFOUND payments.internal.corp',
        );
        // The client frame stays generic: `observe` is observation only.
        expect(dataOf(messages)).toEqual([
            '{"status":502,"message":"Bad Gateway"}',
        ]);
    });

    it('by default withholds the raw message on a thrown error too, reporting it via error.observe', async () => {
        async function* boom(): AsyncGenerator<StitchEvent, void> {
            yield { type: 'delta', chunk: 'a', at: 0 };
            throw new Error('getaddrinfo ENOTFOUND payments.internal.corp');
        }
        const seen: unknown[] = [];
        const { messages, error } = await collect(
            streamStitchSse(boom(), {
                error: { observe: (err) => seen.push(err) },
            }),
        );
        expect(error).toBeUndefined();
        expect(dataOf(messages)).toEqual([
            'a',
            '{"status":500,"message":"Internal Server Error"}',
        ]);
        expect((seen[0] as Error).message).toBe(
            'getaddrinfo ENOTFOUND payments.internal.corp',
        );
    });

    it('applies the delta.data mapper to each chunk; the default JSON-stringifies non-strings', async () => {
        const mapped = await collect(
            streamStitchSse(
                events({ type: 'delta', chunk: { text: 'hi' }, at: 0 }),
                { delta: (c) => (c as { text: string }).text },
            ),
        );
        expect(dataOf(mapped.messages)).toEqual(['hi', '{}']);

        const stringified = await collect(
            streamStitchSse(
                events({ type: 'delta', chunk: { text: 'hi' }, at: 0 }),
            ),
        );
        expect(dataOf(stringified.messages)).toEqual(['{"text":"hi"}', '{}']);
    });

    it('delta.data receives the zero-based message index', async () => {
        const { messages } = await collect(
            streamStitchSse(
                events(
                    { type: 'delta', chunk: 'a', at: 0 },
                    { type: 'delta', chunk: 'b', at: 0 },
                ),
                { delta: { data: (c, index) => `${String(c)}#${index}` } },
            ),
        );
        expect(dataOf(messages)).toEqual(['a#0', 'b#1', '{}']);
    });

    it('delta.event accepts a function of the chunk for per-message event names', async () => {
        const { messages } = await collect(
            streamStitchSse(
                events(
                    {
                        type: 'delta',
                        chunk: { kind: 'token', text: 'a' },
                        at: 0,
                    },
                    {
                        type: 'delta',
                        chunk: { kind: 'usage', text: 'b' },
                        at: 0,
                    },
                ),
                {
                    delta: {
                        event: (c) => (c as { kind: string }).kind,
                        data: (c) => (c as { text: string }).text,
                    },
                },
            ),
        );
        expect(messages).toEqual([
            { data: 'a', type: 'token' },
            { data: 'b', type: 'usage' },
            { data: '{}', type: 'done' },
        ]);
    });

    it('delta.event names each message and delta.id stamps the (chunk, index) last-event id', async () => {
        const { messages } = await collect(
            streamStitchSse(
                events(
                    { type: 'delta', chunk: 'a', at: 0 },
                    { type: 'delta', chunk: 'b', at: 0 },
                ),
                {
                    delta: {
                        event: 'token',
                        id: (_chunk, index) => `#${index}`,
                    },
                },
            ),
        );
        expect(messages).toEqual([
            { data: 'a', type: 'token', id: '#0' },
            { data: 'b', type: 'token', id: '#1' },
            { data: '{}', type: 'done' },
        ]);
    });

    it('aborts the upstream generator when the subscription tears down', async () => {
        let returned = false;
        const gen: AsyncIterable<StitchEvent> = {
            [Symbol.asyncIterator]() {
                return {
                    next: () =>
                        new Promise<IteratorResult<StitchEvent>>(() => {
                            /* never resolves — a long-running upstream */
                        }),
                    return: () => {
                        returned = true;
                        return Promise.resolve({
                            done: true,
                            value: undefined,
                        });
                    },
                };
            },
        };
        const sub = streamStitchSse(gen).subscribe({ next: () => {} });
        sub.unsubscribe();
        expect(returned).toBe(true); // teardown called iterator.return()
    });
});
