# @stitchapi/hono

[![npm](https://img.shields.io/npm/v/@stitchapi/hono?color=2563EB&label=npm)](https://www.npmjs.com/package/@stitchapi/hono)

**Hono middleware + helpers for [StitchAPI](https://stitchapi.dev).** Put a
`seam` on the request context, stream a stitch's SSE output to the client, and
map Stitch errors to HTTP — three thin bridges between StitchAPI's backend
primitive (the `seam`, ADR 0002) and Hono's Fetch-based request model.

**Edge/multi-runtime by construction.** Every import is from `hono` or
`stitchapi`; there are **no `node:*` imports**, so the package runs unchanged on
Node, Cloudflare Workers, Deno, Bun and Vercel Edge.

```ts
import { type StitchEnv, stitch } from '@stitchapi/hono';
import { Hono } from 'hono';
import { seam } from 'stitchapi';

// Build (and own) the seam once at startup.
const api = seam({ baseUrl: 'https://api.example.com' });

const app = new Hono<StitchEnv>();

// Your auth middleware comes first: it verifies the session and calls `c.set('user', …)`.
app.use(requireSession);

// Put a principal-bound seam on every request's context.
app.use(stitch({ seam: api, principal: (c) => c.get('user')?.id }));

app.get('/me', (c) => c.json(c.get('stitch').stitch('/me')()));
```

## The middleware: `stitch({ seam, principal? })`

On each request the middleware sets `c.set('stitch', …)`:

- `principal` returns an id → the context seam is `seam.as(id)` — a
  **principal-bound** handle (separate auth sessions per principal, one shared
  throttle bucket). The principal lives in the closure, never in a call
  argument, so a handler can't impersonate another identity (ADR 0002 §2).
- `principal` returns `undefined` (or is omitted) → the **root** seam, unbound.

Take the id from an authenticated identity: a verified session or token. A request
header the client can set, such as `x-tenant`, is not one, unless a trusted proxy sets
it and strips the client's copy.

**Register it after your auth middleware.** `principal` runs when this middleware
does, so an identity set later is missed and the request gets the unbound root seam.
That includes auth on the route itself (`app.get('/me', requireSession, handler)`):
put `stitch(...)` behind it on the route too.

Parametrise your app with `StitchEnv` so `c.get('stitch')` is typed. Have other
variables? Intersect: `new Hono<StitchEnv & MyEnv>()`.

**Borrow, don't own.** The middleware never calls `seam.close()` — the seam
outlives any single request. You build it at startup and close it on shutdown,
mirroring StitchAPI's borrow-don't-own rule.

## Streaming: `streamStitchSse(c, source, options?)`

Stream a streaming/SSE stitch's `.stream()` to the client as Server-Sent Events,
via Hono's `streamSSE`. Each `delta` becomes a `data:` message; a run that
succeeds ends with an `event: done` message; a terminal `error` event (or a throw)
ends it with an `event: stitch-error` message; other events
(`start`/`progress`/`result`/…) are consumed but not forwarded. On client
disconnect the upstream stitch stream is aborted.

```ts
import { sseSurface } from 'stitchapi/sse';

app.get('/chat', (c) => {
    const completion = c
        .get('stitch')
        .stitch({ kind: sseSurface, path: '/v1/messages' });
    return streamStitchSse(
        c,
        completion.stream({ body: { prompt: c.req.query('q') } }),
        {
            delta: (chunk: any) => chunk.data, // pull the parsed event payload out of each delta
        },
    );
});
```

A browser `EventSource` reconnects when a stream ends, which runs the stitch again. Close
it on either final frame:

```js
const events = new EventSource('/chat');
events.onmessage = (e) => append(e.data);
events.addEventListener('done', () => events.close());
events.addEventListener('stitch-error', () => events.close());
```

`done: false` leaves the `done` frame out, and `retry` (`3000` or `'3s'`) sets how long the
browser waits before it reconnects.

By default the `stitch-error` frame's data is `{"status":502,"message":"Bad Gateway"}`: the
same generic values the error reply gives, **not** the raw error message. That message can
disclose internal network topology (a transport failure reads like `getaddrinfo ENOTFOUND
payments.internal.corp`) or the upstream's status (`HTTP 401`) to the client. Pass `error` to opt in when the upstream
messages are known safe; `error.observe` still receives the real failure
server-side for logging:

```ts
return streamStitchSse(
    c,
    completion.stream({ body: { prompt: c.req.query('q') } }),
    {
        error: {
            data: (e) => e.message, // opt in to the raw upstream message
            observe: (err) => c.get('log').error(err), // real failure, server-side only
        },
    },
);
```

Both `delta` and `error` also accept a bare function as shorthand for `{ data }` —
`delta: (c) => c.text`, `error: (e) => e.message` — plus `delta.event` / `delta.id`
and `error.event` for the SSE `event:` / `id:` lines.

## Errors: `stitchError`

A failed stitch rejects with a `StitchError` carrying the upstream `status`.
Register `stitchError.handler()` as your app's `onError` so handlers need no per-route
try/catch. An `HTTPException` keeps its own response, and any other error is logged with
`console.error` and answered with a generic `500` of the same shape:

```ts
app.onError(stitchError.handler());
// default 502, body `{ error: { status: 502, message: 'Bad Gateway' } }` — neither the upstream's
// 401/404/etc. status nor the raw error message is leaked to your client (a
// transport failure would otherwise read like `getaddrinfo ENOTFOUND
// payments.internal.corp`, disclosing internal topology).

// propagate the upstream status instead:
app.onError(stitchError.handler({ status: (e) => e.status ?? 502 }));

// or shape your own error envelope (this opts in to the raw message):
app.onError(stitchError.handler({ body: (e) => ({ error: e.message }) }));
```

A rate limit that carries the upstream's wait also sends `Retry-After`. `disclose: true` puts
the raw message in the same body, and `body` replaces the body.

Or map a single error by hand — `stitchError.map` returns a Hono `HTTPException`, or
`undefined` for a non-Stitch error so you can rethrow it untouched:

```ts
try {
    return c.json(await c.get('stitch').stitch('/users')());
} catch (err) {
    throw stitchError.map(err) ?? err;
}
```

`stitchError.is(err)` is the guard on its own. It runs core's `isStitchError`, so a subclass
such as `RateLimitError` is mapped like the base class.

`stitchError` is the same namespace every `@stitchapi` host adapter exports for this one
concept: `.is` everywhere, `.map` wherever the framework has a mapped value to return, and
`.handler` wherever it has an error hook to register on.

## Pairing with a store

On Cloudflare Workers / multi-runtime deployments, pair the seam with a shared
store so throttle + sessions are fleet-wide — see
[`@stitchapi/redis`](https://stitchapi.dev). (A Workers-KV store pairing is a
tracked follow-up.)

## Contributing

Issues and pull requests are welcome — see the [contributing guide](../../CONTRIBUTING.md) for local setup, the verify gate, and how to open a PR against `main`.
