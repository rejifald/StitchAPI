import { classifyFailure, toStitchError } from './classify';
import type { Classification } from './classify';
import {
    DownloadCancelledError,
    DownloadIdleTimeoutError,
    DownloadTooLargeError,
} from './errors';
import { checkShared, flatConfig, guardShared, shareKey } from './merge';
import { ProgressAggregator } from './progress';
import type {
    BatchOptions,
    BatchSnapshot,
    DownloadHandle,
    DownloadId,
    DownloadRequest,
    ItemProgress,
    ItemResult,
} from './types';

import { duration, size, systemClock } from 'stitchapi';
import type {
    AdapterProgress,
    Clock,
    HookContext,
    Hooks,
    StitchConfig,
    StitchError,
} from 'stitchapi';
import { download } from 'stitchapi/download';
import { scrubUrl } from 'stitchapi/trace';

/** `idle` when the caller sets none: the same window Node's `fetch` gives a silent response. */
const DEFAULT_IDLE_MS = 5 * 60_000;
/** `body.max` when the caller sets none: 1 GiB. */
const DEFAULT_MAX_BYTES = 1024 ** 3;
/** The longest delay a timer can hold. A longer `idle` (`Infinity` included) sets no timer. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * One enqueued item, and everything the batch knows about it. The record itself is the identity:
 * the public `id` is only the label it is looked up by, so a late event of one item can never land
 * on another item that carries the same label.
 */
interface Item {
    readonly id: DownloadId;
    /** The `id` the CALLER wrote, if any: dedupe reads it as a claim that two items are one. */
    readonly explicitId: DownloadId | undefined;
    readonly config: Partial<StitchConfig>;
    /** Resolves {@link DownloadHandle.done}. */
    readonly resolve: (result: ItemResult) => void;
    /** The request this item waits on, while it is active. */
    flight?: Flight | undefined;
    /** Cancelled while its request was dying: whatever that request settles with, this item is cancelled. */
    cancelled?: boolean;
    result?: ItemResult;
}

/**
 * One request in flight and the active items that wait on it: a single item, or several under
 * `dedupe`. `items` is the ref count, in admission order. An item that cancels leaves it, and the
 * request is aborted only when nobody is left. Its first member owns the byte progress.
 */
interface Flight {
    readonly key: string | undefined;
    readonly ctrl: AbortController;
    readonly items: Set<Item>;
    /** The live forward-progress timer handle, re-armed on every chunk. */
    timer?: unknown;
    /** The latest RAW transport error captured via `hooks.onError`, for classification. */
    raw?: unknown;
    /** The declared size of the body, once a chunk reported one. */
    total?: number;
    /**
     * Why the batch itself cut this request. Kept because the engine flattens an abort reason into a
     * base `StitchError`: settling with THIS instance is what keeps `ItemResult.error` branchable by
     * `instanceof`, with its fields intact (CONTRACT.md P10).
     */
    failure?: Classification & { error: StitchError };
}

/**
 * The stateful batch engine: a FIFO concurrency scheduler over core's `download()`. Admits up to
 * `concurrency` items at a time in enqueue order, settles each on its own (one failure never fails the
 * batch), and layers the two findings the rig surfaced — a forward-progress idle timer and transport
 * error classification — plus cancellation and aggregate progress/ETA, none of which core's `throttle`
 * can express (its queue is opaque). {@link downloadAll} is a thin one-shot wrapper over this.
 */
export class DownloadManager {
    readonly #opts: BatchOptions;
    readonly #concurrency: number;
    readonly #idle: number;
    readonly #max: number;
    readonly #clock: Clock;
    readonly #progress: ProgressAggregator;
    /** `defaults`, with any `extends` fragments folded in. */
    readonly #shared: Partial<StitchConfig>;

