// Pins THE FINDING core's download-slow-vs-stall.spec surfaced (no idle/forward-progress timeout in the
// engine — TimeoutOptions is all wall-clock) + P9, at the batch layer. `idle` resets on every
// onProgress chunk, so a DEAD stall is aborted (retryable IDLE_TIMEOUT) while a slow-but-progressing
// sibling SURVIVES — the distinction the wall-clock timeout cannot make. And a stalled item under
// concurrency times out ALONE: siblings finish with intact blobs.
//
// Real sockets, VIRTUAL time: the idle timer runs on an injected `manualClock`, so a window elapses
// only when a test advances it, and each test advances only after the events it depends on (bytes
// read, items settled) have happened. A loaded machine makes these tests slower, never different.
import { downloadAll } from '../../src';
import type {
    BatchOptions,
    DownloadId,
    DownloadResult,
    ItemResult,
} from '../../src';
import { startMockServer } from '../support/mock-server';
import type { MockServer } from '../support/mock-server';

import { manualClock } from 'stitchapi/testing';

let server: MockServer;
beforeAll(async () => {
    server = await startMockServer();
});
afterAll(async () => {
    await server.close();
});
beforeEach(() => {
    server.reset();
});

const blobText = async (b: Blob): Promise<string> =>
    new TextDecoder().decode(await b.arrayBuffer());

const okData = (r: ItemResult): DownloadResult => {
    if (r.status !== 'fulfilled')
        throw new Error(`expected fulfilled but got ${r.status}`);
    return r.data;
};
const asRejected = (
    r: ItemResult,
): Extract<ItemResult, { status: 'rejected' }> => {
    if (r.status !== 'rejected')
        throw new Error(`expected rejected but got ${r.status}`);
    return r;
};

// Turns the batch's callbacks into something awaitable: `when` resolves on the first progress or
// settlement event after which its condition holds.
const watch = () => {
    const loaded = new Map<DownloadId, number>();
    const settled = new Set<DownloadId>();
    const waiters = new Set<() => void>();
    const wake = (): void => {
        for (const check of waiters) check();
    };
    const callbacks: Pick<BatchOptions, 'onItemProgress' | 'onItemSettled'> = {
        onItemProgress: (id, p) => {
            loaded.set(id, p.loaded);
            wake();
        },
        onItemSettled: (r) => {
            settled.add(r.id);
            wake();
        },
    };
    const when = (done: () => boolean): Promise<void> =>
        new Promise((resolve) => {
            const check = (): void => {
                if (!done()) return;
                waiters.delete(check);
                resolve();
            };
            waiters.add(check);
            check();
        });
    // The server side of the same handshake: `release` lets the body advance to `offset` bytes.
    let released = 0;
    const release = (offset: number): void => {
        released = offset;
        wake();
    };
    const gate = (offset: number): Promise<void> =>
        when(() => released >= offset);
    return { callbacks, loaded, settled, when, release, gate };
};

test('a dead stall trips the idle timeout and is cut ALONE — siblings finish with intact blobs', async () => {
    server.route('GET', '/well-0', {
        statuses: [200],
        rawBody: 'well-0-body',
    });
    server.route('GET', '/stalls', {
        statuses: [200],
        rawBody: 'x'.repeat(64),
        declaredLength: 64, // advertise 64…
        stallAfterBytes: 8, // …write 8, then hold the socket open forever
    });
    server.route('GET', '/well-1', {
        statuses: [200],
        rawBody: 'well-1-body',
    });
    server.route('GET', '/well-2', {
        statuses: [200],
        rawBody: 'well-2-body',
    });

    // The stall sits second → admitted in the first wave (K=2) alongside a healthy item; it then pins
    // one slot until its idle timeout while the other slot drains the rest.
    const clock = manualClock();
    const seen = watch();
    const batch = downloadAll(
        [
            { id: 'well-0', path: '/well-0' },
            { id: 'stalls', path: '/stalls' },
            { id: 'well-1', path: '/well-1' },
            { id: 'well-2', path: '/well-2' },
        ],
        {
            concurrency: 2,
            idle: 200,
            clock,
            ...seen.callbacks,
            defaults: { baseUrl: server.url, retry: { attempts: 1 } },
        },
    );

    // The healthy items drain through the other slot while the stall holds its own, 8 bytes in.
    await seen.when(
        () =>
            ['well-0', 'well-1', 'well-2'].every((id) =>
                seen.settled.has(id),
            ) && seen.loaded.get('stalls') === 8,
    );

    // Only the stall's watchdog is left, and it fires at the window, not a millisecond before.
    expect(clock.pending()).toBe(1);
    await clock.advance(199);
    expect(clock.pending()).toBe(1);
    await clock.advance(1);
    expect(clock.pending()).toBe(0);
    const results = await batch;

    expect(results.map((r) => r.status)).toEqual([
        'fulfilled', // well-0
        'rejected', // stalls → idle timeout
        'fulfilled', // well-1
        'fulfilled', // well-2
    ]);

    // The stall was cut by the IDLE timer (retryable), not resolved as a partial Blob.
    const stall = asRejected(results[1]!);
    expect(stall.code).toBe('IDLE_TIMEOUT');
    expect(stall.retryable).toBe(true);

    // Siblings' bytes are COMPLETE and uncorrupted — the stall did not distort their result.
    expect(await blobText(okData(results[0]!).blob)).toBe('well-0-body');
    expect(await blobText(okData(results[2]!).blob)).toBe('well-1-body');
    expect(await blobText(okData(results[3]!).blob)).toBe('well-2-body');
});

test('a slow-but-alive stream SURVIVES an idle timeout that a dead stall trips', async () => {
    // slow: 60 bytes as 6 × 10-byte chunks. The server holds each chunk until the test has moved
    // virtual time on since the client read the one before: 80ms per gap, inside the 120ms window,
    // 480ms in all.
    const seen = watch();
    server.route('GET', '/slow', {
        statuses: [200],
        rawBody: 'x'.repeat(60),
        chunkBytes: 10,
        chunkGate: seen.gate,
    });
    // stall: write 8, then hold forever → no progress for > 120ms → trips.
    server.route('GET', '/stall', {
        statuses: [200],
        rawBody: 'y'.repeat(64),
        declaredLength: 64,
        stallAfterBytes: 8,
    });

    const clock = manualClock();
    const batch = downloadAll(
        [
            { id: 'slow', path: '/slow' },
            { id: 'stall', path: '/stall' },
        ],
        {
            concurrency: 2,
            idle: '120ms', // P17: the window takes a duration STRING as well as raw ms
            clock,
            ...seen.callbacks,
            defaults: { baseUrl: server.url, retry: { attempts: 1 } },
        },
    );

    await seen.when(() => seen.loaded.get('stall') === 8);
    for (let read = 10; read <= 60; read += 10) {
        // `settled` ends the wait too, so a wrongly cut stream fails here instead of hanging.
        await seen.when(
            () => seen.loaded.get('slow') === read || seen.settled.has('slow'),
        );
        expect(seen.loaded.get('slow')).toBe(read);
        await clock.advance(80);
        seen.release(read);
    }
    const results = await batch;

    // The stall was cut (two gaps are past its window) while the slow stream was still in flight.
    expect([...seen.settled]).toEqual(['stall', 'slow']);
    // slow-but-alive survived (bytes kept arriving); the dead stall tripped the same idle window.
    expect(results[0]!.status).toBe('fulfilled');
    expect(await blobText(okData(results[0]!).blob)).toBe('x'.repeat(60));
    const stall = asRejected(results[1]!);
    expect(stall.code).toBe('IDLE_TIMEOUT');
});
