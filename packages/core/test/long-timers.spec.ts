// `setTimeout` reads a delay past 2^31-1 ms (about 24.8 days) as 1ms, so a month-long `Retry-After`
// retried at once and a `'30d'` timeout expired at once. Every wait a config or a server can size is
// waited out in full.
import { stitch, systemClock } from '../src';
import { mockAdapter } from '../src/testing';
import type { Adapter } from '../src/types';

const MONTH = 3_000_000_000; // ms, past the ceiling

beforeEach(() => {
    vi.useFakeTimers();
});
afterEach(() => {
    vi.useRealTimers();
});

const watch = (p: Promise<unknown>) => {
    const seen = { settled: false };
    const done = () => {
        seen.settled = true;
    };
    void p.then(done, done);
    return seen;
};

describe('a wait past the `setTimeout` ceiling', () => {
    test('`sleep` waits the whole delay', async () => {
        const seen = watch(systemClock.sleep(MONTH));
        await vi.advanceTimersByTimeAsync(MONTH - 1);
        expect(seen.settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(seen.settled).toBe(true);
    });

    test('an abort late in the wait ends it and leaves no timer', async () => {
        const ac = new AbortController();
        const p = systemClock.sleep(MONTH, ac.signal);
        const seen = watch(p);
        await vi.advanceTimersByTimeAsync(2_500_000_000);
        expect(seen.settled).toBe(false);
        ac.abort(new Error('stop'));
        await expect(p).rejects.toThrow('stop');
        expect(vi.getTimerCount()).toBe(0);
    });

    test('`setTimer` waits it out, and `clearTimer` cancels a later step', async () => {
        const kept = vi.fn();
        const dropped = vi.fn();
        systemClock.setTimer(kept, MONTH);
        const handle = systemClock.setTimer(dropped, MONTH);
        await vi.advanceTimersByTimeAsync(2_500_000_000);
        systemClock.clearTimer(handle);
        await vi.advanceTimersByTimeAsync(MONTH - 2_500_000_000);
        expect(kept).toHaveBeenCalledTimes(1);
        expect(dropped).not.toHaveBeenCalled();
    });

    test("`timeout.each: '30d'` does not expire at once", async () => {
        const call = stitch({
            baseUrl: 'https://api.test',
            path: '/x',
            adapter: mockAdapter({ respond: { body: 'ok', delay: 100 } }),
            timeout: { each: '30d' },
        });
        const p = Promise.resolve(call());
        const seen = watch(p);
        await vi.advanceTimersByTimeAsync(100);
        expect(seen.settled).toBe(true);
        await expect(p).resolves.toBe('ok');
    });

    test("`timeout.total: '30d'` does not expire while waiting for a throttle slot", async () => {
        let release = (): void => undefined;
        const adapter: Adapter = () =>
            new Promise((resolve) => {
                release = () => {
                    resolve({ status: 200, headers: {}, body: 'ok' });
                };
            });
        const call = stitch({
            baseUrl: 'https://api.test',
            path: '/x',
            adapter,
            throttle: { concurrency: 1 },
            timeout: { total: '30d' },
        });
        const first = Promise.resolve(call());
        const second = Promise.resolve(call());
        const seen = watch(second);
        await vi.advanceTimersByTimeAsync(1000);
        expect(seen.settled).toBe(false);
        release();
        await vi.advanceTimersByTimeAsync(0);
        release();
        await expect(Promise.all([first, second])).resolves.toEqual([
            'ok',
            'ok',
        ]);
    });
});
