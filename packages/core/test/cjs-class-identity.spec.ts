// CJS entries share ONE StitchError and ONE RateLimitError class (#896).
//
// The ESM build code-splits, so every entry imports the error classes from one shared chunk. The
// CJS build used to bundle each `lib/*.js` entry on its own, so every subpath that can throw carried
// its own copy of both classes: a RateLimitError thrown by `require('stitchapi/graphql')` was not an
// `instanceof` the class `require('stitchapi')` exports. That broke the `instanceof` checks the docs
// teach and the engine's own (a foreign copy loses `retryAfter` stamping and gets wrapped).
//
// The unit suite aliases `stitchapi` to source, where there is one module graph and the bug cannot
// show — so these tests load the BUILT CJS entries with a real `require`, the way a CommonJS consumer
// does. Like cjs-shared-state.spec.ts they need the build: they skip in a src-only run and run once
// core is built (CI's typecheck job runs `tsup` in `check:types-d` before `pnpm test`).
import type { Adapter } from '../src';

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const LIB = join(import.meta.dirname, '..', 'lib');
// Every subpath whose stitches can reject with an engine error.
const THROWING = [
    'graphql',
    'sse',
    'stream',
    'llm',
    'postmessage',
    'download',
    'testing',
] as const;
const BUILT = ['index', ...THROWING].every((name) =>
    existsSync(join(LIB, `${name}.js`)),
);

const requireCjs = createRequire(import.meta.url);
const load = (entry: string): unknown => requireCjs(join(LIB, `${entry}.js`));

const root = (): typeof import('../src') =>
    load('index') as typeof import('../src');

// A transport answering every call with HTTP 429 and a Retry-After. Under `throttle: { delegate:
// true }` the engine surfaces that as a RateLimitError built from the entry's own engine.
const limited: Adapter = () =>
    Promise.resolve({
        status: 429,
        headers: { 'retry-after': '7' },
        body: { error: 'slow down' },
    });

const httpish = {
    baseUrl: 'http://api.example.test',
    path: '/p',
    adapter: limited,
    throttle: { delegate: true },
} as const;

// Each subpath's way to make its own engine reject. The HTTP-shaped surfaces hit the 429; the
// postMessage request times out with nobody answering; the testing kit's `failStitch` builds its
// StitchError from the copy it bundles.
const rejectFrom: Record<
    (typeof THROWING)[number],
    () => PromiseLike<unknown>
> = {
    graphql: () =>
        (load('graphql') as typeof import('../src/graphql')).graphql({
            ...httpish,
            document: '{ ok }',
        })(),
    sse: () => (load('sse') as typeof import('../src/sse')).sse(httpish)(),
    stream: () =>
        (load('stream') as typeof import('../src/stream')).stream(httpish)(),
    download: () =>
        (load('download') as typeof import('../src/download')).download(
            httpish,
        )(),
    llm: () => {
        const { llm, openai } = load('llm') as typeof import('../src/llm');
        return llm({
            provider: openai,
            adapter: limited,
            throttle: { delegate: true },
        })({ body: { messages: [{ role: 'user', content: 'hi' }] } });
    },
    postmessage: () => {
        const { channel } = load(
            'postmessage',
        ) as typeof import('../src/postmessage');
        const silent = {
            post: () => undefined,
            subscribe: () => () => undefined,
        };
        return channel
            .over(silent, { from: 'https://peer.example.test' })
            .request('nobody-home', { timeout: { each: 20 } })({
            body: {},
        });
    },
    testing: () =>
        (load('testing') as typeof import('../src/testing')).failStitch(
            'stub failure',
        )(),
};

const rejection = async (run: () => PromiseLike<unknown>): Promise<unknown> => {
    try {
        await run();
    } catch (e) {
        return e;
    }
    throw new Error('expected the call to reject');
};

describe.skipIf(!BUILT)('CJS entries share one error class identity', () => {
    test.each(THROWING)(
        'an error thrown through stitchapi/%s is an instanceof the root StitchError',
        async (entry) => {
            const { StitchError, isStitchError } = root();
            const err = await rejection(rejectFrom[entry]);

            expect(isStitchError(err)).toBe(true);
            expect(err).toBeInstanceOf(StitchError);
        },
    );

    // The buffered surfaces only: the streaming path (sse, stream) reports a refused status as a
    // plain StitchError at open time, under `delegate` too, so it never builds a RateLimitError.
    test.each(['graphql', 'download', 'llm'] as const)(
        'a 429 through stitchapi/%s is an instanceof the root RateLimitError',
        async (entry) => {
            const { RateLimitError } = root();
            const err = await rejection(rejectFrom[entry]);

            expect(err).toBeInstanceOf(RateLimitError);
            expect(
                (err as InstanceType<typeof RateLimitError>).retryAfter,
            ).toBe(7000);
        },
    );

    // The library's CJS files (the `stitch` bin, cli.js, is its own process and bundles alone).
    const cjsSources = (): string[] =>
        readdirSync(LIB)
            .filter((f) => f.endsWith('.js') && f !== 'cli.js')
            .map((f) => readFileSync(join(LIB, f), 'utf8'));

    test('the CJS output defines each error class once', () => {
        // The class bodies are minified, but their `name` assignments are string literals that
        // survive: one `"StitchError"` / `"RateLimitError"` assignment per copy of the class.
        const count = (needle: RegExp): number =>
            cjsSources().reduce(
                (n, src) => n + (src.match(needle)?.length ?? 0),
                0,
            );

        expect(count(/\.name\s*=\s*"StitchError"/g)).toBe(1);
        expect(count(/\.name\s*=\s*"RateLimitError"/g)).toBe(1);
    });

    test('a split CJS chunk reaches a lazy entry with require, not a native import()', () => {
        // A native `import()` in CJS throws under Jest's default runtime; the build rewrites the lazy
        // edges to `cache` and `otlp` (tsup.config.ts, lazyRequireInCjs).
        for (const src of cjsSources())
            expect(src).not.toMatch(/\bimport\(\s*["']\.\//);
    });

    test('a cached stitch built through the root loads the cache engine lazily under require', async () => {
        let calls = 0;
        const counting: Adapter = () => {
            calls++;
            return Promise.resolve({
                status: 200,
                headers: { 'content-type': 'application/json' },
                body: { n: calls },
            });
        };
        const s = root().stitch({
            url: 'http://api.example.test/cached',
            adapter: counting,
            trace: false,
            cache: { ttl: '60s', tenancy: 'app' },
        });

        expect(await s()).toEqual({ n: 1 });
        expect(await s()).toEqual({ n: 1 });
        expect(calls).toBe(1);
        // The engine came from lib/cache.js, the file `require('stitchapi/cache')` loads, not from a
        // copy inlined into the root.
        expect(
            Object.keys(requireCjs.cache).filter((id) =>
                id.endsWith(join('lib', 'cache.js')),
            ),
        ).toHaveLength(1);
    });
});
