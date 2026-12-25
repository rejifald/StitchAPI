// A long stream in `append` mode: the work per chunk stays bounded, and nothing is lost.
import { createStitchQuery } from '../src';
import type { StitchLike } from '../src';

import type { StitchEvent } from 'stitchapi';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

beforeEach(() => {
    vi.useFakeTimers();
});
afterEach(() => {
    vi.useRealTimers();
});

/** A streaming stitch the test feeds by hand. */
function feed() {
    const queue: StitchEvent[] = [];
    let wake = (): void => undefined;
    let ended = false;
    const stitch: StitchLike<unknown> = () => ({
        then: () => Promise.reject(new Error('streamed, never awaited')),
        async *stream() {
            for (;;) {
                const next = queue.shift();
                if (next) yield next;
                else if (ended) return;
                else await new Promise<void>((r) => (wake = r));
            }
        },
    });
    const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);
    const push = (...events: StitchEvent[]): Promise<unknown> => {
        queue.push(...events);
        wake();
        return settle();
    };
    const end = (): Promise<unknown> => {
        ended = true;
        wake();
        return settle();
    };
    return { stitch, push, end };
}

const chunks = (from: number, to: number): StitchEvent[] =>
    Array.from({ length: to - from }, (_, i) => ({
        type: 'delta',
        chunk: from + i,
        at: 0,
    }));

function open(mode?: 'append' | 'replace') {
    const source = feed();
    const q = createStitchQuery(source.stitch, undefined, {
        streaming: true,
        ...(mode && { mode }),
    });
    let published = 0;
    q.subscribe(() => {
        published += 1;
    });
    published = 0;
    return { ...source, q, count: () => published };
}

describe('a long stream', () => {
    test('publishes each of the first 1,000 chunks, then once per frame', async () => {
        const { q, push, count } = open();
        await push(...chunks(0, 1_000));
        expect(count()).toBe(1_000);
        await push(...chunks(1_000, 5_000));
        expect(count()).toBe(1_000);
        await vi.advanceTimersByTimeAsync(16);
        expect(count()).toBe(1_001);
        expect(q.getSnapshot().chunks).toHaveLength(5_000);
        expect(q.getSnapshot().data).toEqual(q.getSnapshot().chunks);
        // A chunk that arrives later is not held back for good.
        await push(...chunks(5_000, 5_001));
        await vi.advanceTimersByTimeAsync(16);
        expect(q.getSnapshot().chunks.at(-1)).toBe(5_000);
    });

    test('a published snapshot does not grow afterwards', async () => {
        const { q, push } = open();
        await push(...chunks(0, 2));
        const before = q.getSnapshot();
        await push(...chunks(2, 4));
        expect(before.chunks).toEqual([0, 1]);
    });

    test('settles with every chunk, and publishes nothing after', async () => {
        const { q, push, count } = open();
        await push(...chunks(0, 1_500), {
            type: 'result',
            data: 'end',
            status: 200,
            attempts: 1,
            at: 0,
        });
        expect(q.getSnapshot()).toMatchObject({
            status: 'success',
            data: 'end',
        });
        expect(q.getSnapshot().chunks).toHaveLength(1_500);
        const settled = count();
        await vi.advanceTimersByTimeAsync(100);
        expect(count()).toBe(settled);
    });

    test.each([
        [
            'cancel()',
            (s: ReturnType<typeof open>) => {
                s.q.cancel();
                return Promise.resolve();
            },
        ],
        ['a stream that breaks off', (s: ReturnType<typeof open>) => s.end()],
    ])('%s keeps the chunks not yet published', async (_name, stop) => {
        const s = open();
        await s.push(...chunks(0, 1_500));
        expect(s.q.getSnapshot().chunks).toHaveLength(1_000);
        await stop(s);
        expect(s.q.getSnapshot().status).toBe('error');
        expect(s.q.getSnapshot().chunks).toHaveLength(1_500);
        await vi.advanceTimersByTimeAsync(100);
        expect(s.q.getSnapshot().status).toBe('error');
    });

    test('`replace` still publishes every chunk', async () => {
        const { q, push, count } = open('replace');
        await push(...chunks(0, 1_500));
        expect(count()).toBe(1_500);
        expect(q.getSnapshot()).toMatchObject({ data: 1_499, chunks: [] });
    });
});
