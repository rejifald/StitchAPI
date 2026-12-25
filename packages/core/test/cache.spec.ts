// Engine-level cache + coalescing behaviour (ADR 0003) driven through the public `stitch`/`seam`
// surfaces against a counting adapter — so "served from cache" is observable as "the origin was
// not called again". Covers hit/miss, TTL, in-process coalescing, exact + bulk invalidation, LRU
// eviction, the `sensitive` bypass, principal scope isolation, re-validate-on-hit + the
// `version` fast path, and the cacheable-method gate (GraphQL opt-in).
import { graphql, memoryStore, seam, stitch } from '../src';
import type {
    Adapter,
    AdapterRequest,
    CacheOptions,
    StitchConfig,
    StitchInput,
} from '../src';
import { fingerprinters } from '../src/fingerprint';
import type { SchemaFingerprinter } from '../src/fingerprint';
import { sse, sseSurface } from '../src/sse';
import type { StandardSchemaV1 } from '../src/standard-schema';
import { stream } from '../src/stream';
import { manualClock } from '../src/testing';
import { streamAdapter, streamOf, streamThenError } from './support/streams';

import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

// A minimal Standard Schema carrying an inspectable `__desc` (mirrors fingerprint.spec). It rides
// through `toValidator`, which preserves it as the Validator's non-enumerable `source` so the cache
// can fingerprint it; `~standard.validate` accepts the value unchanged.
function fpSchema(
    desc: unknown,
    vendor = 'test',
): StandardSchemaV1 & { __desc: unknown } {
    return {
        '~standard': {
            version: 1,
            vendor,
            validate: (value: unknown) => ({ value }),
        },
        __desc: desc,
    };
}

// Reference strategy: distinct `__desc` → distinct token; ABSTAINS (value null) on `{ opaque }`.
const testFingerprinter: SchemaFingerprinter = {
    vendor: 'test',
    range: '*',
    fingerprint(schema) {
        const desc = (schema as { __desc?: unknown }).__desc;
        if (desc && typeof desc === 'object' && 'opaque' in desc)
            return { token: null, strength: 'strong' };
        return { token: JSON.stringify(desc), strength: 'strong' };
    },
};

// Drain a stitch's event stream and collect the `cache`-phase trace details (hit/miss/bypass/…).
async function cacheTrace(
    run: AsyncIterable<{ type: string; phase?: string; detail?: string }>,
): Promise<string[]> {
    const details: string[] = [];
    for await (const ev of run)
        if (ev.type === 'progress' && ev.phase === 'cache' && ev.detail)
            details.push(ev.detail);
    return details;
}

// An adapter that counts origin calls and returns a JSON body. `body(callNo, req)` defaults to
// `{ n: callNo }`, so a stable cached response still lets a test prove freshness by call count.
function counting(opts?: {
    body?: (callNo: number, req: { url: string; method: string }) => unknown;
    headers?: Record<string, string>;
    delay?: number;
    failCall?: number;
}): { adapter: Adapter; calls: () => number } {
    let calls = 0;
    const adapter: Adapter = async (req) => {
        const n = (calls += 1);
        if (opts?.delay) await sleep(opts.delay);
        if (opts?.failCall === n) throw new Error(`origin failed on call ${n}`);
        return {
            status: 200,
            headers: opts?.headers ?? {},
            body: opts?.body
                ? opts.body(n, { url: req.url, method: req.method })
                : { n },
        };
    };
    return { adapter, calls: () => calls };
}

const URL = 'https://api.test/resource';

describe('cache — hit / miss', () => {
    test('a second identical call is served from cache (origin called once)', async () => {
        const { adapter, calls } = counting();
        const s = stitch({
            url: URL,
            adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app' },
        });
        expect(await s()).toEqual({ n: 1 });
        expect(await s()).toEqual({ n: 1 }); // same value, no second origin call
        expect(calls()).toBe(1);
    });

    test('distinct inputs derive distinct keys (separate entries)', async () => {
        const { adapter, calls } = counting();
        const s = stitch({
            url: URL,
            adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app' },
        });
        await s({ query: { id: 1 } });
        await s({ query: { id: 2 } });
        expect(calls()).toBe(2);
        await s({ query: { id: 1 } }); // hit
        expect(calls()).toBe(2);
    });

    test('vary accepts a bare string as a one-element list (P7)', async () => {
        // `vary: 'accept-language'` ≡ `vary: ['accept-language']` — the `T | T[]` widening
        // (CONTRACT.md P7). The named header is folded into the key, so two languages are distinct
        // entries (two origin calls) while a repeat of the first is a hit.
        const { adapter, calls } = counting();
        const s = stitch({
            url: URL,
            adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app', vary: 'accept-language' },
        });
        await s({ headers: { 'accept-language': 'en' } });
        await s({ headers: { 'accept-language': 'fr' } });
        expect(calls()).toBe(2); // different vary value → distinct keys
        await s({ headers: { 'accept-language': 'en' } }); // hit on the 'en' entry
        expect(calls()).toBe(2);
    });

    test('an entry expires after its ttl', async () => {
        const { adapter, calls } = counting();
        const s = stitch({
            url: URL,
            adapter,
            trace: false,
            cache: { ttl: 30, tenancy: 'app' },
        });
        await s();
        await s();
        expect(calls()).toBe(1);
        await sleep(60);
        await s(); // ttl lapsed → refetch
        expect(calls()).toBe(2);
    });

    test('a non-cacheable method (default GET/HEAD set) is never cached', async () => {
        const { adapter, calls } = counting();
        const s = stitch({
            url: URL,
            method: 'POST',
            adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app' },
        });
        await s();
        await s();
        expect(calls()).toBe(2);
    });
});

