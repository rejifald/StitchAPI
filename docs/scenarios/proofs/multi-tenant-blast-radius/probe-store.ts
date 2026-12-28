// A `StitchStore` that records every key the ENGINE touches, over a real `memoryStore`.
//
// This is the scenario's most load-bearing instrument. Whether a resource is shared or isolated
// per tenant is not a matter of which objects were constructed — C2 and C5 both measure
// constructions that look isolated and are not — it is a matter of WHAT STRING the engine keyed
// the state on. The breaker lives at `circuit:<key>` (resilience.ts:353) and the rate budget at
// `rl:<key>` (or `rl:<key>:<window>` on a store with no `reserve`), so reading the key set off the store answers "is this one
// budget or N" directly, rather than by inference from behaviour.
import { memoryStore } from '../../../../packages/core/src/index';
import type { StitchStore } from '../../../../packages/core/src/types';

export interface ProbeStore extends StitchStore {
    /** Every key touched, in order, with duplicates — `keys('circuit:')` is the usual read. */
    readonly touched: string[];
    /** The distinct keys touched under a prefix, in first-touch order. */
    keys(prefix?: string): string[];
    /** Keys currently HOLDING a value (a `set(key, undefined)` deletes) — the residency measurement. */
    live(prefix?: string): string[];
}

/**
 * A `memoryStore` with only the older verbs: no `reserve`, no lease pair. A throttle on it paces on
 * a counter per window, and caps concurrency with this process's own FIFO queue.
 */
export function counterOnlyStore(): StitchStore {
    const { get, set, increment } = memoryStore();
    return increment ? { get, set, increment } : { get, set };
}

export function probeStore(inner: StitchStore = memoryStore()): ProbeStore {
    const touched: string[] = [];
    const resident = new Set<string>();
    const record = (key: string): void => {
        touched.push(key);
    };
    const store: ProbeStore = {
        touched,
        keys(prefix = '') {
            return [...new Set(touched.filter((k) => k.startsWith(prefix)))];
        },
        live(prefix = '') {
            return [...resident].filter((k) => k.startsWith(prefix));
        },
        get(key) {
            record(key);
            return inner.get(key);
        },
        async set(key, value, ttl) {
            record(key);
            // `set(key, undefined)` is the store's delete (store.ts:39-42) — the throttle uses it
            // to drop a rolled-over window, so residency has to honour it.
            if (value === undefined) resident.delete(key);
            else resident.add(key);
            return inner.set(key, value, ttl);
        },
        close: () => inner.close?.() ?? Promise.resolve(),
    };
    // Each optional verb only when `inner` has it: the throttle picks its path by what is there.
    const { increment, reserve, lease, release } = inner;
    if (increment)
        store.increment = (key, ttl) => {
            record(key);
            resident.add(key);
            return increment(key, ttl);
        };
    if (reserve)
        store.reserve = (key, spacing, at, ttl) => {
            record(key);
            resident.add(key);
            return reserve(key, spacing, at, ttl);
        };
    if (lease && release) {
        store.lease = (key, token, concurrency, ttl, at) => {
            record(key);
            return lease(key, token, concurrency, ttl, at);
        };
        store.release = (key, token) => {
            record(key);
            return release(key, token);
        };
    }
    return store;
}
