// Unit tests for @stitchapi/nest's three bridges (`bridges.ts`), which no spec
// touched: `nestLoggerSink` (StitchEvent → Nest log level, delegating to core), the
// `fromNestConfig` ConfigService-backed secret resolver, and `nestBorrowStore` (a store
// wrapper that deliberately omits `close`). Pure — no Nest app, no network: we
// drive recording doubles directly.
import { fromNestConfig, nestBorrowStore, nestLoggerSink } from '../src';
import type { NestConfigServiceLike, NestLoggerLike } from '../src';

import { memoryStore } from 'stitchapi';
import type { StitchEvent, StitchStore, TraceContext } from 'stitchapi';
import { describe, expect, test } from 'vitest';

// --- loggerSink ------------------------------------------------------------

type RecordedLevel = 'log' | 'warn' | 'error' | 'debug' | 'verbose';

// A recording Nest-logger double. `partial` omits debug/verbose to prove the
// sink guards those optional methods.
function recorder(partial = false): {
    logger: NestLoggerLike;
    calls: { level: RecordedLevel; message: string }[];
} {
    const calls: { level: RecordedLevel; message: string }[] = [];
    const push =
        (level: RecordedLevel) =>
        (m: string): void => {
            calls.push({ level, message: m });
        };
    const logger: NestLoggerLike = partial
        ? { log: push('log'), warn: push('warn'), error: push('error') }
        : {
              log: push('log'),
              warn: push('warn'),
              error: push('error'),
              debug: push('debug'),
              verbose: push('verbose'),
          };
    return { logger, calls };
}

const ctx: TraceContext = { name: 'getUser' };

const startEvent = (url: string, input = {}): StitchEvent => ({
    type: 'start',
    name: 'getUser',
    method: 'GET',
    url,
    input,
    at: 0,
});

describe('nestLoggerSink — level mapping', () => {
    test('maps each event type to a Nest level (result → verbose, lifecycle → debug)', () => {
        const { logger, calls } = recorder();
        const sink = nestLoggerSink(logger);

        const events: StitchEvent[] = [
            startEvent('https://api.test/u'),
            { type: 'progress', phase: 'retry', attempt: 2, at: 0 },
            { type: 'progress', phase: 'throttled', attempt: 1, at: 0 },
            {
                type: 'result',
                data: { id: 1 },
                status: 200,
                attempts: 1,
                at: 0,
            },
            {
                type: 'error',
                name: 'StitchError',
                message: 'boom',
                status: 502,
                attempts: 3,
                at: 0,
            },
            { type: 'done', ok: true, elapsed: 5, attempts: 1, at: 0 },
        ];
        for (const e of events) sink.handle(e, ctx);

        // Core `info` routes to Nest `verbose` (where `result` lands); the rest of
        // the happy-path lifecycle sits at `debug`; a flaky progress → `warn`.
        expect(calls.map((c) => c.level)).toEqual([
            'debug',
            'warn',
            'debug',
            'verbose',
            'error',
            'debug',
        ]);
    });

    test('drift follows its finding level, pinning info-drift to debug', () => {
        const { logger, calls } = recorder();
        const sink = nestLoggerSink(logger);
        const drift = (level: 'error' | 'warn' | 'info'): StitchEvent => ({
            type: 'drift',
            finding: { level, path: 'data.id', change: 'coerced' },
            at: 0,
        });

        sink.handle(drift('error'), ctx);
        sink.handle(drift('warn'), ctx);
        sink.handle(drift('info'), ctx);

        expect(calls.map((c) => c.level)).toEqual(['error', 'warn', 'debug']);
    });

    test('delta chunks and info announcements are never logged', () => {
        const { logger, calls } = recorder();
        const sink = nestLoggerSink(logger);

        sink.handle({ type: 'info', topic: 'auth', detail: 'x', at: 0 }, ctx);
        sink.handle({ type: 'delta', chunk: 'raw-data', at: 0 }, ctx);

        expect(calls).toEqual([]);
    });

    test('lifecycle:false drops start/result/done but keeps errors and retries', () => {
        const { logger, calls } = recorder();
        const sink = nestLoggerSink(logger, { lifecycle: false });

        sink.handle(startEvent('https://api.test/u'), ctx);
        sink.handle(
            { type: 'result', data: 1, status: 200, attempts: 1, at: 0 },
            ctx,
        );
        sink.handle(
            { type: 'done', ok: true, elapsed: 1, attempts: 1, at: 0 },
            ctx,
        );
        sink.handle(
            { type: 'error', name: 'E', message: 'x', attempts: 1, at: 0 },
            ctx,
        );
        sink.handle(
            { type: 'progress', phase: 'retry', attempt: 2, at: 0 },
            ctx,
        );

        expect(calls.map((c) => c.level)).toEqual(['error', 'warn']);
    });

    test('a partial logger (no debug/verbose) does not throw — those events are skipped', () => {
        const { logger, calls } = recorder(true);
        const sink = nestLoggerSink(logger);

        sink.handle(startEvent('https://api.test/u'), ctx); // debug → no-op
        sink.handle(
            { type: 'result', data: 1, status: 200, attempts: 1, at: 0 },
            ctx,
        ); // verbose → no-op
        sink.handle(
            { type: 'error', name: 'E', message: 'x', attempts: 1, at: 0 },
            ctx,
        ); // error → recorded

        expect(calls.map((c) => c.level)).toEqual(['error']);
    });
});