describe('cache — in-process coalescing', () => {
    test('N concurrent identical callers collapse onto one origin call', async () => {
        const { adapter, calls } = counting({ delay: 40 });
        const s = stitch({
            url: URL,
            adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app' },
        });
        const results = await Promise.all([s(), s(), s(), s(), s()]);
        for (const r of results) expect(r).toEqual({ n: 1 });
        expect(calls()).toBe(1);
    });

    test('a leader failure is NOT shared — each waiter re-runs independently', async () => {
        // Only the first origin call fails; the leader rejects, and the two followers proceed on
        // their own (each making its own call), so failure never fans out to the waiters.
        const { adapter, calls } = counting({ delay: 30, failCall: 1 });
        const s = stitch({
            url: URL,
            adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app' },
        });
        const settled = await Promise.allSettled([s(), s(), s()]);
        const rejected = settled.filter((r) => r.status === 'rejected');
        expect(rejected).toHaveLength(1); // exactly the leader
        expect(calls()).toBe(3); // leader + two independent re-runs
    });

    test('a LONE failing leader leaves no unhandled rejection (#670)', async () => {
        // The leader rejects the coalescer's shared promise to release its waiters — but with no
        // concurrent caller there ARE no waiters, so nothing attaches a handler and the rejection
        // goes unobserved → Node's default `--unhandled-rejections=throw` kills the process, on a
        // failure the caller HANDLED. This must be a single sequential call: a burst (the shape
        // every other test in this block uses) has a follower whose `await` catches the rejection
        // and hides the bug, which is why the leader-failure test above never caught it.
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
            unhandled.push(reason);
        };
        process.on('unhandledRejection', onUnhandled);
        let ok: boolean;
        try {
            const { adapter, calls } = counting({ failCall: 1 });
            const s = stitch({
                url: URL,
                adapter,
                trace: false,
                cache: { ttl: '60s', tenancy: 'app' },
            });
            ok = (await s.safe()).ok;
            expect(calls()).toBe(1);
            // Let the leader's rejected shared promise reach the end of a turn, which is where an
            // unobserved rejection is reported.
            await sleep(0);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
        expect(ok).toBe(false); // the caller handled it, honestly
        expect(unhandled).toEqual([]); // …and paid nothing for having handled it
    });

    test('coalesce:false disables collapsing (still caches)', async () => {
        const { adapter, calls } = counting({ delay: 40 });
        const s = stitch({
            url: URL,
            adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app', coalesce: false },
        });
        await Promise.all([s(), s(), s()]); // not collapsed
        expect(calls()).toBe(3);
        await s(); // but the cache is warm now
        expect(calls()).toBe(3);
    });
});

