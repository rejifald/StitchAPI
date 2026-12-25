# @stitchapi/elysia

[![npm](https://img.shields.io/npm/v/@stitchapi/elysia?color=2563EB&label=npm)](https://www.npmjs.com/package/@stitchapi/elysia)

An **[Elysia](https://elysiajs.com) plugin** for [StitchAPI](https://stitchapi.dev).
`.use()` it and every request gets a [`seam`](https://stitchapi.dev) on its
context — a **request-scoped principal** bound per request — plus two bridges into
Elysia's Web-standard world: **SSE** streaming and a stitch-error → HTTP mapping.

```ts
import { stitch } from '@stitchapi/elysia';
import { Elysia } from 'elysia';
import { seam } from 'stitchapi';

const api = seam({ baseUrl: 'https://api.example.com' });
const users = new WeakMap<Request, { id: string }>();

const app = new Elysia()
    // Authenticate first, and keep the verified user by request.
    .onRequest(async ({ request }) => {
        const user = await verifySession(request);
        if (user) users.set(request, user);
    })
    .use(
        stitch({
            seam: api,
            principal: ({ request }) => users.get(request)?.id,
        }),
    )
    .get('/me', ({ stitch }) => stitch.stitch('/me')())
    .listen(3000);
```

Elysia is **Bun-first**, but the plugin imports only `elysia` and `stitchapi`
(no `node:*`), so it runs unchanged on Bun, Node, Deno and the edge.

## What it does

- **Puts a seam on the context.** `.derive` runs per request and adds `stitch`
  to the context, so a handler reads it off the destructured context:
  `({ stitch }) => stitch.stitch('/path')()`.
- **Binds a request-scoped principal.** With a `principal` resolver, every
  request's `stitch` is a `seam.as(principal)` handle — a separate session/token
  over the **shared** store + throttle. This is the trusted boundary StitchAPI's
  seam exists for: the principal lives in the closure, so a handler can never name
  another identity (ADR 0002).
- **SSE bridge.** `streamStitchSse(stream)` turns a stitch's `.stream()` output
  into a `text/event-stream` `Response` you return straight from a handler.
- **Error bridge.** A thrown `StitchError` is mapped to an HTTP response
  (`502` by default) via the plugin's `.onError`, so handlers need no try/catch.

## Seam: borrow, don't own

The plugin **borrows** the seam — it never closes it. Build it once at startup and
`seam.close()` it on shutdown yourself (the seam outlives any single request):

```ts
const api = seam({ baseUrl: 'https://api.example.com' });
const app = new Elysia().use(stitch({ seam: api }));
// on shutdown: await api.close();
```

## Principal binding

Take the id from an authenticated identity: a session or token your app has verified,
as `users` holds in the example at the top. A request header the client can set, such as
`x-tenant`, is not one, unless a trusted proxy sets it and strips the client's copy.

**Authenticate before the plugin's `.derive`.** `principal` runs there and sees only the
`Request`, so set the identity in `.onRequest`, or in a `.derive` registered before
`.use(stitch(...))`. `.resolve`, `beforeHandle` and macros run later: an identity set
there is missed and the request gets the unbound root seam.

Return `undefined` to fall back to the unbound root seam for that request (e.g.
anonymous). The principal-bound handle is **lifecycle-free** — only the root seam
the app owns carries `close` / `flush` / `invalidate`.

## SSE streaming

```ts
import { streamStitchSse } from '@stitchapi/elysia';
import { sseSurface } from 'stitchapi/sse';

app.get('/chat', ({ stitch, query }) => {
    const chat = stitch.stitch({ kind: sseSurface, path: '/v1/messages' });
    return streamStitchSse(chat.stream({ body: { prompt: query.q } }), {
        delta: (chunk: any) => chunk.data, // pull text out of a structured chunk
    });
});
```

Each `delta` chunk becomes one SSE message (label it with `event`, add a
last-event id with `id: (chunk, index) => string`); a run that succeeds ends with an
`event: done` message, and an `error` event (or a throw) ends it with an
`event: stitch-error` message; and a
client disconnect cancels the body and aborts the upstream stitch stream rather
than leaving it running. Other events (`start`/`progress`/`result`/…) are not
forwarded.

By default the `stitch-error` frame's data is `{"status":502,"message":"Bad Gateway"}`: the
same generic values the error reply gives, **not** the raw error message. That message can
disclose internal network topology (a transport failure reads like `getaddrinfo ENOTFOUND
payments.internal.corp`) or the upstream's status (`HTTP 401`) to the client. Pass
`error` to opt in when the upstream messages are known safe (`error: (e) => e.message`), and
use the object form to observe the real failure server-side:

```ts
return streamStitchSse(chat.stream(), {
    error: { observe: (err) => log.error(err) }, // the raw failure, server-side only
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

## Error handling

The plugin registers an `.onError` that maps a `StitchError` to an HTTP response
and lets every other error fall through to Elysia's default handling. By default
the status is `502` **and** the body is a generic, status-tied message
(`{ error: { status: 502, message: 'Bad Gateway' } }`) — the raw `err.message` is withheld, because it can
leak an internal hostname (`getaddrinfo ENOTFOUND payments.internal.corp`) or the
upstream's status (`HTTP 401`) to an untrusted client:

```ts
new Elysia().use(
    stitch({
        seam: api,
        // propagate the upstream status instead of the safe 502 default:
        onError: { status: (e) => e.status ?? 502 },
        // opt in to the raw message (only when upstream messages are safe to expose):
        // onError: { body: (e) => ({ error: e.message }) },
    }),
);
```

A rate limit that carries the upstream's wait also sends `Retry-After`. `disclose: true` puts
the raw message in the same body, and `body` replaces the body.

Set `onError: false` to register none and wire your own with
`stitchError.handler(options)` or `stitchError.map(err, options)`;
`stitchError.is(err)` is the guard on its own. It runs core's `isStitchError`, so a subclass
such as `RateLimitError` is mapped like the base class.

`stitchError` is the same namespace every `@stitchapi` host adapter exports for this one
concept: `.is` everywhere, `.map` wherever the framework has a mapped value to return, and
`.handler` wherever it has an error hook to register on.
The plugin **option** keeps Elysia's own word (`onError`) while the
**export** is shared vocabulary.

## API

| Export            | Kind     | Purpose                                            |
| ----------------- | -------- | -------------------------------------------------- |
| `stitch`          | function | The plugin — `.use(stitch({ seam, principal? }))`  |
| `streamStitchSse` | function | Stream a stitch's `.stream()` as an SSE `Response` |
| `stitchError`     | object   | `.is` narrows · `.map` → `Response` · `.handler`   |

`stitchapi` and `elysia` are **peer dependencies** — bring your own.

## Contributing

Issues and pull requests are welcome — see the [contributing guide](../../CONTRIBUTING.md) for local setup, the verify gate, and how to open a PR against `main`.
