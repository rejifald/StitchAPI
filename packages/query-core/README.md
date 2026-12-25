# @stitchapi/query-core

[![npm](https://img.shields.io/npm/v/@stitchapi/query-core?color=2563EB&label=npm)](https://www.npmjs.com/package/@stitchapi/query-core)

A tiny, **framework-agnostic** reactive store wrapping a [StitchAPI](https://stitchapi.dev) call. It turns a one-shot `stitch(...)` into a `subscribe` / `getSnapshot` handle — the kind React's `useSyncExternalStore` (and the equivalent primitives in Vue, Svelte, and Solid) consume directly.

This package imports **no framework** and **no `node:*`**, so it is browser- and edge-safe. It is the shared core behind [`@stitchapi/react`](../react); the React hooks are a thin binding over it, which is what makes Vue/Svelte/Solid bindings cheap follow-ons.

## Why

A `stitch` is a typed declarative call: invoking it returns a `StitchResult<T>` that is both **awaitable** (the validated output) and **streamable** (`.stream()` yields `delta` chunks and a terminal `result`). StitchAPI deliberately is **not** a UI state library — it leaves the reactive lifecycle (status transitions, cancellation, re-fetching, streaming re-renders) to the host. This store owns exactly that lifecycle, and nothing more.

## Install

```sh
pnpm add @stitchapi/query-core@rc stitchapi@rc
```

`stitchapi` is a peer dependency (`^1.0.0-rc.1`).

## API

### `createStitchQuery(stitch, input, options?)`

Returns a `StitchQuery<T>`:

```ts
interface StitchQuery<T> {
    subscribe(listener: () => void): () => void;
    getSnapshot(): StitchQueryResult<T>;
    refetch(): void;
    cancel(): void;
    setCallbacks(callbacks: {
        onSuccess?: (data: T) => void;
        onError?: (error: unknown) => void;
    }): void;
    destroy(): void;
}
```

The handle owns the lifecycle, so a binding only mirrors snapshots:

- **Creating one has no side effect.** The first subscriber starts the run (when `enabled`); the last one leaving aborts it and publishes nothing, so the state goes back to what it was before that run. The next subscriber starts again on the same handle.
- **`refetch()`** runs with or without subscribers. It keeps the previous `data` until the new run replaces it. A failed refetch keeps it too.
- **`cancel()`** aborts and settles as `error` with an error named `AbortError`. It keeps `data` and does not call `onError`. With nothing in flight it does nothing.
- **`setCallbacks()`** replaces `onSuccess` / `onError` without a new handle. The object is read when a run settles, so one object with getters stays current.
- **`destroy()`** ends the handle for good. An unmount does not need it: unsubscribing is enough.
- **The run's `signal` reaches the stitch**, merged with an `input.signal` of yours. Either one aborts.

When each framework binding re-creates its handle is listed in [the query lifecycle](https://stitchapi.dev/docs/integrations/react#the-query-lifecycle).

### `StitchQueryResult<T>`

```ts
interface StitchQueryResult<T> {
    status: 'idle' | 'pending' | 'streaming' | 'success' | 'error';
    data: T | undefined;
    error: unknown;
    chunks: readonly unknown[];
    isFetching: boolean;
    isPending: boolean;
    isError: boolean;
    isSuccess: boolean;
    isStreaming: boolean;
}
```

`status` says what there is to show, and `isFetching` whether any run is in flight. `pending` means no data yet; a refetch with data on display leaves `status` as it is (usually `success`) with `isFetching: true`. A streaming refetch keeps the old data until its first new `delta`.

Snapshots are **identity-stable** between real changes — the store only hands out a new object when something actually changed, so `useSyncExternalStore` never tears or loops.

### Options

| Option      | Default    | Meaning                                                                                                                                                                    |
| ----------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `streaming` | `false`    | Drive the call through `.stream()` and update state per `delta` (for `sse`/`stream` surfaces).                                                                             |
| `mode`      | `'append'` | Streaming fold: `'append'` collects chunks into `data`/`chunks`; `'replace'` keeps only the latest chunk. After 1,000 chunks, `'append'` publishes at most once per 16 ms. |
| `enabled`   | `true`     | The first subscriber starts the run. `false` starts `idle`; fetch via `refetch()`.                                                                                         |
| `onSuccess` | —          | Called with the validated value on success.                                                                                                                                |
| `onError`   | —          | Called with the thrown reason on failure.                                                                                                                                  |

### `changeKey(input, stitch?)` — for binding authors

A string that differs whenever the input differs, for a framework that hands over a fresh literal on every render (React, Vue). Pass the stitch too, and the input `.with()` bound to it counts. Bytes count by content (a large value by its length and a sample), a file by its own fields alone. **It holds raw secret values: never put it in a query key and never log it.** Use `stitchKey` for anything that is stored or shown.

### TanStack Query interop

`@stitchapi/query-core` also owns the one shared implementation behind every framework binding's TanStack adapter — the key format cannot drift between frameworks (`@stitchapi/swr` forks it and is pinned to it by a shared fixture table):

```ts
import { stitchKey, stitchQueryOptions } from '@stitchapi/query-core';
import type { StitchQueryOptions } from '@stitchapi/query-core';

// [name, sanitised input] — signal/onProgress dropped, secret values replaced by a digest
const key = stitchKey.of(getUser, { params: { id: '1' } });

// A TanStack-compatible `{ queryKey, queryFn }` POJO — no @tanstack/* dependency
const options = stitchQueryOptions(getUser, { params: { id: '1' } });
```

- **`stitchQueryOptions(stitch, input)`** returns a `StitchQueryOptions<T>` (`{ queryKey, queryFn }` — TanStack's own field names, kept verbatim as a standards-interop carve-out). Pass it straight to `useQuery` / `createQuery` / `injectQuery`. Its `queryFn` hands TanStack's `signal` to the stitch, so a cancelled query severs its request.
- **`stitchKey.of(stitch, input)`** builds the canonical cache key: a stable stitch name plus a sanitised input.
- **`stitchKey.name(stitch)`** and **`stitchKey.input(input, stitch?)`** expose the two key segments for bindings that compose keys themselves. The name is the stitch's `name`, else its surface kind (unless `http`), method (unless `GET`), endpoint, a `doc:<digest>` of a GraphQL document and its `operationName`, a `headers:<digest>` of static headers and the kind of `auth`; the address a function `url` / `baseUrl` returns joins as `address:<digest>`, so name a stitch whose address changes on every read (a timestamp, a signature). A `principal:<digest>` follows when `seam.as(id)` bound one. Which credential `auth` holds is not in the key: give each account its own `seam({ auth }).as(account.id)`. `stitchKey.input` covers the input `.with()` bound when given the stitch, and never puts a secret in a key: it drops runtime-only `signal`/`onProgress` and replaces the value of every secret-named field, at any depth (`authorization`, `cookie`, `*-key`, `*session*`, plus core's `secrets.has` names — including anything widened via `secrets.register`), with `[redacted:<digest>]`, a 64-bit digest that tells two tokens apart without showing either. An object with a `toJSON` is read as what that returns. A file, a stream, a `FormData`, a `Map` or binary data over 1 KB becomes `{ $instance: '…' }`, one token per object. A `bigint` is tagged `{ $bigint: '…' }`; a circular input throws.
- The digest is deterministic, so it cannot protect a low-entropy secret (a PIN, a short password) from anyone who can read the cache and guess. See the [TanStack Query guide](https://stitchapi.dev/docs/integrations/tanstack-query#derived-keys-stitchkey).

## Example

```ts
import { createStitchQuery } from '@stitchapi/query-core';
import { stitch } from 'stitchapi';

const getUser = stitch({
    baseUrl: 'https://api.example.com',
    path: '/users/{id}',
});

const q = createStitchQuery(getUser, { params: { id: '1' } });
q.subscribe(() => {
    const s = q.getSnapshot();
    if (s.isSuccess) console.log(s.data);
});
```

### Streaming

```ts
// a streaming surface
import { createStitchQuery } from '@stitchapi/query-core';
import { sse } from 'stitchapi';

const tokens = sse({ url: 'https://api.example.com/chat' });
const q = createStitchQuery(tokens, undefined, { streaming: true });
// q.getSnapshot().chunks grows as each `delta` arrives; status is 'streaming'
// until the terminal `result`, then 'success'.
```

## License

Apache-2.0

## Contributing

Issues and pull requests are welcome — see the [contributing guide](../../CONTRIBUTING.md) for local setup, the verify gate, and how to open a PR against `main`.