// Identical concurrent calls share one request, and each caller can leave it on its own (ADR 0003
// decision 6). The transport answers only when told to, so "before the response arrives" is a fact
// of the test and not a race.
describe('cache — aborting a call that shares a request (#705)', () => {
    interface Sent {
        req: AdapterRequest;
        answer(body: unknown, status?: number): void;
        fail(err: Error): void;
    }

    /** Holds every request until the test answers it. An abort rejects it, unless `deaf`. */
    function held(deaf = false): { adapter: Adapter; sent: Sent[] } {
        const sent: Sent[] = [];
        const adapter: Adapter = (req) =>
            new Promise((resolve, reject) => {
                sent.push({
                    req,
                    answer: (body, status = 200) => {
                        resolve({ status, headers: {}, body });
                    },
                    fail: reject,
                });
                if (!deaf)
                    req.signal?.addEventListener('abort', () => {
                        reject(req.signal?.reason as Error);
                    });
            });
        return { adapter, sent };
    }

    // Everything between a call and its request is promise jobs, so one turn is enough to join.
    const turn = (): Promise<void> =>
        new Promise((resolve) => setImmediate(resolve));

    /** Start one call and wait until it has sent, or joined, the request. */
    async function start<T>(
        call: (input: StitchInput) => PromiseLike<T>,
        input: StitchInput = {},
    ): Promise<{ result: Promise<T>; abort: (why: string) => Error }> {
        const ctrl = new AbortController();
        const result = Promise.resolve(call({ signal: ctrl.signal, ...input }));
        result.catch(() => undefined);
        await turn();
        return {
            result,
            abort: (why) => {
                const reason = new Error(why);
                ctrl.abort(reason);
                return reason;
            },
        };
    }

    function shared(config: Partial<StitchConfig> = {}, deaf = false) {
        const { adapter, sent } = held(deaf);
        const call = stitch({
            url: URL,
            adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app' },
            ...config,
        } as StitchConfig);
        return { call, sent };
    }

    test('a follower that aborts leaves at once, and the others notice nothing', async () => {
        const { call, sent } = shared();
        const leader = await start(call);
        const quitter = await start(call);
        const follower = await start(call);

        const reason = quitter.abort('follower left');
        await expect(quitter.result).rejects.toMatchObject({ cause: reason });

        sent[0]?.answer({ n: 1 });
        expect(await leader.result).toEqual({ n: 1 });
        expect(await follower.result).toEqual({ n: 1 });
        expect(sent).toHaveLength(1);
    });

    test('a leader that aborts leaves at once, and the request goes on for the follower', async () => {
        const { call, sent } = shared();
        const leader = await start(call);
        const follower = await start(call);

        const reason = leader.abort('leader left');
        await expect(leader.result).rejects.toMatchObject({ cause: reason });
        expect(sent[0]?.req.signal?.aborted).toBe(false);

        sent[0]?.answer({ n: 1 });
        expect(await follower.result).toEqual({ n: 1 });
        expect(await call()).toEqual({ n: 1 }); // cached as usual
        expect(sent).toHaveLength(1);
    });

    test('a call that arrives after the leader left joins the request still under way', async () => {
        const { call, sent } = shared();
        const leader = await start(call);
        const follower = await start(call);
        leader.abort('leader left');
        const late = await start(call);
        follower.abort('follower left'); // `late` alone keeps it alive now

        sent[0]?.answer({ n: 1 });
        expect(await late.result).toEqual({ n: 1 });
        expect(sent).toHaveLength(1);
    });

    test('when every caller aborts the request is aborted, and the next call sends its own', async () => {
        const { call, sent } = shared();
        const leader = await start(call);
        const follower = await start(call);

        leader.abort('leader left');
        expect(sent[0]?.req.signal?.aborted).toBe(false);
        const last = follower.abort('follower left');
        expect(sent[0]?.req.signal?.aborted).toBe(true);
        expect(sent[0]?.req.signal?.reason).toBe(last);
        await expect(leader.result).rejects.toThrow('leader left');
        await expect(follower.result).rejects.toThrow('follower left');

        const next = await start(call);
        expect(sent).toHaveLength(2);
        sent[1]?.answer({ n: 2 });
        expect(await next.result).toEqual({ n: 2 });
    });

    test('an answer to a request every caller left is not cached, nor given to the next call', async () => {
        // The transport ignores the abort, so the abandoned request still comes back.
        const { call, sent } = shared({}, true);
        const lone = await start(call);
        lone.abort('gone');
        await expect(lone.result).rejects.toThrow('gone');

        const next = await start(call);
        expect(sent).toHaveLength(2);
        sent[0]?.answer({ n: 1 });
        await turn();
        const follower = await start(call); // still finds the second request, and no cache entry
        expect(sent).toHaveLength(2);
        sent[1]?.answer({ n: 2 });
        expect(await next.result).toEqual({ n: 2 });
        expect(await follower.result).toEqual({ n: 2 });
        expect(await call()).toEqual({ n: 2 });
    });

    test('the leader aborts and the request then fails: the follower re-runs once', async () => {
        const { call, sent } = shared();
        const leader = await start(call);
        const follower = await start(call);
        leader.abort('leader left');

        sent[0]?.fail(new Error('socket reset'));
        await turn();
        expect(sent).toHaveLength(2);
        sent[1]?.answer({ n: 2 });
        expect(await follower.result).toEqual({ n: 2 });
        await expect(leader.result).rejects.toThrow('leader left');
        expect(sent).toHaveLength(2);
    });

    test('a caller without a signal keeps the request when every other caller aborts', async () => {
        const { call, sent } = shared();
        const leader = await start(call);
        const steady = Promise.resolve(call());
        await turn();
        const follower = await start(call);
        leader.abort('leader left');
        follower.abort('follower left');
        expect(sent[0]?.req.signal?.aborted).toBe(false);

        sent[0]?.answer({ n: 1 });
        expect(await steady).toEqual({ n: 1 });
        expect(sent).toHaveLength(1);
    });

    test('a call whose signal is already aborted never joins', async () => {
        const { call, sent } = shared();
        const reason = new Error('too late');
        const gone = { signal: AbortSignal.abort(reason) };
        await expect(call(gone)).rejects.toMatchObject({ cause: reason });
        expect(sent).toHaveLength(0);

        const leader = await start(call);
        await expect(call(gone)).rejects.toMatchObject({ cause: reason });
        expect(sent[0]?.req.signal?.aborted).toBe(false);
        sent[0]?.answer({ n: 1 });
        expect(await leader.result).toEqual({ n: 1 });
        expect(sent).toHaveLength(1);
    });

    test('a leader that aborts while it waits for a throttle slot leaves the follower its place', async () => {
        const { call, sent } = shared({
            url: `${URL}/{id}`,
            throttle: { concurrency: 1 },
        });
        const busy = await start(call, { params: { id: 1 } });
        const leader = await start(call, { params: { id: 2 } });
        const follower = await start(call, { params: { id: 2 } });
        expect(sent).toHaveLength(1);

        leader.abort('leader left');
        await expect(leader.result).rejects.toThrow('leader left');
        expect(sent).toHaveLength(1); // still queued

        sent[0]?.answer({ n: 1 });
        await busy.result;
        await turn();
        expect(sent).toHaveLength(2);
        sent[1]?.answer({ n: 2 });
        expect(await follower.result).toEqual({ n: 2 });
    });

    test("the request keeps the leader's timeout.total; a follower it fails re-runs on its own", async () => {
        const clock = manualClock();
        const { call, sent } = shared({ clock, timeout: { total: '30s' } });
        const leader = await start(call);
        const follower = await start(call);
        leader.abort('leader left');

        await clock.advance(30_000);
        await turn();
        expect(sent).toHaveLength(2);
        sent[1]?.answer({ n: 2 });
        expect(await follower.result).toEqual({ n: 2 });
    });

    test("an aborted leader's stream ends in one error, then done", async () => {
        const { call, sent } = shared();
        const ctrl = new AbortController();
        const types: string[] = [];
        const reading = (async () => {
            for await (const ev of call.stream({ signal: ctrl.signal }))
                types.push(ev.type);
        })();
        await turn();
        const follower = await start(call);
        ctrl.abort(new Error('leader left'));
        await reading;
        const closed = [...types];
        expect(closed.slice(-2)).toEqual(['error', 'done']);
        expect(closed.filter((t) => t === 'error' || t === 'result')).toEqual([
            'error',
        ]);

        // What is left of the run adds nothing to a stream that has ended.
        sent[0]?.answer({ n: 1 });
        await follower.result;
        expect(types).toEqual(closed);
    });

    test('a leader that aborts without reading on still lets the request finish', async () => {
        // The reader holds an event when it aborts, and never asks for the next one.
        const { call, sent } = shared();
        const ctrl = new AbortController();
        const events = call.stream({ signal: ctrl.signal });
        let ev = await events.next();
        while (
            !ev.done &&
            !(ev.value.type === 'progress' && ev.value.phase === 'request')
        )
            ev = await events.next();
        const follower = await start(call);
        expect(sent).toHaveLength(0); // paused before the send

        ctrl.abort(new Error('leader left'));
        await turn();
        expect(sent).toHaveLength(1);
        sent[0]?.answer({ n: 1 });
        expect(await follower.result).toEqual({ n: 1 });

        await events.return(undefined); // leaving late changes nothing
        expect(await call()).toEqual({ n: 1 });
        expect(sent).toHaveLength(1);
    });

    test('a reader that aborts once it has the result still leaves it cached', async () => {
        const { call, sent } = shared();
        const ctrl = new AbortController();
        const reading = (async () => {
            for await (const ev of call.stream({ signal: ctrl.signal }))
                if (ev.type === 'result') {
                    ctrl.abort();
                    break;
                }
        })();
        await turn();
        sent[0]?.answer({ n: 1 });
        await reading;
        expect(await call()).toEqual({ n: 1 });
        expect(sent).toHaveLength(1);
    });

    test("an aborted leader's onProgress stops", async () => {
        const { call, sent } = shared();
        const seen: number[] = [];
        const leader = await start(call, {
            onProgress: (p) => {
                seen.push(p.loaded);
            },
        });
        const follower = await start(call);
        sent[0]?.req.onProgress?.({ loaded: 1, direction: 'download' });
        leader.abort('leader left');
        sent[0]?.req.onProgress?.({ loaded: 2, direction: 'download' });
        expect(seen).toEqual([1]);

        sent[0]?.answer({ n: 1 });
        await follower.result;
    });

    test('a run whose callers have all left never becomes an unhandled rejection', async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
            unhandled.push(reason);
        };
        process.on('unhandledRejection', onUnhandled);
        try {
            const { call, sent } = shared({}, true);
            const leader = await start(call);
            const follower = await start(call);
            leader.abort('leader left');
            follower.abort('follower left');
            await expect(leader.result).rejects.toThrow('leader left');
            await expect(follower.result).rejects.toThrow('follower left');
            sent[0]?.fail(new Error('socket reset'));
            await turn();
            await sleep(0);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
        expect(unhandled).toEqual([]);
    });
});

