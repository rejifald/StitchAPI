// What one item may and may not take from the rest of the batch: the shared credentials, another
// item's response, another item's id, a slot, and memory. A recording adapter stands in for the
// network, so each test reads exactly what was sent.
import { DownloadManager, DownloadTooLargeError, downloadAll } from '../src';
import type { BatchOptions, DownloadRequest, ItemResult } from '../src';

import { StitchError } from 'stitchapi';
import type {
    Adapter,
    AdapterRequest,
    AuthStrategy,
    StitchConfig,
} from 'stitchapi';
import { bearer } from 'stitchapi/auth';
import { manualClock } from 'stitchapi/testing';

const HOME = 'https://api.test';
const OTHER = 'https://files.other.test';

interface Wire {
    adapter: Adapter;
    sent: AdapterRequest[];
    /** Let every held request answer; later ones answer at once. */
    release: () => void;
}

// Answers with the request's own URL and authorization as the body, so a test can tell whose
// response an item got.
const wire = (opts: { hold?: boolean; status?: number } = {}): Wire => {
    const sent: AdapterRequest[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    if (!opts.hold) release();
    const adapter: Adapter = async (req) => {
        sent.push(req);
        await new Promise<void>((resolve, reject) => {
            void gate.then(resolve);
            req.signal?.addEventListener('abort', () => {
                reject(req.signal?.reason as Error);
            });
        });
        return {
            status: opts.status ?? 200,
            headers: {},
            body: new Blob([`${req.url}|${req.headers['authorization']}`]),
        };
    };
    return { adapter, sent, release };
};

const text = async (r: ItemResult | undefined): Promise<string> => {
    if (r?.status !== 'fulfilled')
        throw new Error(`expected fulfilled, got ${r?.status}`);
    return new TextDecoder().decode(await r.data.blob.arrayBuffer());
};

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

describe('shared credentials stay on their origin', () => {
    const shared = {
        baseUrl: HOME,
        auth: bearer(() => 'SHARED'),
        headers: { 'X-Api-Key': 'KEY', Accept: 'application/pdf' },
    } satisfies Partial<StitchConfig>;

    const send = async (
        item: DownloadRequest,
        defaults: Partial<StitchConfig> = shared,
        opts: BatchOptions = {},
    ): Promise<Record<string, string>> => {
        const { adapter, sent } = wire();
        await downloadAll([item], {
            ...opts,
            defaults: { ...defaults, adapter },
        });
        expect(sent).toHaveLength(1);
        return sent[0]!.headers;
    };

    test.each<[string, DownloadRequest]>([
        ['a path', { path: '/a' }],
        ['an absolute path on the origin', { path: `${HOME}/a` }],
        ['a url on the origin', `${HOME}/a`],
        ['the default port spelled out', 'https://api.test:443/a'],
    ])('they go with %s', async (_name, item) => {
        expect(await send(item)).toEqual({
            authorization: 'Bearer SHARED',
            'x-api-key': 'KEY',
            accept: 'application/pdf',
        });
    });

    test.each<[string, DownloadRequest]>([
        ['another host', `${OTHER}/a`],
        ['another scheme', 'http://api.test/a'],
        ['another port', 'https://api.test:8443/a'],
        ['an absolute path', { path: `${OTHER}/a` }],
        ['an absolute path behind a template', { path: `{x}${OTHER}/a` }],
        ['a baseUrl of its own', { baseUrl: OTHER, path: '/a' }],
        ['a thunk', { url: () => `${OTHER}/a` }],
        ['a host that only starts alike', 'https://api.test.other.test/a'],
    ])('they do not go with %s', async (_name, item) => {
        expect(await send(item)).toEqual({ accept: 'application/pdf' });
    });

    test('what the item sets itself always goes with it', async () => {
        expect(
            await send({
                url: `${OTHER}/a`,
                auth: bearer(() => 'OWN'),
            }),
        ).toEqual({ authorization: 'Bearer OWN', accept: 'application/pdf' });
        expect(
            await send({ url: `${OTHER}/a`, headers: { 'X-Api-Key': 'MINE' } }),
        ).toEqual({ 'x-api-key': 'MINE' });
        // The same, with the item's credentials in a fragment.
        expect(
            await send({
                url: `${OTHER}/a`,
                extends: { headers: { 'X-Api-Key': 'MINE' } },
            }),
        ).toEqual({ 'x-api-key': 'MINE' });
    });

    test('a fragment under `defaults` is held to the same rule', async () => {
        const defaults = { extends: shared };
        expect(await send({ path: '/a' }, defaults)).toMatchObject({
            authorization: 'Bearer SHARED',
        });
        expect(await send(`${OTHER}/a`, defaults)).toEqual({
            accept: 'application/pdf',
        });
    });

    test('`trusted` names the other origins they may go to', async () => {
        const authorization = 'Bearer SHARED';
        for (const trusted of [OTHER, ['https://x.test', `${OTHER}/any`]])
            expect(await send(`${OTHER}/a`, shared, { trusted })).toMatchObject(
                { authorization },
            );
        expect(
            await send('https://y.test/a', shared, { trusted: OTHER }),
        ).toEqual({ accept: 'application/pdf' });
    });

    test('a withheld strategy is not asked to refresh', async () => {
        const refresh = vi.fn();
        const auth: AuthStrategy = {
            apply: (req) => {
                req.headers['authorization'] = 'T';
            },
            shouldRefresh: (res) => res.status === 401,
            refresh,
        };
        const run = (item: DownloadRequest): Promise<ItemResult[]> =>
            downloadAll([item], {
                defaults: {
                    baseUrl: HOME,
                    auth,
                    adapter: wire({ status: 401 }).adapter,
                },
            }).done;
        await run(`${OTHER}/a`);
        expect(refresh).not.toHaveBeenCalled();
        await run({ path: '/a' });
        expect(refresh).toHaveBeenCalledTimes(1);
    });

    test('credentials with no origin to go to are reported at construction', async () => {
        const warn = vi.spyOn(console, 'warn').mockReturnValue(undefined);
        const auth = bearer(() => 'SHARED');
        expect(await send(`${HOME}/a`, { auth })).toEqual({});
        expect(warn).toHaveBeenCalledTimes(1);
        await send(`${HOME}/a`, { auth }, { trusted: HOME });
        await send(`${HOME}/a`, { headers: { accept: '*/*' } });
        expect(warn).toHaveBeenCalledTimes(1);
        warn.mockRestore();

        expect(() => new DownloadManager({ trusted: 'api.test' })).toThrow(
            /bad trusted/,
        );
    });
});

describe('dedupe shares a request only between items that ask for the same thing', () => {
    // Every item is in flight together, so whatever may be shared is.
    const run = async (
        items: DownloadRequest[],
        defaults: Partial<StitchConfig> = {},
    ): Promise<{ results: ItemResult[]; sent: AdapterRequest[] }> => {
        const { adapter, sent, release } = wire({ hold: true });
        const batch = downloadAll(items, {
            concurrency: items.length,
            dedupe: true,
            defaults: { ...defaults, adapter },
        });
        await tick();
        release();
        return { results: await batch, sent };
    };
    const url = `${HOME}/file`;

    test('different headers are different requests, with and without an id', async () => {
        for (const id of [{}, { id: 'file' }]) {
            const { results, sent } = await run([
                { ...id, url, headers: { authorization: 'A' } },
                { ...id, url, headers: { authorization: 'B' } },
            ]);
            expect(sent).toHaveLength(2);
            expect(await text(results[0])).toBe(`${url}|A`);
            expect(await text(results[1])).toBe(`${url}|B`);
        }
    });

    test('equal headers still share, whatever their spelling and order', async () => {
        const { sent } = await run([
            { url, headers: { Authorization: 'A', 'x-b': '1' } },
            { url, headers: { 'X-B': '1', authorization: 'A' } },
        ]);
        expect(sent).toHaveLength(1);
    });

    test('`auth` is compared by reference', async () => {
        const a = bearer(() => 'A');
        const b = bearer(() => 'B');
        const { results, sent } = await run([
            { url, auth: a },
            { url, auth: b },
            { url, auth: a },
        ]);
        expect(sent).toHaveLength(2);
        expect(await text(results[1])).toBe(`${url}|Bearer B`);
        expect(await text(results[2])).toBe(`${url}|Bearer A`);
    });

    test('an endpoint that comes from `extends` counts', async () => {
        const { results, sent } = await run([
            { extends: { url: `${HOME}/1` } },
            { extends: { url: `${HOME}/2` } },
            { extends: { url: `${HOME}/2` } },
        ]);
        expect(sent).toHaveLength(2);
        expect(await text(results[0])).toContain('/1|');
        expect(await text(results[2])).toContain('/2|');
    });

    test('items without an endpoint are never shared', async () => {
        const { sent } = await run([{}, {}]);
        expect(sent).toHaveLength(2);
    });

    test('an id is not equal to a URL, nor the id 1 to the id "1"', async () => {
        const { results, sent } = await run([
            { id: url, url: `${HOME}/private` },
            url,
            { id: 1, url: `${HOME}/one` },
            { id: '1', url: `${HOME}/other` },
        ]);
        expect(sent).toHaveLength(4);
        expect(await text(results[1])).toContain('/file|');
        expect(await text(results[3])).toContain('/other|');
    });

    test('how hard to try is not compared', async () => {
        const { sent } = await run([
            { url, retry: { attempts: 3 } },
            { url, retry: { attempts: 5 }, timeout: '5s' },
        ]);
        expect(sent).toHaveLength(1);
    });

    test('a template operator is not read as a query', async () => {
        const { sent } = await run([{ path: '/x{?b}' }, { path: '/x{?b}=' }], {
            baseUrl: HOME,
        });
        expect(sent).toHaveLength(2);
    });
});

describe('item ids', () => {
    test('a generated id never takes one that is in use', async () => {
        const { adapter } = wire();
        const mgr = new DownloadManager({
            concurrency: 1,
            defaults: { baseUrl: HOME, adapter },
        });
        const handles = [
            mgr.add({ id: 1, path: '/first' }),
            mgr.add({ path: '/second' }),
            mgr.add({ id: 1, path: '/third' }),
            mgr.add({ path: '/fourth' }),
        ];
        const results = await Promise.all(handles.map((h) => h.done));
        expect(new Set(handles.map((h) => h.id)).size).toBe(4);
        expect(await Promise.all(results.map(text))).toEqual(
            ['first', 'second', 'third', 'fourth'].map(
                (p) => `${HOME}/${p}|undefined`,
            ),
        );
        await mgr.drained();
    });

    test('the default id is the URL without its secrets', async () => {
        const signed = `${HOME}/a.pdf?page=2&X-Amz-Signature=`;
        const seen: unknown[] = [];
        const results = await downloadAll(
            [`${signed}S1`, { url: `${signed}S2` }, `${HOME}/plain?page=1`],
            {
                defaults: { adapter: wire().adapter },
                onItemStart: (id) => seen.push(id),
            },
        );
        expect(results.map((r) => r.id)).toEqual([
            `${signed}REDACTED`,
            1,
            `${HOME}/plain?page=1`,
        ]);
        expect(JSON.stringify(seen)).not.toMatch(/S1|S2/);
        // The request itself carries the real one.
        expect(await text(results[0])).toContain('X-Amz-Signature=S1');
    });

    test('a config that throws rejects its own item and frees the slot', async () => {
        const broken = {
            url: `${HOME}/a`,
            retry: { backoff: 'nope' },
        } as unknown as DownloadRequest;
        const results = await downloadAll([broken, `${HOME}/b`], {
            concurrency: 1,
            defaults: { adapter: wire().adapter },
        });
        expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled']);
    });
});

describe('what a long-lived manager holds on to', () => {
    test('the external signal is listened to only while there is work', async () => {
        const { signal } = new AbortController();
        const on = vi.spyOn(signal, 'addEventListener');
        const off = vi.spyOn(signal, 'removeEventListener');
        const { adapter } = wire();
        const mgr = new DownloadManager({ signal, defaults: { adapter } });
        expect(on).not.toHaveBeenCalled();

        await mgr.add(`${HOME}/a`).done;
        await mgr.drained();
        expect(on).toHaveBeenCalledTimes(1);
        expect(off.mock.lastCall).toEqual(on.mock.lastCall);
    });

    test('a signal still cancels work that is added after a drain', async () => {
        const ctrl = new AbortController();
        const { adapter, release } = wire({ hold: true });
        const mgr = new DownloadManager({
            signal: ctrl.signal,
            concurrency: 1,
            defaults: { adapter },
        });
        await mgr.add({ url: `${HOME}/a`, adapter: wire().adapter }).done;
        await mgr.drained();
        const later = [mgr.add(`${HOME}/b`), mgr.add(`${HOME}/c`)];
        await tick();
        ctrl.abort();
        const late = mgr.add(`${HOME}/d`);
        for (const { done } of [...later, late])
            expect((await done).status).toBe('cancelled');
        await mgr.drained();
        release();
    });

    test('forget releases settled items and leaves the others', async () => {
        const { adapter, release } = wire({ hold: true });
        const mgr = new DownloadManager({ defaults: { adapter } });
        const quick = wire().adapter;
        const a = mgr.add({ id: 'a', url: `${HOME}/a`, adapter: quick });
        const b = mgr.add({ id: 'b', url: `${HOME}/b`, adapter: quick });
        mgr.add({ id: 'c', url: `${HOME}/c` });
        await Promise.all([a.done, b.done]);

        mgr.forget('a');
        mgr.forget('c'); // still in flight
        expect(mgr.snapshot().items.map((i) => i.id)).toEqual(['b', 'c']);
        expect(mgr.snapshot().progress).toMatchObject({
            completed: 2,
            count: 3,
        });
        expect(await text(await a.done)).toContain('/a|'); // the handle keeps its own result

        // A released id is free again, and the old handle does not reach the new item.
        const again = mgr.add({ id: 'a', url: `${HOME}/a2`, adapter: quick });
        expect(again.id).toBe('a');
        a.cancel();
        expect(await text(await again.done)).toContain('/a2|');

        release();
        expect((await mgr.results()).map((r) => r.id)).toEqual(['b', 'c', 'a']);
        mgr.forget();
        expect(await mgr.results()).toEqual([]);
    });
});

describe('limits on one item', () => {
    // Reports `chunks` of 10 bytes each, then answers; stops when it is aborted.
    const drip =
        (chunks: number, total?: number): Adapter =>
        async (req) => {
            for (let n = 1; n <= chunks; n++) {
                req.onProgress?.({
                    direction: 'download',
                    loaded: n * 10,
                    ...(total !== undefined ? { total } : {}),
                });
                await Promise.resolve();
                req.signal?.throwIfAborted();
            }
            return {
                status: 200,
                headers: {},
                body: new Blob(['x'.repeat(chunks * 10)]),
            };
        };
    const one = async (
        adapter: Adapter,
        opts: BatchOptions,
    ): Promise<ItemResult> => {
        const [result] = await downloadAll([`${HOME}/a`], {
            ...opts,
            defaults: { ...opts.defaults, adapter },
        });
        return result!;
    };

    test('`body` cuts an item that grows past it, or declares more', async () => {
        const seen: number[] = [];
        const onItemProgress: BatchOptions['onItemProgress'] = (_id, p) => {
            seen.push(p.loaded);
        };
        for (const body of [45, { max: '45b' }]) {
            const r = await one(drip(100), { body, onItemProgress });
            expect(r).toMatchObject({ code: 'TOO_LARGE', retryable: false });
            const { error } = r as Extract<ItemResult, { status: 'rejected' }>;
            expect(error).toBeInstanceOf(DownloadTooLargeError);
            expect(error).toBeInstanceOf(StitchError);
            expect(error).toMatchObject({ max: 45 });
            expect(seen.splice(0)).toEqual([10, 20, 30, 40]);
        }
        expect(
            await one(drip(100, 1000), { body: 45, onItemProgress }),
        ).toMatchObject({ code: 'TOO_LARGE' });
        expect(seen).toEqual([]);
    });

    test('`body` holds for an adapter that reports no progress', async () => {
        const silent: Adapter = () =>
            Promise.resolve({
                status: 200,
                headers: {},
                body: new Blob(['x'.repeat(50)]),
            });
        expect(await one(silent, { body: 45 })).toMatchObject({
            code: 'TOO_LARGE',
        });
        expect((await one(silent, { body: 50 })).status).toBe('fulfilled');
    });

    test('by default an item over 1 GiB is refused; `Infinity` lifts the limit', async () => {
        const huge = drip(1, 1024 ** 3 + 1);
        expect(await one(huge, {})).toMatchObject({ code: 'TOO_LARGE' });
        expect((await one(huge, { body: Infinity })).status).toBe('fulfilled');
        expect((await one(drip(1, 1024 ** 3), {})).status).toBe('fulfilled');
    });

    test('every item that shares a cut request settles with the reason', async () => {
        const results = await downloadAll([`${HOME}/a`, `${HOME}/a`], {
            dedupe: true,
            body: 45,
            defaults: { adapter: drip(100) },
        });
        for (const r of results)
            expect(r).toMatchObject({ status: 'rejected', code: 'TOO_LARGE' });
    });

    test('a silent response is cut after five minutes by default', async () => {
        const clock = manualClock(0);
        const { adapter } = wire({ hold: true });
        const batch = downloadAll([`${HOME}/a`], {
            clock,
            defaults: { adapter },
        });
        await clock.advance('299s');
        await tick();
        expect(batch.snapshot().items[0]?.phase).toBe('active');
        await clock.advance('1s');
        expect((await batch)[0]).toMatchObject({
            code: 'IDLE_TIMEOUT',
            error: { idle: 300_000 },
        });
    });

    test('`idle: Infinity` sets no timer', async () => {
        const clock = manualClock(0);
        const setTimer = vi.spyOn(clock, 'setTimer');
        await downloadAll([`${HOME}/a`], {
            clock,
            idle: Infinity,
            defaults: { adapter: wire().adapter },
        });
        expect(setTimer).not.toHaveBeenCalled();
    });

    test('an item without a `timeout` is bounded by one hour in total', async () => {
        const start = Date.now();
        const now = vi.spyOn(Date, 'now');
        const slow: Adapter = (req) => {
            now.mockReturnValue(start + 3_600_001); // the hour is over
            return wire({ status: 503 }).adapter(req);
        };
        const run = async (
            timeout: Partial<StitchConfig>,
        ): Promise<ItemResult> => {
            now.mockReturnValue(start);
            return one(slow, {
                defaults: { retry: { attempts: 2 }, ...timeout },
            });
        };
        try {
            expect(await run({})).toMatchObject({
                status: 'rejected',
                error: {
                    message: expect.stringMatching(/timed out/) as string,
                },
            });
            expect(await run({ timeout: { total: '2h' } })).toMatchObject({
                error: { status: 503 },
            });
        } finally {
            now.mockRestore();
        }
    });
});
