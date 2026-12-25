// The priority-lane store from the throttle guide ("Priority"): `throttle` has no priority option,
// so a custom `lease` keeps one slot of a shared `concurrency` budget free for `checkout`.
// Adapters are held open and released by hand, so no assertion depends on timing.
import { memoryStore, stitch } from '../src';
import type { Adapter, StitchStore } from '../src';

test('backfill holds at most 3 of 4 slots, and checkout starts without waiting for one', async () => {
    const base = memoryStore();
    let refused = 0;
    // The guide's store, verbatim.
    const store: StitchStore = {
        ...base,
        lease: (key, token, concurrency, ttl, now) =>
            base.lease!(
                'account',
                token,
                key === 'checkout' ? concurrency : concurrency - 1,
                ttl,
                now,
            ),
        release: (_key, token) => base.release!('account', token),
    };
    // Counts the refusals, to prove the queued backfill calls have asked for a slot and been told no.
    const counted: StitchStore = {
        ...store,
        lease: async (...args) => {
            const granted = await store.lease!(...args);
            if (!granted) refused++;
            return granted;
        },
    };

    const started: string[] = [];
    const held: (() => void)[] = [];
    let inFlight = 0; // backfill requests open right now
    let peak = 0;
    const adapter: Adapter = (req) =>
        new Promise((resolve) => {
            started.push(req.url);
            const batch = req.url.endsWith('backfill');
            if (batch) peak = Math.max(peak, ++inFlight);
            held.push(() => {
                if (batch) inFlight--;
                resolve({ status: 200, headers: {}, body: {} });
            });
        });
    const lane = (name: string) =>
        stitch({
            name,
            url: `https://api.example.com/${name}`,
            adapter,
            trace: false,
            throttle: { concurrency: 4 },
            store: counted,
        });
    const checkout = lane('checkout');
    const backfill = lane('backfill');
    const running = (name: string) =>
        started.filter((url) => url.endsWith(name)).length;

    const batch = Array.from({ length: 8 }, () => backfill().then((v) => v));
    await vi.waitFor(() => {
        expect(running('backfill')).toBe(3);
        expect(refused).toBeGreaterThanOrEqual(5);
    });
    expect(running('backfill')).toBe(3);

    const urgent = checkout().then((v) => v);
    await vi.waitFor(() => {
        expect(running('checkout')).toBe(1);
    });
    // Nothing has been released: all three backfill calls are still in flight.
    expect(started).toHaveLength(4);

    // Drain: release what is held until every call has started and finished.
    const all = Promise.all([...batch, urgent]);
    let done = false;
    void all.then(() => {
        done = true;
    });
    await vi.waitFor(() => {
        for (const release of held.splice(0)) release();
        expect(done).toBe(true);
    });
    expect(running('backfill')).toBe(8);
    expect(peak).toBe(3);
});
