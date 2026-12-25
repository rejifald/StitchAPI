# @stitchapi/express

[![npm](https://img.shields.io/npm/v/@stitchapi/express?color=2563EB&label=npm)](https://www.npmjs.com/package/@stitchapi/express)

**Express middleware + helpers for [StitchAPI](https://stitchapi.dev).** Attach a
`seam` to every request, stream a stitch's SSE output to the client, and map
Stitch errors to HTTP — three thin bridges between StitchAPI's backend primitive
(the `seam`, ADR 0002) and Express's `req`/`res`.

Express has no plugin/lifecycle/logger structure to bridge (cf.
[`@stitchapi/fastify`](https://stitchapi.dev/docs/integrations/fastify)), so this is the **shallow**
binding: a request handler, an SSE writer, and an error-handling middleware.
Works on Express 4 and 5.

```ts
import { stitch, stitchError } from '@stitchapi/express';
import express from 'express';
import { seam } from 'stitchapi';

// Build (and own) the seam once at startup.
const api = seam({ baseUrl: 'https://api.example.com' });

const app = express();

// Your auth middleware comes first: it verifies the session and sets `req.user`.
app.use(requireSession);

// Put a principal-bound seam on every request.
app.use(stitch({ seam: api, principal: (req) => req.user?.id }));

app.get('/me', async (req, res) => res.json(await req.stitch.stitch('/me')()));

// Map a thrown StitchError to an HTTP response (register after your routes).
app.use(stitchError.handler());
```

Importing the package augments Express's `Request` type, so `req.stitch` is typed
everywhere.

## The middleware: `stitch({ seam, principal? })`

On each request the middleware sets `req.stitch` (and mirrors it on
`res.locals.stitch`):

- `principal` returns an id → `req.stitch` is `seam.as(id)` — a
  **principal-bound** handle (separate auth sessions per principal, one shared
  throttle bucket). The principal lives in the closure, never in a call
  argument, so a handler can't impersonate another identity (ADR 0002 §2).
- `principal` returns `undefined` (or is omitted) → the **root** seam, unbound.

Take the id from an authenticated identity: a verified session or token. A request
header the client can set, such as `x-tenant`, is not one, unless a trusted proxy sets
it and strips the client's copy.

**Register it after your auth middleware.** `principal` runs when this middleware
does, so an identity set later is missed and the request gets the unbound root seam.
That includes auth on the route itself (`app.get('/me', requireSession, handler)`),
which runs after every earlier `app.use(...)`: put `stitch(...)` behind it on the route
too.

`currentStitch(req)` reads the same handle back as a typed value, or `undefined` if
the middleware never ran.

**Borrow, don't own.** The middleware never calls `seam.close()` — the seam
outlives any single request. You build it at startup and close it on shutdown,
mirroring StitchAPI's borrow-don't-own rule.

## Streaming: `streamStitchSse(res, source, options?)`

Stream a streaming/SSE stitch's `.stream()` to `res` as Server-Sent Events, by
writing `text/event-stream` frames straight to the socket. Each `delta` becomes a
`data:` frame; a run that succeeds ends with an `event: done` frame; a terminal `error`
event — **or a throw mid-stream** — ends it with an `event: stitch-error` frame;
other events (`start`/`progress`/`result`/…) are consumed but not
forwarded. On client disconnect (`res` — or `req`, when passed — emits `close`)
the upstream stitch stream is aborted.

```ts
import { sseSurface } from 'stitchapi/sse';

app.get('/chat', (req, res) => {
    const completion = req.stitch.stitch({
        kind: sseSurface,
        path: '/v1/messages',
    });
    return streamStitchSse(
        res,
        completion.stream({ body: { prompt: req.query.q } }),
        {
            delta: (chunk: any) => chunk.data, // pull the parsed payload out of each delta
            req, // also tear down if the request socket signals disconnect
        },
    );
});
```

Do not also `res.send()`/`res.json()` from the same handler — the helper owns the
response.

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
messages are known safe to expose:

```ts
streamStitchSse(res, completion.stream({ body: { prompt: req.query.q } }), {
    error: (e) => e.message, // opt in to the raw upstream message
});
```

Both `delta` and `error` also take the full object form — `delta: { data, event, id }`
and `error: { data, event, observe }` — e.g. `error.observe` logs the real failure
server-side while the client still gets the generic frame. That holds for a **throw**
too: an upstream generator that blows up mid-stream is caught, `error.observe` sees
the real failure, the client gets the same (generic by default) `stitch-error` frame,
and the response is closed rather than left hanging.

### Option types

`streamStitchSse` accepts **`ExpressStreamStitchSseOptions`** — `{ delta, error, done, retry }`
plus Express's own `req`. The unqualified **`StreamStitchSseOptions`** is exported
too and is the host-parity shape (`{ delta, error, done, retry }`, core's `SseEmitOptions`,
identical in `@stitchapi/{elysia,fastify,hono,nest}`); it carries no `req`. Annotate
a portable options object with `StreamStitchSseOptions`, and use
`ExpressStreamStitchSseOptions` as soon as you pass `req`:

```ts
import type { ExpressStreamStitchSseOptions } from '@stitchapi/express';

const sseOptions: ExpressStreamStitchSseOptions = {
    delta: (chunk: any) => chunk.data,
    req, // Express-only — not on the shared StreamStitchSseOptions
};
```

## Errors: `stitchError`

A failed stitch throws a `StitchError` carrying the upstream `status`. Register
`stitchError.handler()` **after your routes** so handlers need no per-route
try/catch — it maps a StitchError to a JSON response and `next(err)`s everything
else (so Express's default handler, and any error middleware after it, stays in
charge):

```ts
app.use(stitchError.handler());
// default 502, body `{ error: { status: 502, message: 'Bad Gateway' } }` — neither the upstream's
// 401/404/etc. status nor the raw error message is leaked to your client (a
// transport failure would otherwise read like `getaddrinfo ENOTFOUND
// payments.internal.corp`, disclosing internal topology).

// propagate the upstream status instead:
app.use(stitchError.handler({ status: (e) => e.status ?? 502 }));

// or shape your own error envelope (this opts in to the raw message):
app.use(
    stitchError.handler({
        body: (e, status) => ({ code: status, msg: e.message }),
    }),
);
```

`stitchError.is(err)` is the guard on its own, for when you want to branch on a Stitch
failure yourself. It runs core's `isStitchError`, so a subclass such as `RateLimitError` is
mapped like the base class.

Note: an Express error middleware is matched by its 4-arg arity — `stitchError.handler`
returns a `(err, req, res, next)` function for exactly that reason.

`stitchError` is the same namespace every `@stitchapi` host adapter exports for this one
concept: `.is` everywhere, `.map` wherever the framework has a mapped value to return, and
`.handler` wherever it has an error hook to register on.
Express has no `.map`: its error middleware writes onto `res` and
returns no mapped value to hand back.

## Contributing

Issues and pull requests are welcome — see the [contributing guide](../../CONTRIBUTING.md) for local setup, the verify gate, and how to open a PR against `main`.