describe('cache — a handled failure does not kill the process (#670)', () => {
    // The in-process guard above asserts that no `unhandledRejection` EVENT fires. What a caller
    // actually experiences is the exit code — and a test runner installs handlers of its own, so
    // an in-process assertion can pass while the same code would still terminate a real program.
    // This settles the claim where it is made: a bare `node`, no flags, so the default
    // `--unhandled-rejections=throw` is in force, running the issue's reproduction verbatim.
    //
    // The library is bundled from `src/` with esbuild — already a devDependency, and already how
    // `scripts/bundle-size.mjs` measures — so the child runs the WORKING TREE and the test needs
    // no `pnpm build` to have happened first.
    test('the issue’s reproduction exits 0 and reaches the line after the call', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'stitch-cache-670-'));
        try {
            const esbuild = createRequire(import.meta.url)(
                'esbuild',
            ) as typeof import('esbuild');
            esbuild.buildSync({
                entryPoints: [
                    join(import.meta.dirname, '..', 'src', 'index.ts'),
                ],
                outfile: join(dir, 'stitchapi.mjs'),
                bundle: true,
                format: 'esm',
                platform: 'node',
                external: ['node:*'],
                define: { __PKG_VERSION__: '"0.0.0-test"' },
                logLevel: 'silent',
            });
            await writeFile(
                join(dir, 'repro.mjs'),
                `import { stitch } from './stitchapi.mjs';\n` +
                    `const failing = async () => ({ status: 503, headers: {}, body: {} });\n` +
                    `const getThing = stitch({\n` +
                    `    url: 'https://api.vendor.test/v1/things/1',\n` +
                    `    adapter: failing,\n` +
                    `    trace: false,\n` +
                    `    cache: { ttl: '60s' },\n` +
                    `});\n` +
                    `const r = await getThing.safe();\n` +
                    `console.log('handled: ok=' + r.ok);\n` +
                    `await new Promise((res) => setTimeout(res, 50));\n` +
                    `console.log('STILL ALIVE');\n`,
                'utf8',
            );

            // Hermetic: a NODE_OPTIONS inherited from the runner could set
            // `--unhandled-rejections=warn` and make this pass for the wrong reason.
            const env = { ...process.env };
            delete env['NODE_OPTIONS'];

            const child = spawn(process.execPath, [join(dir, 'repro.mjs')], {
                stdio: ['ignore', 'pipe', 'pipe'],
                env,
            });
            let stdout = '';
            let stderr = '';
            child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
            child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
            const code = await new Promise<number | null>((resolve) =>
                child.on('close', resolve),
            );

            expect(stdout).toContain('handled: ok=false'); // `.safe()` was honest…
            expect(stdout).toContain('STILL ALIVE'); // …and the program outlived it
            expect(stderr).not.toContain('cache: leader run failed');
            expect(code).toBe(0);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    }, 60_000);
});

