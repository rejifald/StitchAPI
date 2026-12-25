# @stitchapi/download

Batch downloader / manager for [StitchAPI](https://stitchapi.dev), built on core's buffered
`download()` surface. It sequences a **list** of downloads with bounded concurrency and adds the
niceties a single `download()` call can't: FIFO admission, per-item settling, cancellation, aggregate
progress + ETA, a forward-progress **idle timeout**, and opt-in same-URL **dedupe**.

- **Zero runtime dependencies.** `stitchapi` is a peer dep; nothing else ships.
- **Browser-first.** The surface returns `Blob`s and never touches disk — the same code runs in Node
  and the browser.
- **Rides core's resilience.** Every item is a real `download()` stitch, so retry / throttle / timeout
  / circuit / auth all apply per item — this package only orchestrates the batch.

```bash
pnpm add @stitchapi/download@rc stitchapi@rc
```

## One-shot: `downloadAll`

```ts
import { downloadAll } from '@stitchapi/download';

const batch = downloadAll(
    ['https://cdn.example.com/a.zip', 'https://cdn.example.com/b.zip'],
    {
        concurrency: 4,
        onProgress: (p) =>
            console.log(`${p.completed}/${p.count}`, p.eta, 'ms left'),
    },
);

const results = await batch; // never throws — settles per item, in enqueue order
for (const r of results) {
    if (r.status === 'fulfilled') save(r.data.blob, r.data.filename);
    else if (r.status === 'rejected')
        console.warn(r.id, r.code, r.retryable ? '(retryable)' : '(terminal)');
    // r.status === 'cancelled' → skipped
}
```

`Promise.allSettled`'s three-arm shape (plus a `cancelled` arm of ours), but with StitchAPI's house
words for the payloads: the success arm carries **`data`** and the failure arm carries **`error`**,
as every other StitchAPI runtime envelope does.

Each item is either a URL string or a partial `download()` config (`{ id?, baseUrl, path, retry, … }`).
Shared config goes in `defaults`; per-item fields win:

```ts
downloadAll([{ path: '/a' }, { path: '/b', retry: { attempts: 5 } }], {
    defaults: {
        baseUrl: 'https://api.example.com',
        throttle: { concurrency: 4, pool: 'host' },
    },
});
```

An item's `id` defaults to its URL with the userinfo and the secret query values removed, so a signed
URL's signature doesn't reach your logs through `r.id`. Two URLs that differ only in such a value get
the second id from the enqueue index. Read the id off the handle or the result, or set your own `id`,
which you should also do when the secret is part of the URL's path.

`filename` is one bare file name, never a path, but the server chooses it. Before you write to disk,
check the extension and decide what happens when the file already exists.

### Shared credentials

`auth` and `headers` in `defaults` go only to the origin of `defaults.baseUrl`. An item that resolves
to any other origin is requested without them, so a list of URLs from an API can't carry your token
to a host you never named. Only `accept`, `accept-language`, `content-language` and `content-type`
always go along. List further origins in `trusted`:

```ts
downloadAll(urls, {
    defaults: { baseUrl: 'https://api.example.com', auth },
    trusted: 'https://cdn.example.com', // or a list; scheme, host and port must all match
});
```

An item that sets its own `auth` or `headers` always sends them, and one that sets either to `undefined`
goes without the shared one. The `baseUrl` must be absolute, since a relative one names no origin. With
credentials but no absolute `baseUrl` in `defaults`, `trusted` is required: without it they are sent
nowhere, and the batch warns. A custom
`adapter` or a hook that adds a credential is your own code, and this rule doesn't reach it.

## Control

```ts
const batch = downloadAll(items, { concurrency: 2 });
batch.cancel(id); // cancel ONE — in-flight aborts and its slot goes to the next queued item;
//   a still-queued item just drops (no slot freed, next item not skipped)
batch.cancel(); // omit the id to cancel EVERYTHING — in-flight abort, queue drains
batch.snapshot(); // { progress, items:[{ id, phase, status? }] } — live
```

Pass an `AbortSignal` as `signal` to wire cancel-all to an external controller. The batch listens to
it only while items are unsettled, so one long-lived signal can serve many batches.

## Stateful: `DownloadManager`

Enqueue over time (the manager `downloadAll` is built on):

```ts
import { DownloadManager } from '@stitchapi/download';

const mgr = new DownloadManager({
    concurrency: 3,
    onItemSettled: (r) => log(r),
});
const handle = mgr.add('https://cdn.example.com/late.bin');
handle.cancel();
const result = await handle.done; // this item's ItemResult
mgr.forget(handle.id); // release its Blob; omit the id to release every settled item
await mgr.drained(); // resolves when the whole queue drains
```

The manager keeps every result, `Blob` included, for `results()` and `snapshot()`. In a manager that
lives as long as your process, call `forget(id)` once you have used a result, or memory grows by the
size of every file. An unsettled item is left alone, and the aggregate progress still counts a
forgotten one.

## Forward progress: `idle`

`download()`'s `timeout` is wall-clock — it fires on total elapsed time whether or not bytes are
arriving, so a healthy-but-slow download dies by the same clock as a dead stall. `idle` is a
different clock: it resets on **every** progress chunk, so a slow stream survives while a genuinely
stalled one is aborted (surfacing as a retryable `IDLE_TIMEOUT`).

```ts
downloadAll(urls, { idle: '10s' }); // abort an item after 10s of NO new bytes
```

Two clocks, two words — the batch's `idle` and the stitch's wall-clock `timeout` (set per item, or
under `defaults`) never share a name, and both take `number | string`.

It defaults to `'5m'` and runs from the moment the item takes its slot, so time spent in a `throttle`
queue or a retry backoff counts too. `idle: Infinity` turns it off.

## Limits

Every item has three limits, so a slow or endless response can't hold a slot or fill memory for good:

| Limit         | Default                    | Change it                                                    |
| ------------- | -------------------------- | ------------------------------------------------------------ |
| No new bytes  | `idle: '5m'`               | `idle: '30s'`, or `Infinity` for none                        |
| Total time    | `timeout: { total: '1h' }` | your own `timeout`, or `timeout: undefined` for none         |
| Response size | `body: '1gb'`              | `body: '50mb'` (≡ `{ max: '50mb' }`), or `Infinity` for none |

An item over `body` is aborted as soon as the declared or the received size passes the limit, and
rejects with a `DownloadTooLargeError`, code `TOO_LARGE`, not retryable. The limit is per item, and up
to `concurrency` items buffer at once.

Set `timeout` on an item, or under `defaults` for the whole batch. `timeout: { total: Infinity }` doesn't
lift the limit: a timer holds at most 24 days, and an item with a longer `total` fails at once. An item
whose `timeout` is `undefined` has no limit on its total time, also when `defaults` sets one. (Where
TypeScript's `exactOptionalPropertyTypes` rejects that, `'24d'` is the longest `total`.)

The limits and `cancel` end a request through its `signal`, so a custom `adapter` has to honour it.

## Error classification

A bare `fetch failed` says nothing about whether retrying is worth it. This package captures the raw
transport error per item (via a `hooks.onError` seam, which also catches a thrown non-`Error`) and
classifies the rejection:

```ts
{ id, status: 'rejected', error /* StitchError */, retryable: true, code: 'UND_ERR_SOCKET' }
```

`retryable` is `true` for transport faults, `5xx`, `429`, `408`, and idle-timeouts; `false` for
terminal `4xx` and for an item over the size limit. `code` is a best-effort machine code (`UND_ERR_SOCKET`, `HTTP_404`, `IDLE_TIMEOUT`, `TOO_LARGE`, …).

### Error classes

`DownloadCancelledError`, `DownloadIdleTimeoutError` and `DownloadTooLargeError` are exported, and all
**subclass `StitchError`** — so they carry its whole field set (`status`, `attempts`, `body`, `url`) and keep
their own `name` as the discriminator. Branch on the subclass first; a leading `instanceof
StitchError` arm swallows them.

A stalled item settles with the `DownloadIdleTimeoutError` **itself**, so the window that elapsed is
readable on the error you are handed rather than hidden one level down on `.cause`:

```ts
if (r.status === 'rejected' && r.error instanceof DownloadIdleTimeoutError)
    console.warn(r.id, `stalled for ${r.error.idle}ms`);
```

Cancelling is not a failure, so the `cancelled` arm carries no `error`. `DownloadCancelledError` is
the **abort reason** instead: a `hooks.onError` you supply (per item or under `defaults`) receives
that instance, which is how a deliberate cancel is told apart from a transport fault.

## Same-URL dedupe

By default every item is an **independent** fetch — predictable, no cross-item coupling. Opt in to
collapse duplicates onto a single in-flight request:

```ts
downloadAll([url, url], { dedupe: true }); // one request on the wire; both handles get the same Blob
```

**Keyed off the resolved request**, not off how you spelled it. Items collapse when they resolve to
the same target — `defaults` merged under the item, then `baseUrl` + `path` (or a whole `url`), with
the query string sorted — so all of these are one fetch:

```ts
downloadAll([{ path: '/a' }, { path: '/a' }], {
    dedupe: true,
    defaults: { baseUrl: 'https://cdn.example.com' },
});
downloadAll([{ path: '/a?x=1&y=2' }, { path: '/a?y=2&x=1' }], { dedupe: true });
```

An item's own `id` still wins where it has one: naming two items alike declares them one download
(whatever their URLs), and naming them apart keeps them apart (whatever their URLs). An `id` never
matches a URL.

**Items that ask differently are never shared**, whatever their `id`. Their own `headers` must be equal,
and their `auth`, `adapter` and other objects or functions must be the same instance. So two items that
carry different credentials for one URL are two requests, and each gets its own response. `name`,
`retry`, `timeout`, `throttle` and `circuit` aren't compared: the item that opens the request brings its
own.

**Cancel is ref-counted.** Every sharer cancels independently and settles `cancelled` on its own; the
request on the wire is aborted only when the **last** sharer cancels. Cancelling the item that opened
the request does not fail the others — the fetch outlives it, and its progress and `idle` window pass
to a survivor.

**It coalesces requests in flight; it is not a cache.** Only items whose lifetimes overlap collapse.
An item admitted after the shared request has settled starts a fresh one — a just-finished `Blob` is
never replayed onto a later item, and neither is a just-finished failure. With `concurrency: 1`, two
identical items are therefore two requests: the second is admitted only once the first has settled.

## License

Apache-2.0
