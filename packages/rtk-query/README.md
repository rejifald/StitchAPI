# @stitchapi/rtk-query

[![npm](https://img.shields.io/npm/v/@stitchapi/rtk-query?color=2563EB&label=npm)](https://www.npmjs.com/package/@stitchapi/rtk-query)

[RTK Query](https://redux-toolkit.js.org/rtk-query/overview) bindings for [StitchAPI](https://stitchapi.dev). Use a stitch inside an RTK Query endpoint: RTK Query keeps owning the cache, tags, and generated hooks, while the stitch stays the **typed, validated, traced** call.

Reach for this when your app is already on Redux Toolkit / RTK Query. The adapters are plain functions (no React), so they work with both `@reduxjs/toolkit/query` and `@reduxjs/toolkit/query/react`.

## Install

```sh
pnpm add @stitchapi/rtk-query@rc stitchapi@rc @reduxjs/toolkit
```

`stitchapi` and `@reduxjs/toolkit` (`^2`) are peer dependencies. There is **no** `@stitchapi/query-core` dependency — RTK Query is the store.

## `stitchQueryFn` — a stitch as an endpoint

`stitchQueryFn(stitch)` returns an endpoint `queryFn`: on success `{ data }` with the validated output, on a throw `{ error }` with a **serialisable** error (so Redux holds no non-serialisable value). The error keeps the thrown error's `name` (the discriminator), `message`, and every JSON-survivable own field — for a `StitchError` / `RateLimitError` that is `status`, `attempts` and `url`, so you can branch on a stored error as on the thrown one. The upstream `body` is left out, since Redux state and devtools show it as is. Fields that would not survive `JSON.stringify` (functions, class instances, the raw `response` carrier) are dropped.

```ts
import { createApi, fakeBaseQuery } from '@reduxjs/toolkit/query/react';
import { stitchQueryFn } from '@stitchapi/rtk-query';
import { stitch } from 'stitchapi';

const getUser = stitch({
    baseUrl: 'https://api.example.com',
    path: '/users/{id}',
});

export const api = createApi({
    baseQuery: fakeBaseQuery(),
    endpoints: (build) => ({
        getUser: build.query({ queryFn: stitchQueryFn(getUser) }),
    }),
});

export const { useGetUserQuery } = api;
// useGetUserQuery({ params: { id } })
```

`queryFn` bypasses the `baseQuery`, so `fakeBaseQuery()` is the natural base when every endpoint is a stitch; mix with a real `baseQuery` to keep both. RTK Query's `signal` reaches the stitch, so aborting the query severs its request.

### Secrets in the argument

RTK Query keeps an endpoint's argument, which here is the stitch's input, in the Redux
store exactly as you pass it: in the cache key, and as `originalArgs`. Redux devtools
show it, and a persisted store keeps it. Put a credential in the stitch's
[`auth`](https://stitchapi.dev/docs/guides/auth/bearer), where it never enters the store. If an argument has to
carry a secret-named field, `stitchKey.input` from `@stitchapi/query-core` keeps it out
of the cache key:

```ts
import { stitchKey } from '@stitchapi/query-core';

// inside endpoints: (build) => ({ ... })
getUser: build.query({
    queryFn: stitchQueryFn(getUser),
    serializeQueryArgs: ({ queryArgs }) => stitchKey.input(queryArgs) as object,
}),
```

Each secret-named value becomes a digest there, by the same rules as a
[TanStack Query key](https://stitchapi.dev/docs/integrations/tanstack-query#derived-keys-stitchkey).
`originalArgs` still holds the argument as it was.

## `stitchStreamUpdater` — streaming into the cache

RTK Query is the one cache lib here that models streaming. `stitchStreamUpdater(stitch)` returns an endpoint `onCacheEntryAdded` that folds a streaming stitch's `delta` chunks into the cached array. Seed the endpoint with an empty array:

```ts
chat: build.query<number[], { prompt: string }>({
    queryFn: () => ({ data: [] }),
    onCacheEntryAdded: stitchStreamUpdater<number>(chat),
}),
```

The cached data is the accumulated chunks (`'append'`, default) or the latest chunk — pass the mode directly: `stitchStreamUpdater(chat, 'replace')` (≡ `{ mode: 'replace' }`). When the cache entry is removed (the last component unsubscribes), the stream is aborted and its request severed.

In `append` mode each of the first 1,000 chunks is its own cache update; after that, the chunks that arrive within 16 ms go in together. Every chunk is kept.

A cache entry has no error slot that a streaming update can fill, so pass `onError` to hear about a failed stream: `stitchStreamUpdater(chat, { onError: (error) => report(error) })`. The chunks that arrived stay cached. Without `onError`, a stream that ends in an `error` event just ends.

## License

Apache-2.0

## Contributing

Issues and pull requests are welcome — see the [contributing guide](../../CONTRIBUTING.md) for local setup, the verify gate, and how to open a PR against `main`.