describe('cache — invalidation', () => {
    test('handle.invalidate(input) is an exact eviction', async () => {
        const { adapter, calls } = counting();
        const s = stitch({
            url: URL,
            adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app' },
        });
        await s({ query: { id: 1 } });
        await s({ query: { id: 2 } });
        expect(calls()).toBe(2);

        await s.invalidate({ query: { id: 1 } });
        await s({ query: { id: 1 } }); // evicted → refetch
        await s({ query: { id: 2 } }); // still cached
        expect(calls()).toBe(3);
    });

    test('stitch.cache.invalidate() bulk-evicts every entry (generation bump)', async () => {
        const { adapter, calls } = counting();
        const s = stitch({
            url: URL,
            adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app' },
        });
        await s({ query: { id: 1 } });
        await s({ query: { id: 2 } });
        expect(calls()).toBe(2);

        await s.cache.invalidate();
        await s({ query: { id: 1 } });
        await s({ query: { id: 2 } });
        expect(calls()).toBe(4); // both buckets gone
    });

    test('seam.invalidate() bulk-evicts across the shared store', async () => {
        const { adapter, calls } = counting();
        const api = seam({
            baseUrl: 'https://api.test',
            adapter,
            trace: false,
        });
        const users = api.stitch({
            path: '/users',
            cache: { ttl: '60s', tenancy: 'app' },
        });
        await users();
        await users();
        expect(calls()).toBe(1);

        await api.invalidate(); // cache-wide
        await users();
        expect(calls()).toBe(2);
    });

    test('seam.invalidate(stitch) targets one member', async () => {
        const { adapter, calls } = counting();
        const api = seam({
            baseUrl: 'https://api.test',
            adapter,
            trace: false,
        });
        const users = api.stitch({
            path: '/users',
            cache: { ttl: '60s', tenancy: 'app' },
        });
        const orders = api.stitch({
            path: '/orders',
            cache: { ttl: '60s', tenancy: 'app' },
        });
        await users();
        await orders();
        expect(calls()).toBe(2);

        await api.invalidate(users); // only users
        await users(); // refetch
        await orders(); // still cached
        expect(calls()).toBe(3);
    });

    test('cache.keyOf(input) exposes the derived opaque key', async () => {
        const { adapter } = counting();
        const s = stitch({
            url: URL,
            adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app' },
        });
        const k1 = await s.cache.keyOf({ query: { id: 1 } });
        const k2 = await s.cache.keyOf({ query: { id: 1 } });
        const k3 = await s.cache.keyOf({ query: { id: 2 } });
        expect(k1).toMatch(/^[0-9a-f]{32}$/);
        expect(k1).toBe(k2);
        expect(k1).not.toBe(k3);
    });
});

describe('cache — LRU bound', () => {
    test('entries evicts the least-recently-used entry', async () => {
        const { adapter, calls } = counting();
        const s = stitch({
            url: URL,
            adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app', entries: 2 },
        });
        await s({ query: { id: 1 } }); // 1
        await s({ query: { id: 2 } }); // 2
        await s({ query: { id: 3 } }); // 3 → evicts id:1
        expect(calls()).toBe(3);

        await s({ query: { id: 1 } }); // evicted → refetch
        expect(calls()).toBe(4);
        await s({ query: { id: 3 } }); // still resident → hit
        expect(calls()).toBe(4);
    });

    test('a rejecting store at eviction does not crash the process (best-effort)', async () => {
        // A BYO async store (e.g. Redis) can transiently reject. Eviction is fire-and-forget
        // (`void store.set(oldest, undefined)`); without a `.catch` that rejection is an unhandled
        // promise rejection → Node ≥15 terminates the process, despite the "best-effort" intent.
        // Eviction is the only write whose value is `undefined` (a delete) on this call path, so a
        // store that rejects exactly those calls isolates the eviction hazard while normal
        // (defined-value) cache writes still succeed.
        const backing = memoryStore();
        const rejectingOnEvict: typeof backing = {
            ...backing,
            set: (key, value, ttl) =>
                value === undefined
                    ? Promise.reject(new Error('store down at eviction'))
                    : backing.set(key, value, ttl),
        };

        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
            unhandled.push(reason);
        };
        process.on('unhandledRejection', onUnhandled);
        try {
            const { adapter } = counting();
            const s = stitch({
                url: URL,
                adapter,
                trace: false,
                store: rejectingOnEvict,
                cache: { ttl: '60s', tenancy: 'app', entries: 1 },
            });
            // entries:1 → the second distinct key evicts the first via `store.set(oldest, undefined)`.
            await expect(s({ query: { id: 1 } })).resolves.toEqual({ n: 1 });
            await expect(s({ query: { id: 2 } })).resolves.toEqual({ n: 2 });
            // Let the fire-and-forget eviction promise settle so any unhandled rejection can surface.
            await new Promise((r) => setTimeout(r, 0));
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
        // Fails BEFORE the fix (the eviction rejection surfaces here); passes AFTER (`.catch` swallows it).
        expect(unhandled).toEqual([]);
    });
});

describe('cache — sensitive bypass', () => {
    test('sensitive:true never caches and never coalesces', async () => {
        const { adapter, calls } = counting({ delay: 30 });
        const s = stitch({
            url: URL,
            adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app' },
            sensitive: true,
        });
        await Promise.all([s(), s()]); // not coalesced
        expect(calls()).toBe(2);
        await s(); // not cached
        expect(calls()).toBe(3);
    });
});

describe('cache — scope isolation', () => {
    test('principal scope (default) never serves one principal another’s entry', async () => {
        const { adapter, calls } = counting();
        const api = seam({
            baseUrl: 'https://api.test',
            adapter,
            trace: false,
        });
        const def = { path: '/me', cache: { ttl: '60s' } }; // default tenancy: 'principal'
        const alice = api.as('alice').stitch(def);
        const bob = api.as('bob').stitch(def);

        await alice();
        await alice();
        expect(calls()).toBe(1); // alice cached
        await bob();
        expect(calls()).toBe(2); // bob is a different key → miss
        await bob();
        expect(calls()).toBe(2); // bob now cached too
    });

    test('scope:"app" shares one entry across principals', async () => {
        const { adapter, calls } = counting();
        const api = seam({
            baseUrl: 'https://api.test',
            adapter,
            trace: false,
        });
        const def = {
            path: '/pub',
            cache: { ttl: '60s', tenancy: 'app' as const },
        };
        const alice = api.as('alice').stitch(def);
        const bob = api.as('bob').stitch(def);

        await alice();
        expect(calls()).toBe(1);
        await bob(); // app scope → shares alice's entry
        expect(calls()).toBe(1);
    });
});