describe('nestLoggerSink — messages & security', () => {
    test('uses the trace-context name in the message', () => {
        const { logger, calls } = recorder();
        const sink = nestLoggerSink(logger);

        sink.handle(
            { type: 'result', data: 1, status: 201, attempts: 2, at: 0 },
            { name: 'createOrder' },
        );

        expect(calls[0]?.message).toBe('← createOrder 201 (2 attempt(s))');
    });

    test('strips the URL query and logs only metadata — never raw input/value/delta', () => {
        const { logger, calls } = recorder();
        const sink = nestLoggerSink(logger);

        sink.handle(
            startEvent('https://api.test/login?api_key=SECRET', {
                headers: { authorization: 'Bearer TOKEN' },
                body: { password: 'hunter2' },
            }),
            ctx,
        );
        sink.handle(
            {
                type: 'result',
                data: { password: 'hunter2', ssn: '123-45-6789' },
                status: 200,
                attempts: 1,
                at: 0,
            },
            ctx,
        );
        sink.handle({ type: 'delta', chunk: 'SENSITIVE-CHUNK', at: 0 }, ctx);

        const all = calls.map((c) => c.message).join('\n');
        expect(all).toContain('https://api.test/login?…');
        expect(all).not.toContain('SECRET');
        expect(all).not.toContain('api_key');
        expect(all).not.toContain('TOKEN');
        expect(all).not.toContain('hunter2');
        expect(all).not.toContain('123-45-6789');
        expect(all).not.toContain('SENSITIVE-CHUNK');
    });
});

// --- fromConfig ------------------------------------------------------------

function fakeConfig(map: Record<string, string>): {
    config: NestConfigServiceLike;
    keys: string[];
} {
    const keys: string[] = [];
    const config: NestConfigServiceLike = {
        getOrThrow<T = string>(key: string): T {
            keys.push(key);
            if (!(key in map)) {
                throw new Error(`Configuration key "${key}" does not exist`);
            }
            return map[key] as T;
        },
    };
    return { config, keys };
}

describe('fromNestConfig', () => {
    test('resolves lazily at call time, then returns the value', () => {
        const { config, keys } = fakeConfig({ API_TOKEN: 'tok' });
        const thunk = fromNestConfig(config)('API_TOKEN');

        // The thunk holds the key but has not touched the config yet — the secret
        // never lands on __config or in a trace.
        expect(keys).toEqual([]);
        expect(thunk()).toBe('tok');
        expect(keys).toEqual(['API_TOKEN']);
    });

    test('propagates a missing-key error from getOrThrow', () => {
        const { config } = fakeConfig({});
        const resolve = fromNestConfig(config)('MISSING');
        expect(() => resolve()).toThrow(/Configuration key "MISSING"/);
    });

    test('rejects an empty value so a blank credential can never ride along', () => {
        const { config } = fakeConfig({ BLANK: '' });
        const resolve = fromNestConfig(config)('BLANK');
        expect(() => resolve()).toThrow(/missing secret BLANK/);
    });
});

// --- borrowStore -----------------------------------------------------------

// Typed against the interface, so a new verb does not compile until this spec lists it.
const EVERY_VERB: Record<keyof StitchStore, true> = {
    get: true,
    set: true,
    increment: true,
    reserve: true,
    lease: true,
    release: true,
    close: true,
};

