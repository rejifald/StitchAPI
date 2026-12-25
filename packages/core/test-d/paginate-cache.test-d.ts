// The engine dispatches a paginated run before it reaches the cache (`engine.ts` `execute`), so a
// `cache` beside `paginate` is never read or written. Authoring both in ONE config literal is dead
// config and must not typecheck (#700).
//
// The guard is LITERAL-ONLY, like `OneEndpointSpelling`: a `cache` shared by a seam or an `extends`
// fragment next to one paginated endpoint is an ordinary config, so the composed cases below are as
// load-bearing as the rejections.
import { graphql, seam, stitch } from '../src';
import type { Stitch } from '../src';
import { download } from '../src/download';
import type { DownloadResult } from '../src/download';
import { type CallArg } from './_util';

import { expectError, expectType } from 'tsd';
import { z } from 'zod';

const BASE = 'https://api.example.com';
const DOC = 'query Me { me { id } }';
const next = () => undefined;

// ── Legal: either slot on its own ───────────────────────────────────────────
expectType<Stitch<unknown>>(stitch({ baseUrl: BASE, cache: '1m' }));
expectType<Stitch<unknown>>(stitch({ baseUrl: BASE, paginate: { next } }));
expectType<Stitch<unknown>>(
    graphql({ baseUrl: BASE, document: DOC, cache: '1m' }),
);
expectType<Stitch<unknown>>(
    graphql({ baseUrl: BASE, document: DOC, paginate: { next } }),
);

// ── Illegal: both in ONE literal, on every surface ──────────────────────────
expectError(stitch({ baseUrl: BASE, paginate: { next }, cache: '1m' }));
expectError(stitch({ baseUrl: BASE, paginate: { next }, cache: 60_000 }));
expectError(
    stitch({ baseUrl: BASE, paginate: { next }, cache: { ttl: '1m' } }),
);
expectError(
    graphql({
        baseUrl: BASE,
        document: DOC,
        paginate: { next },
        cache: '1m',
    }),
);
const api = seam({ baseUrl: BASE });
expectError(api.stitch({ path: '/users', paginate: { next }, cache: '1m' }));
expectError(api.graphql({ document: DOC, paginate: { next }, cache: '1m' }));

expectError(download({ url: BASE, paginate: { next }, cache: '1m' }));
expectError(download.stitch({ url: BASE, paginate: { next }, cache: '1m' }));
expectType<Stitch<DownloadResult>>(download({ url: BASE, cache: '1m' }));

// ── Legal across fragments: the `cache` is inherited ────────────────────────
const cachedSeam = seam({ baseUrl: BASE, cache: '1m' });
expectType<Stitch<unknown>>(
    cachedSeam.stitch({ path: '/users', paginate: { next } }),
);
expectType<Stitch<unknown>>(
    cachedSeam.graphql({ document: DOC, paginate: { next } }),
);
expectType<Stitch<unknown>>(
    stitch({
        extends: [{ cache: '1m' }],
        baseUrl: BASE,
        paginate: { next },
    }),
);
expectType<Stitch<unknown>>(
    graphql({
        extends: [{ cache: '1m' }],
        baseUrl: BASE,
        document: DOC,
        paginate: { next },
    }),
);

// ── Inference is unchanged by the guard ─────────────────────────────────────
const users = z.array(z.object({ id: z.number() }));
const listed = stitch({
    baseUrl: BASE,
    path: '/orgs/{org}/users',
    input: { query: z.object({ q: z.string() }) },
    output: users,
    paginate: { next },
});
expectType<{ id: number }[]>(
    null as unknown as Awaited<ReturnType<typeof listed>>,
);
expectType<{ q: string }>(null as unknown as CallArg<typeof listed>['query']);
expectError(listed({ query: { q: 'a' } })); // the `{org}` path var is still required

const cached = stitch({
    baseUrl: BASE,
    path: '/orgs/{org}/users',
    input: { query: z.object({ q: z.string() }) },
    output: users,
    cache: '1m',
});
expectType<{ id: number }[]>(
    null as unknown as Awaited<ReturnType<typeof cached>>,
);
expectType<CallArg<typeof listed>>(null as unknown as CallArg<typeof cached>);