describe('cache — re-validate on hit vs version fast path', () => {
    test('fingerprint.fallback:"revalidate" self-heals a stale-shaped hit', async () => {
        // First origin call returns a string `n`; later calls return a number. A loose writer
        // (accept-anything predicate) caches the string; a strict reader (number predicate) sharing
        // the store + key re-validates on hit, finds it stale, evicts, and refetches a conforming
        // value. Both outputs are predicates — un-fingerprintable — so with fallback:
        // 'revalidate' both take policy 'revalidate' and share one (empty-fingerprint) bucket.
        const { adapter, calls } = counting({
            body: (n) => ({ n: n === 1 ? 'oops' : 7 }),
        });
        const store = memoryStore();
        const base = {
            url: URL,
            name: 'reval',
            adapter,
            store,
            trace: false as const,
            cache: {
                ttl: '60s',
                tenancy: 'app' as const,
                fingerprint: { fallback: 'revalidate' as const },
            },
        };
        const writer = stitch({
            ...base,
            output: (v: unknown): v is object => typeof v === 'object',
        });
        const reader = stitch({
            ...base,
            output: (v: unknown): v is { n: number } =>
                typeof (v as { n?: unknown }).n === 'number',
        });

        expect(await writer()).toEqual({ n: 'oops' }); // call 1, cached as-is
        expect(await reader()).toEqual({ n: 7 }); // hit fails revalidation → refetch (call 2)
        expect(calls()).toBe(2);
    });

    test('a hit that a validator rejects without an issue is refetched', async () => {
        const { adapter, calls } = counting();
        const store = memoryStore();
        const seen: unknown[] = [];
        const base = {
            url: URL,
            name: 'reval-no-issue',
            adapter,
            store,
            trace: false as const,
            cache: {
                ttl: '60s',
                tenancy: 'app' as const,
                fingerprint: { fallback: 'revalidate' as const },
            },
        };
        const writer = stitch({
            ...base,
            output: (v: unknown): v is object => typeof v === 'object',
        });
        const reader = stitch({
            ...base,
            output: {
                validate: (v: unknown) => {
                    seen.push(v);
                    return Promise.resolve(
                        seen.length === 1
                            ? { ok: false as const, issues: [] }
                            : { ok: true as const, value: v },
                    );
                },
            },
        });

        expect(await writer()).toEqual({ n: 1 }); // call 1, cached
        expect(await reader()).toEqual({ n: 2 }); // the hit is rejected → refetch (call 2)
        expect(seen).toEqual([{ n: 1 }, { n: 2 }]);
        expect(calls()).toBe(2);
    });

    test('a bare cache.fingerprint pins the schema — a hit is trusted, not re-validated', async () => {
        const { adapter, calls } = counting({
            body: (n) => ({ n: n === 1 ? 'oops' : 7 }),
        });
        const store = memoryStore();
        const base = {
            url: URL,
            name: 'pinned',
            adapter,
            store,
            trace: false as const,
            // P12 scalar at the outer slot ≡ `fingerprint: { version: '1' }`.
            cache: { ttl: '60s', tenancy: 'app' as const, fingerprint: '1' },
        };
        const writer = stitch(base);
        const reader = stitch({
            ...base,
            output: (v: unknown): v is { n: number } =>
                typeof (v as { n?: unknown }).n === 'number',
        });

        expect(await writer()).toEqual({ n: 'oops' }); // call 1, cached
        // version set → no re-validation: the stale-shaped value is returned as-is, no refetch.
        expect(await reader()).toEqual({ n: 'oops' });
        expect(calls()).toBe(1);
    });
});

