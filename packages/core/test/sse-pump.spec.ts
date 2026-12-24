// stitchapi/sse-emit: the pump every SSE host drives. What it writes is pinned per host by
// support/host-parity.ts; here is what a host cannot see.
import { RateLimitError, stitch } from '../src';
import type { StitchEvent } from '../src';
import { type SseFrame, sseFrame, ssePump } from '../src/sse-emit';

const delta = (chunk: unknown): StitchEvent => ({
    type: 'delta',
    chunk,
    at: 0,
});

async function* play(...events: StitchEvent[]): AsyncGenerator<StitchEvent> {
    for (const event of events) {
        await Promise.resolve();
        yield event;
    }
}

async function drain(pump: ReturnType<typeof ssePump>): Promise<SseFrame[]> {
    const frames: SseFrame[] = [];
    for (;;) {
        const frame = await pump.next();
        if (!frame) return frames;
        frames.push(frame);
    }
}

describe('ssePump', () => {
    test('yields ready frames, then `undefined` for good', async () => {
        const pump = ssePump(play(delta('a')));
        expect(await drain(pump)).toEqual([
            { data: 'a' },
            { event: 'done', data: '{}' },
        ]);
        expect(await pump.next()).toBeUndefined();
    });

    test('a released pump yields nothing more, not even `done`', async () => {
        const pump = ssePump(play(delta('a'), delta('b')));
        await pump.next();
        void pump.release();
        expect(await pump.next()).toBeUndefined();
    });

    test('`release()` settles a pending `next()` even when the source ignores it', async () => {
        const stuck: AsyncIterable<StitchEvent> = {
            [Symbol.asyncIterator]: () => ({
                next: () => new Promise(() => undefined),
            }),
        };
        const pump = ssePump(stuck);
        const pending = pump.next();
        void pump.release();
        expect(await pending).toBeUndefined();
    });

    test('released before the first read, the stitch never calls its upstream', async () => {
        const adapter = vi.fn();
        const pump = ssePump(
            stitch({ url: 'https://api.example.test', adapter }).stream(),
        );
        await pump.release();
        expect(await pump.next()).toBeUndefined();
        expect(adapter).not.toHaveBeenCalled();
    });

    test('the caller’s own signal still cancels the run, and the client is told', async () => {
        const own = new AbortController();
        const input = { signal: own.signal };
        let seen: AbortSignal | undefined;
        const pump = ssePump(
            stitch({
                url: 'https://api.example.test',
                adapter: (req) => {
                    seen = req.signal;
                    return new Promise((_, reject) => {
                        req.signal?.addEventListener('abort', () => {
                            reject(new Error('aborted'));
                        });
                    });
                },
            }).stream(input),
        );
        const pending = pump.next();
        await vi.waitFor(() => {
            expect(seen).toBeDefined();
        });
        own.abort();
        expect((await pending)?.event).toBe('stitch-error');
        expect(input.signal).toBe(own.signal); // the caller's object is left alone
    });

    test('a finished run releases its source', async () => {
        let cleaned = false;
        const source = (async function* () {
            try {
                await Promise.resolve();
                yield delta('a');
                yield {
                    type: 'error',
                    name: 'x',
                    message: 'x',
                    attempts: 1,
                    at: 0,
                } as const;
                yield delta('never');
            } finally {
                cleaned = true;
            }
        })();
        await drain(ssePump(source));
        await vi.waitFor(() => {
            expect(cleaned).toBe(true);
        });
    });

    test('an `observe` that throws does not disturb the stream', async () => {
        const pump = ssePump(
            // eslint-disable-next-line require-yield -- a source that fails before its first event
            (async function* (): AsyncGenerator<StitchEvent> {
                await Promise.resolve();
                throw new Error('x');
            })(),
            {
                error: {
                    observe: () => {
                        throw new Error('logger down');
                    },
                },
            },
        );
        expect(await drain(pump)).toEqual([
            {
                event: 'stitch-error',
                data: '{"status":500,"message":"Internal Server Error"}',
            },
        ]);
    });

    test('`error.data` sees the status and the retry hint of a thrown failure', async () => {
        const data = vi.fn(() => 'x');
        await drain(
            ssePump(
                // eslint-disable-next-line require-yield -- a source that fails before its first event
                (async function* (): AsyncGenerator<StitchEvent> {
                    await Promise.resolve();
                    throw new RateLimitError({
                        status: 429,
                        retryAfter: 5,
                        response: { status: 429, headers: {}, body: null },
                    });
                })(),
                { error: { data } },
            ),
        );
        expect(data).toHaveBeenCalledWith(
            expect.objectContaining({ status: 429, retryAfter: 5 }),
        );
    });

    test('a shaper that returns nothing sends `null`, not the raw chunk', async () => {
        const pump = ssePump(play(delta({ secret: 1 })), {
            delta: () => undefined,
        });
        expect(await pump.next()).toEqual({ data: 'null' });
    });

    test.each([
        [2000, 2000],
        ['1s', 1000],
        [1.4, 1],
        ['soon', undefined],
        [-1, undefined],
        [Number.POSITIVE_INFINITY, undefined],
    ])('a `retry` of %s is %s on the first frame only', async (retry, ms) => {
        const [first, last] = await drain(ssePump(play(delta('a')), { retry }));
        expect(first?.retry).toBe(ms);
        expect(last).not.toHaveProperty('retry');
    });
});

test('sseFrame writes the lines in one order, and an empty `event` as none', () => {
    expect(sseFrame({ data: 'a\nb', event: 'e', id: '1', retry: 5 })).toBe(
        'event: e\nid: 1\nretry: 5\ndata: a\ndata: b\n\n',
    );
    expect(sseFrame({ data: '', event: '' })).toBe('data: \n\n');
});
