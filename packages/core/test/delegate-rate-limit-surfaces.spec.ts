// `throttle: { delegate: true }` turns a rate-limit status into a RateLimitError on EVERY path that
// can see one: the buffered call, and the OPEN of an `sse` / `stream` surface. The rejection at open
// is terminal (never reconnected) and the `error` event carries `retryAfter`.
import { RateLimitError, StitchError, stitch } from '../src';
import { sse } from '../src/sse';
import { stream } from '../src/stream';
import type { Adapter, AdapterRequest, StitchEvent } from '../src/types';
import { streamOf } from './support/streams';

const rateLimited =
    (requests: AdapterRequest[]): Adapter =>
    (req) => {
        requests.push(req);
        return Promise.resolve({
            status: 429,
            headers: { 'retry-after': '2' },
            body: req.stream
                ? streamOf(['{"error":"slow down"}'])
                : { error: 'slow down' },
        });
    };

interface Callable {
    stream(): AsyncGenerator<StitchEvent, void>;
    (): PromiseLike<unknown>;
}

const cases: [string, (adapter: Adapter) => Callable][] = [
    [
        'buffered',
        (adapter) =>
            stitch({
                url: 'https://x.test/e',
                adapter,
                retry: { attempts: 3, on: [429] },
                throttle: { delegate: true },
            }),
    ],
    [
        'sse',
        (adapter) =>
            sse({
                url: 'https://x.test/e',
                adapter,
                retry: { attempts: 3, on: [429] },
                sse: { reconnect: true },
                throttle: { delegate: true },
            }),
    ],
    [
        'stream',
        (adapter) =>
            stream({
                url: 'https://x.test/e',
                adapter,
                retry: { attempts: 3, on: [429] },
                throttle: { delegate: true },
            }),
    ],
];

describe.each(cases)('delegate rate-limit on the %s path', (_name, make) => {
    test('awaiting throws RateLimitError with retryAfter and response, hit once', async () => {
        const requests: AdapterRequest[] = [];
        const err = await Promise.resolve(make(rateLimited(requests))()).then(
            () => {
                throw new Error('expected rejection');
            },
            (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(RateLimitError);
        expect(err).toBeInstanceOf(StitchError);
        const rl = err as RateLimitError;
        expect(rl.status).toBe(429);
        expect(rl.retryAfter).toBe(2000);
        expect(rl.response.status).toBe(429);
        expect(rl.response.body).toEqual({ error: 'slow down' });
        expect(requests).toHaveLength(1);
    });

    test('.stream() emits an error event stamped with retryAfter, then done(false)', async () => {
        const requests: AdapterRequest[] = [];
        const events: StitchEvent[] = [];
        for await (const ev of make(rateLimited(requests)).stream())
            events.push(ev);
        expect(events.find((e) => e.type === 'error')).toMatchObject({
            status: 429,
            retryAfter: 2000,
        });
        expect(events.find((e) => e.type === 'done')).toMatchObject({
            ok: false,
        });
        expect(requests).toHaveLength(1);
    });
});