describe('cache — schema fingerprint fold (ADR 0004)', () => {
    afterEach(() => {
        fingerprinters.clear();
    });

    test('a no-output stitch caches fast — a hit is served without re-validation', async () => {
        const { adapter, calls } = counting();
        const s = stitch({
            url: URL,
            adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app' },
        });
        expect(await s()).toEqual({ n: 1 });
        const trace = await cacheTrace(s.stream());
        expect(trace).toContain('hit'); // policy 'fast' → plain 'hit', not 'hit (revalidated)'
        expect(trace).not.toContain('hit (revalidated)');
        expect(calls()).toBe(1);
    });

    test('a registered fingerprinter takes the fast path; a changed schema is a new generation → miss', async () => {
        fingerprinters.register(testFingerprinter);
        const { adapter, calls } = counting();
        const store = memoryStore();
        const base = {
            url: URL,
            name: 'fp',
            adapter,
            store,
            trace: false as const,
            cache: { ttl: '60s', tenancy: 'app' as const },
        };
        const v1 = stitch({ ...base, output: fpSchema('v1') });
        expect(await v1()).toEqual({ n: 1 });
        expect(await v1()).toEqual({ n: 1 }); // sound fingerprint → fast hit
        expect(calls()).toBe(1);

        // Ship a changed output schema (new __desc → new fingerprint token) → new bucket → miss.
        const v2 = stitch({ ...base, output: fpSchema('v2') });
        expect(await v2()).toEqual({ n: 2 });
        expect(calls()).toBe(2);

        // The old schema's entry lives in its own bucket — still a hit, not clobbered.
        expect(await v1()).toEqual({ n: 1 });
        expect(calls()).toBe(2);
    });

    test('an un-fingerprintable schema is refused by default (fail-closed) and surfaces why', async () => {
        fingerprinters.register(testFingerprinter); // registered, but ABSTAINS on { opaque }
        const { adapter, calls } = counting();
        const s = stitch({
            url: URL,
            adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app' },
            output: fpSchema({ opaque: true }),
        });
        const trace = await cacheTrace(s.stream());
        expect(trace.some((d) => d.startsWith('bypass:'))).toBe(true);
        expect(trace.join(' ')).toContain('abstained'); // the reason is not swallowed
        await s();
        expect(calls()).toBe(2); // never cached — each call is live
    });

    test('fingerprint.fallback:"revalidate" caches and re-validates the stored value on each hit', async () => {
        fingerprinters.register(testFingerprinter);
        const { adapter, calls } = counting();
        const s = stitch({
            url: URL,
            adapter,
            trace: false,
            cache: {
                ttl: '60s',
                tenancy: 'app',
                fingerprint: { fallback: 'revalidate' },
            },
            output: fpSchema({ opaque: true }), // abstains → policy 'revalidate'
        });
        expect(await s()).toEqual({ n: 1 });
        const trace = await cacheTrace(s.stream());
        expect(trace).toContain('hit (revalidated)'); // re-validated, then served
        expect(calls()).toBe(1); // value re-validates fine → still cached
    });

    test('an opaque transform refuses to cache unless fingerprint.transform makes it sound', async () => {
        const refused = counting();
        const r = stitch({
            url: URL,
            name: 'tx',
            adapter: refused.adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app' },
            transform: (b) => b, // opaque closure, no transform declaration → refuse
        });
        const trace = await cacheTrace(r.stream());
        expect(trace.some((d) => d.startsWith('bypass:'))).toBe(true);
        expect(trace.join(' ')).toContain('transform'); // reason names the transform
        await r();
        expect(refused.calls()).toBe(2); // not cached

        const versioned = counting();
        const v = stitch({
            url: URL,
            name: 'txv',
            adapter: versioned.adapter,
            trace: false,
            // P12 scalar one level in ≡ `fingerprint: { transform: { version: '1' } }`.
            cache: {
                ttl: '60s',
                tenancy: 'app',
                fingerprint: { transform: '1' },
            },
            transform: (b) => b, // now sound (version named) → fast
        });
        await v();
        await v();
        expect(versioned.calls()).toBe(1); // second call is a hit
    });

    test('both bare version tags fold to `{ version }` in __config (P0/P12)', () => {
        const outer = stitch({
            url: URL,
            trace: false,
            cache: { ttl: '60s', fingerprint: 3 },
        });
        const inner = stitch({
            url: URL,
            trace: false,
            cache: { ttl: '60s', fingerprint: { transform: 3 } },
            transform: (b) => b,
        });
        // The engine only ever sees the object form, so a scalar never reaches the store key or a
        // serialized config — the same fold `retry.backoff` and `wire.multipart` get, applied at
        // both depths of the only two-level slot on the surface.
        expect(outer.__config.cache?.fingerprint).toEqual({ version: 3 });
        expect(inner.__config.cache?.fingerprint).toEqual({
            transform: { version: 3 },
        });
    });

    test('the ladder`s flat spellings are off the type surface (P24)', () => {
        // One literal per key: excess-property checking reports only the FIRST unknown key, so a
        // second directive in the same object would be unused (and `check:types` fails on that).
        const versioned: CacheOptions = {
            ttl: '60s',
            // @ts-expect-error — `version` moved into the `fingerprint` envelope, whose bare tag IS
            // the version (CONTRACT.md P24, hard break under P19).
            version: 3,
        };
        const transformed: CacheOptions = {
            ttl: '60s',
            // @ts-expect-error — the transform declaration is `fingerprint.transform` now; the flat
            // `transformVersion`/`trustTransform` pair folded into it one commit earlier.
            transformVersion: 3,
        };
        const revalidating: CacheOptions = {
            ttl: '60s',
            // @ts-expect-error — `onUnfingerprintable` is `fingerprint.fallback`: inside the
            // envelope the subject is named once, and `on*` is reserved for handlers.
            onUnfingerprintable: 'revalidate',
        };
        expect([versioned.ttl, transformed.ttl, revalidating.ttl]).toEqual([
            '60s',
            '60s',
            '60s',
        ]);
    });
});

describe('cache — GraphQL opt-in', () => {
    test('a GraphQL query caches only when its method opts in', async () => {
        const { adapter, calls } = counting({
            body: () => ({ data: { me: { id: 1 } } }),
        });
        const q = graphql({
            url: 'https://api.test/graphql',
            document: '{ me { id } }',
            adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app', methods: ['POST'] },
        });
        expect(await q()).toEqual({ me: { id: 1 } });
        await q();
        expect(calls()).toBe(1); // POST opted in → cached
    });

    test('the bare `methods` string is the one-element list (P7)', async () => {
        const { adapter, calls } = counting({
            body: () => ({ data: { me: { id: 1 } } }),
        });
        const q = graphql({
            url: 'https://api.test/graphql',
            document: '{ me { id } }',
            adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app', methods: 'POST' },
        });
        expect(await q()).toEqual({ me: { id: 1 } });
        await q();
        expect(calls()).toBe(1); // `'POST'` ≡ `['POST']` → cached
    });

    test('a GraphQL query without the opt-in is not cached', async () => {
        const { adapter, calls } = counting({
            body: () => ({ data: { me: { id: 1 } } }),
        });
        const q = graphql({
            url: 'https://api.test/graphql',
            document: '{ me { id } }',
            adapter,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app' }, // default methods GET/HEAD → POST excluded
        });
        await q();
        await q();
        expect(calls()).toBe(2);
    });
});

describe('cache — non-storable pass-through', () => {
    test('a binary response type warns and passes through (never throws)', async () => {
        const { adapter, calls } = counting();
        const s = stitch({
            url: URL,
            adapter,
            wire: { response: 'arrayBuffer' },
            trace: false,
            cache: { ttl: '60s', tenancy: 'app' },
        });
        let bypass = false;
        for await (const ev of s.stream()) {
            if (ev.type === 'progress' && ev.phase === 'cache')
                bypass = ev.detail?.startsWith('bypass') ?? false;
        }
        expect(bypass).toBe(true);
        await s();
        expect(calls()).toBe(2); // not cached
    });
});