describe('nestBorrowStore', () => {
    test('delegates get/set/increment but omits close, so a seam cannot dispose the app store', async () => {
        const seen: string[] = [];
        let closed = false;
        const store: StitchStore = {
            get: async (k) => {
                seen.push(`get:${k}`);
                return 'v';
            },
            set: async (k, v, ttl) => {
                seen.push(`set:${k}=${String(v)}@${String(ttl)}`);
            },
            increment: async (k, ttl) => {
                seen.push(`increment:${k}@${ttl}`);
                return 7;
            },
            close: async () => {
                closed = true;
            },
        };

        const borrowed = nestBorrowStore(store);

        // The borrowed wrapper exposes no close (ADR 0006 Decision 8).
        expect(borrowed.close).toBeUndefined();

        expect(await borrowed.get('a')).toBe('v');
        await borrowed.set('b', 'x', 1000);
        expect(await borrowed.increment!('c', 2000)).toBe(7);

        expect(seen).toEqual(['get:a', 'set:b=x@1000', 'increment:c@2000']);
        expect(closed).toBe(false);
    });

    // #882 — every verb past get/set is an optional capability, and the throttle and the
    // conformance kit both select on its PRESENCE. A wrapper that invented one would call a method
    // that is not there; one that dropped one would silently turn a fleet-wide limit per-process.
    test('a get/set-only store borrows as get/set-only — no invented increment', () => {
        const borrowed = nestBorrowStore({
            get: async () => undefined,
            set: async () => undefined,
        });
        expect(Object.keys(borrowed).sort()).toEqual(['get', 'set']);
    });

    test('forwards reserve and the lease pair when the store has them', async () => {
        const seen: string[] = [];
        const borrowed = nestBorrowStore({
            get: async () => undefined,
            set: async () => undefined,
            reserve: async (k, spacing, at) => {
                seen.push(`reserve:${k}`);
                return at + spacing;
            },
            lease: async (k, token) => {
                seen.push(`lease:${k}:${token}`);
                return true;
            },
            release: async (k, token) => {
                seen.push(`release:${k}:${token}`);
            },
        });
        expect('increment' in borrowed).toBe(false);
        expect(await borrowed.reserve!('r', 100, 1_000)).toBe(1_100);
        expect(await borrowed.lease!('s', 't', 1, 1_000, 0)).toBe(true);
        await borrowed.release!('s', 't');
        expect(seen).toEqual(['reserve:r', 'lease:s:t', 'release:s:t']);
    });

    test('has every verb but close when the store has them all', () => {
        const borrowed = nestBorrowStore(memoryStore());
        expect(Object.keys(borrowed).sort()).toEqual(
            Object.keys(EVERY_VERB)
                .filter((verb) => verb !== 'close')
                .sort(),
        );
    });

    test('half a lease pair is not forwarded', () => {
        const borrowed = nestBorrowStore({
            get: async () => undefined,
            set: async () => undefined,
            lease: async () => true,
        });
        expect('lease' in borrowed).toBe(false);
        expect('release' in borrowed).toBe(false);
    });
});

describe('nestLoggerSink — URL userinfo redaction', () => {
    test.each([
        ['no query', 'https://alice:s3cr3t@api.example.com/users/1', ''],
        [
            'with a query',
            'https://alice:s3cr3t@api.example.com/users/1?api_key=k3y',
            '?…',
        ],
    ])('never logs URL-embedded Basic credentials (%s)', (_, url, suffix) => {
        const { logger, calls } = recorder();
        nestLoggerSink(logger).handle(startEvent(url), ctx);

        const text = JSON.stringify(calls);
        expect(text).not.toContain('s3cr3t');
        expect(text).not.toContain('alice');
        expect(text).not.toContain('k3y');
        expect(calls.map((c) => c.message)).toEqual([
            `→ getUser GET https://api.example.com/users/1${suffix}`,
        ]);
    });

    test('drops userinfo and the fragment from a protocol-relative URL', () => {
        const { logger, calls } = recorder();
        nestLoggerSink(logger).handle(
            startEvent('//alice:s3cr3t@api.example.com/users/1#token=k3y'),
            ctx,
        );

        expect(calls.map((c) => c.message)).toEqual([
            '→ getUser GET //api.example.com/users/1#…',
        ]);
    });
});