    /** Every item not yet forgotten, in enqueue order. */
    readonly #items = new Map<DownloadId, Item>();
    /** Items ever added: the aggregate's `count`, and the default id of an item without a URL. */
    #count = 0;
    #queue: Item[] = [];
    #active = 0;
    /** Dedupe key → the request items with that key share. Only populated when `dedupe` is on. */
    readonly #flights = new Map<string, Flight>();
    #drainWaiters: (() => void)[] = [];
    readonly #onAbort = (): void => {
        this.cancel();
    };

    constructor(opts: BatchOptions = {}) {
        this.#opts = opts;
        this.#concurrency = Math.max(1, opts.concurrency ?? 4);
        this.#idle = duration.parse(opts.idle) ?? DEFAULT_IDLE_MS;
        this.#max =
            size.parse(
                typeof opts.body === 'object' ? opts.body.max : opts.body,
            ) ?? DEFAULT_MAX_BYTES;
        this.#clock = opts.clock ?? systemClock;
        this.#progress = new ProgressAggregator(this.#clock);
        this.#shared = flatConfig(opts.defaults ?? {});
        checkShared(this.#shared, opts.trusted);
    }

    /** Enqueue an item. Returns a handle whose `.done` resolves to that item's {@link ItemResult}. */
    add(request: DownloadRequest): DownloadHandle {
        const { id: explicitId, ...config } =
            typeof request === 'string'
                ? { id: undefined, url: request }
                : request;
        let next = this.#count++;
        // The default id is shown, logged and passed to every callback, so it is the URL without
        // its credentials. A taken id gives way to the first free number from the enqueue index.
        let id: DownloadId =
            explicitId ??
            (typeof config.url === 'string' ? scrubUrl(config.url) : next);
        while (this.#items.has(id)) id = next++;

        let resolve!: (result: ItemResult) => void;
        const done = new Promise<ItemResult>((res) => {
            resolve = res;
        });
        const item: Item = { id, explicitId, config, resolve };
        this.#items.set(id, item);

        const { signal } = this.#opts;
        if (signal?.aborted) {
            // The batch's external signal already fired — never start; settle straight to cancelled.
            this.#settle(item, { id, status: 'cancelled' });
        } else {
            // Listening only while there is work: #maybeDrained removes the listener, so a signal
            // that outlives the batch does not keep it in memory. Adding it twice is a no-op.
            signal?.addEventListener('abort', this.#onAbort);
            this.#queue.push(item);
            this.#pump();
        }
        return {
            id,
            done,
            cancel: () => {
                this.#cancelItem(item);
            },
        };
    }

    /**
     * Cancel one item, or — with `id` omitted — every item. In-flight → abort (its slot goes to the
     * next queued item); queued → drop. One member rather than a `cancel`/`cancelAll` pair, matching
     * {@link DownloadBatch.cancel}; see its doc for why the scope is an argument (P24/R8).
     */
    cancel(id?: DownloadId): void {
        if (id !== undefined) {
            const item = this.#items.get(id);
            if (item) this.#cancelItem(item);
            return;
        }
        // Queued items first, all at once: they hold no slot, and none may start because an active
        // one just gave its slot up.
        const queued = this.#queue;
        this.#queue = [];
        const thrown: unknown[] = [];
        for (const item of [...queued, ...this.#items.values()])
            try {
                this.#cancelItem(item);
            } catch (err) {
                thrown.push(err); // from a callback: the other items are cancelled all the same
            }
        if (thrown.length > 0) throw thrown[0];
    }

    /**
     * Release one settled item, or — with `id` omitted — every settled item. The manager drops its
     * result (the `Blob` included), and the item leaves {@link results} and {@link snapshot}; the
     * aggregate progress still counts it. An item that has not settled is left alone.
     */
    forget(id?: DownloadId): void {
        for (const item of id === undefined
            ? this.#items.values()
            : [this.#items.get(id)])
            if (item?.result) this.#items.delete(item.id);
    }

    /**
     * Resolves when the queue is fully drained (all added items settled).
     *
     * Named for the QUEUE, not for idleness: {@link BatchOptions.idle} is a per-item
     * forward-progress window, a different clock over a different subject, and one word may not
     * carry both concepts (CONTRACT.md P2).
     */
    drained(): Promise<void> {
        return new Promise<void>((resolve) => {
            this.#drainWaiters.push(resolve);
            this.#maybeDrained();
        });
    }

    /**
     * The per-item results so far, in enqueue order. Awaits {@link drained} first. Every result is
     * kept until {@link forget} releases it.
     */
    async results(): Promise<ItemResult[]> {
        await this.drained();
        return [...this.#items.values()].flatMap((item) => item.result ?? []);
    }

    /** A live snapshot of per-item phase + aggregate progress. */
    snapshot(): BatchSnapshot {
        return {
            progress: this.#progress.snapshot(this.#count),
            items: [...this.#items.values()].map(({ id, result, flight }) =>
                result
                    ? { id, phase: 'settled', status: result.status }
                    : { id, phase: flight ? 'active' : 'queued' },
            ),
        };
    }

    // ---- internals --------------------------------------------------------

    #cancelItem(item: Item): void {
        const { id, flight } = item;
        if (item.result) return;
        if (flight?.items.size === 1) {
            // The last one waiting on this request. Without `dedupe` the rejection settles the
            // item, so its slot is freed when the request has ended.
            item.cancelled = !this.#opts.dedupe;
            this.#abort(flight, new DownloadCancelledError());
            if (item.cancelled) return;
        }
        // Still queued, or a sharer, which never waits for the shared request to end.
        this.#queue = this.#queue.filter((queued) => queued !== item);
        this.#settle(item, { id, status: 'cancelled' });
    }

    // Let go of the key FIRST, so that no later duplicate joins a dying request.
    #abort(flight: Flight, reason: StitchError): void {
        this.#unregister(flight);
        this.#clearIdle(flight);
        flight.ctrl.abort(reason);
    }

    // Drop a flight from the key index, but only while it still holds the key: a duplicate may have
    // opened a fresh request under it already.
    #unregister(flight: Flight): void {
        const { key } = flight;
        if (key !== undefined && this.#flights.get(key) === flight)
            this.#flights.delete(key);
    }

    #pump(): void {
        while (this.#active < this.#concurrency) {
            const item = this.#queue.shift();
            if (item === undefined) break;
            this.#start(item);
        }
        this.#maybeDrained();
    }

    #start(item: Item): void {
        const key = this.#opts.dedupe
            ? shareKey(this.#sharedFor(item), item.config, item.explicitId)
            : undefined;
        const joined = key === undefined ? undefined : this.#flights.get(key);
        const flight: Flight = joined ?? {
            key,
            ctrl: new AbortController(),
            items: new Set(),
        };
        if (key !== undefined) this.#flights.set(key, flight);
        flight.items.add(item);
        item.flight = flight;
        this.#active++;
        try {
            this.#opts.onItemStart?.(item.id);
        } finally {
            // Also when the callback throws: the item holds a slot, and others may have joined it.
            // A follower reuses the request in flight, and one that nobody waits on any more
            // (cancelled in the callback) is not sent.
            if (!joined && flight.items.size > 0)
                void this.#launch(flight, item);
        }
    }

    /** Send a flight's one request, and settle every item that still waits on it when it ends. */
    async #launch(flight: Flight, opener: Item): Promise<void> {
        this.#armIdle(flight);
        let resultOf: (id: DownloadId) => ItemResult;
        try {
            // Built inside the chain, so a config that throws rejects this item like any failure.
            const data = await Promise.resolve().then(() =>
                download(this.#configFor(opener, flight))({
                    signal: flight.ctrl.signal,
                    onProgress: (p: AdapterProgress) => {
                        if (p.direction === 'download')
                            this.#onProgress(flight, p);
                    },
                }),
            );
            // An adapter that reports no progress is only held to the size limit here.
            this.#tooLarge(flight, data.blob.size);
            if (flight.failure) throw flight.failure.error;
            resultOf = (id) => ({ id, status: 'fulfilled', data });
        } catch (err) {
            const error = toStitchError(err);
            const failure = flight.failure ?? {
                error,
                ...classifyFailure(error, flight.raw),
            };
            resultOf = (id) => ({ id, status: 'rejected', ...failure });
        }
        this.#clearIdle(flight);
        // Ahead of any settlement: #settle pumps the queue, and an item it admits must not join a
        // finished request. Dedupe coalesces requests IN FLIGHT; it is not a cache.
        this.#unregister(flight);
        for (const item of [...flight.items])
            // A promise each, so that a callback that throws is reported as an unhandled rejection
            // and the next item still settles.
            void new Promise<void>((resolve) => {
                this.#settle(
                    item,
                    item.cancelled
                        ? { id: item.id, status: 'cancelled' }
                        : resultOf(item.id),
                );
                resolve();
            });
    }

    #configFor(item: Item, flight: Flight): Partial<StitchConfig> {
        const own = flatConfig(item.config);
        const shared = this.#sharedFor(item);
        const inherited: Hooks = { ...shared.hooks, ...own.hooks };
        // Deliberately UNANNOTATED. The `hooks` config slot is `AtLeastOne<Hooks>` (P20, #507):
        // an all-optional `Hooks` annotation no longer satisfies it, because nothing in that type
        // proves a key is present. The inferred type does — `onError` is assigned right here, so it
        // comes back REQUIRED and the slot is met by construction rather than by assertion. The cost
        // is the inline callback losing its contextual parameter type, hence the explicit `ctx`.
        const hooks = {
            ...inherited,
            onError: (ctx: HookContext) => {
                flight.raw = ctx.error;
                return inherited.onError?.(ctx);
            },
        };
        return {
            // The outer bound for an item whose config sets no `timeout` of its own.
            timeout: { total: '1h' },
            ...shared,
            ...own,
            ...guardShared(shared, own, this.#opts.trusted),
            hooks,
        };
    }

    /** The `defaults` under an item: without their fragments when the item sets `extends: undefined`. */
    #sharedFor({ config }: Item): Partial<StitchConfig> {
        const { defaults } = this.#opts;
        return defaults?.extends !== undefined &&
            config.extends === undefined &&
            'extends' in config
            ? Object.assign({}, defaults, { extends: undefined })
            : this.#shared;
    }

    #onProgress(flight: Flight, p: AdapterProgress): void {
        // The first member, read per chunk rather than captured: when it cancels out, the next one
        // takes over the bytes of the request that outlives it.
        const [leader] = flight.items;
        if (leader === undefined || flight.failure) return;
        const { loaded, total } = p;
        if (total !== undefined) flight.total = total;
        if (this.#tooLarge(flight, Math.max(loaded, total ?? 0))) return;
        const item: ItemProgress =
            total !== undefined ? { loaded, total } : { loaded };
        this.#progress.item(leader, item);
        this.#armIdle(flight);
        this.#opts.onItemProgress?.(leader.id, item);
        this.#emitProgress();
    }

    #armIdle(flight: Flight): void {
        this.#clearIdle(flight);
        if (this.#idle > MAX_TIMER_MS) return;
        flight.timer = this.#clock.setTimer(() => {
            this.#cut(flight, {
                error: new DownloadIdleTimeoutError(this.#idle),
                retryable: true,
                code: 'IDLE_TIMEOUT',
            });
        }, this.#idle);
    }

    #clearIdle(flight: Flight): void {
        if (flight.timer !== undefined) this.#clock.clearTimer(flight.timer);
    }

    /** Whether `bytes` is over the limit; if so, the request is cut. */
    #tooLarge(flight: Flight, bytes: number): boolean {
        if (bytes <= this.#max) return false;
        this.#cut(flight, {
            error: new DownloadTooLargeError(this.#max),
            retryable: false,
            code: 'TOO_LARGE',
        });
        return true;
    }

    // End a request for a reason of the batch's own. One instance is both the abort reason (so a
    // caller's own `hooks.onError` sees it) and the error every waiting item settles with.
    #cut(flight: Flight, failure: NonNullable<Flight['failure']>): void {
        flight.failure ??= failure;
        this.#abort(flight, flight.failure.error);
    }

    #settle(item: Item, result: ItemResult): void {
        if (item.result) return; // guard double-settle (cancel / abort races)
        item.result = result;
        const { flight } = item;
        if (flight) {
            flight.items.delete(item);
            item.flight = undefined;
            this.#active--;
        }
        if (result.status === 'fulfilled')
            this.#progress.fulfilled(
                item,
                result.data.blob.size,
                flight?.total,
            );
        else this.#progress.dropped(item);

        item.resolve(result);
        // A callback that throws must not stop the queue.
        try {
            this.#opts.onItemSettled?.(result);
        } finally {
            try {
                this.#emitProgress();
            } finally {
                this.#pump();
            }
        }
    }

    #emitProgress(): void {
        this.#opts.onProgress?.(this.#progress.snapshot(this.#count));
    }

    #maybeDrained(): void {
        if (this.#queue.length > 0 || this.#active > 0) return;
        this.#opts.signal?.removeEventListener('abort', this.#onAbort);
        const waiters = this.#drainWaiters;
        this.#drainWaiters = [];
        for (const resolve of waiters) resolve();
    }
}