describe('cache — a streaming surface passes through and says so (ADR 0003 §3)', () => {
    const URL = 'https://api.example.com/feed';
    const cache: CacheOptions = { ttl: '60s', tenancy: 'app' };
    const lines = () => streamAdapter(streamOf(['a\n', 'b\n']));
    const frames = () => streamAdapter(streamOf(['data: a\n\n']));

    test.each([
        [
            'stream()',
            () =>
                stream({
                    url: URL,
                    adapter: lines(),
                    trace: false,
                    stream: { decode: 'lines' },
                    cache,
                }),
        ],
        [
            'sse()',
            () => sse({ url: URL, adapter: frames(), trace: false, cache }),
        ],
        [
            'a seam member that inherits `cache`',
            () =>
                seam({ adapter: frames(), trace: false, cache }).stitch({
                    kind: sseSurface,
                    url: URL,
                }),
        ],
    ])('%s emits one bypass event', async (_name, make) => {
        expect(await cacheTrace(make().stream())).toEqual([
            'bypass: streaming response',
        ]);
        expect((await make().report()).cache).toBe('bypass');
        expect((await make().inspect()).source).toBe('stream');
    });

    test('once per run, not per reconnect', async () => {
        let opens = 0;
        const adapter: Adapter = async () => {
            opens += 1;
            return {
                status: 200,
                headers: {},
                body: streamThenError([`id: ${opens}\ndata: a\n\n`]),
            };
        };
        const s = sse({
            url: URL,
            adapter,
            trace: false,
            sse: { reconnect: { attempts: 2, delay: 0 } },
            cache,
        });
        expect(await cacheTrace(s.stream())).toEqual([
            'bypass: streaming response',
        ]);
        expect(opens).toBeGreaterThan(1);
    });

    test.each([
        ['no `cache`', {}],
        [
            'a `sensitive` stitch, where `cache` is off',
            { sensitive: true, cache },
        ],
    ])('%s: no cache event', async (_name, config) => {
        const s = sse({ url: URL, adapter: frames(), trace: false, ...config });
        expect(await cacheTrace(s.stream())).toEqual([]);
    });
});

describe('cache — an accepted non-2xx is never stored (#704 §1)', () => {
    // A resource that does not exist YET: the first call 404s, every call after it finds the
    // record. With `verdict: { accept: [404] }` that 404 is a normal result, so it arrives at the
    // cache's store gate looking exactly like a success — which is the whole trap.
    function lateArrival(): { adapter: Adapter; calls: () => number } {
        let calls = 0;
        const adapter: Adapter = async () => {
            const n = (calls += 1);
            return n === 1
                ? { status: 404, headers: {}, body: { error: 'not found' } }
                : { status: 200, headers: {}, body: { id: 1 } };
        };
        return { adapter, calls: () => calls };
    }

    const accepting = (adapter: Adapter): Partial<StitchConfig> => ({
        url: URL,
        adapter,
        trace: false,
        verdict: { accept: [404] },
        cache: { ttl: '60s', tenancy: 'app' },
    });

    test('the absence behind an accepted 404 does not mask the record created after it', async () => {
        const { adapter, calls } = lateArrival();
        const s = stitch(accepting(adapter));
        // Accepted, so it resolves with the error body as the value — that part is unchanged.
        expect(await s()).toEqual({ error: 'not found' });
        // The record exists now. Before the fix the stored ABSENCE answered here instead, for the
        // whole 60s TTL, and the origin was never asked a second time.
        expect(await s()).toEqual({ id: 1 });
        expect(calls()).toBe(2);
    });

    test('the cache is still consulted — the 404 is read past, not bypassed', async () => {
        // The skip is on the WRITE only: the run still misses the cache and still runs the chain,
        // so a later 200 on the same key caches normally. (The skip itself is deliberately silent
        // — a `bypass:` event did not fit the core entry's bundle budget; see the note at the
        // store gate in engine.ts.)
        const { adapter, calls } = lateArrival();
        const s = stitch(accepting(adapter));
        expect(await cacheTrace(s.stream())).toContain('miss'); // 404 — consulted, not stored
        expect(await s()).toEqual({ id: 1 }); // so this reaches the origin and finds the record
        expect(await cacheTrace(s.stream())).toContain('hit'); // …and THAT is what caches
        expect(calls()).toBe(2); // the 404 and the record; the hit cost nothing
    });

    test('an accepted 404 cannot be replayed to a reader whose own verdict rejects it', async () => {
        // A hit replays as `resultEvt(found.data, found.status, 0)` WITHOUT re-running
        // `interpret`/`verdict`, so a stored entry's accept list would govern whoever reads it
        // next. Two stitches over one store landing on one derived key (same method + url, and
        // both fall back to the same default cache id): the WRITER accepts 404, the READER does
        // not. Before the fix the reader was handed the writer's 404 body as a success.
        const store = memoryStore();
        let calls = 0;
        const adapter: Adapter = async () => {
            calls += 1;
            return { status: 404, headers: {}, body: { error: 'not found' } };
        };
        const base: Partial<StitchConfig> = {
            url: URL,
            adapter,
            trace: false,
            store,
            cache: { ttl: '60s', tenancy: 'app' } satisfies CacheOptions,
        };
        const writer = stitch({ ...base, verdict: { accept: [404] } });
        const reader = stitch(base); // no accept list — here a 404 is a failure

        expect(await writer()).toEqual({ error: 'not found' });
        await expect(reader()).rejects.toThrow(/404/);
        expect(calls).toBe(2); // the reader reached the origin instead of inheriting the entry
    });

    test('a 200 still caches and replays exactly as it always has', async () => {
        const { adapter, calls } = counting(); // always 200
        // Same accept list — it simply never fires, so the healthy path must be byte-identical.
        const s = stitch(accepting(adapter));
        expect(await s()).toEqual({ n: 1 });
        expect(await s()).toEqual({ n: 1 }); // served from cache, not the origin
        expect(calls()).toBe(1);
        const trace = await cacheTrace(s.stream());
        expect(trace).toContain('hit');
        expect(trace.some((d) => d.startsWith('bypass'))).toBe(false);
    });
});
