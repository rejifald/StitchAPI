# @stitchapi/nest

[![npm](https://img.shields.io/npm/v/@stitchapi/nest?color=2563EB&label=npm)](https://www.npmjs.com/package/@stitchapi/nest)

First-class [NestJS](https://nestjs.com) integration for
[StitchAPI](https://stitchapi.dev) — design captured in
[ADR 0006](../../docs/adr/0006-nestjs-integration.md).

It is a **thin** package: `StitchModule` wires StitchAPI's `seam` into Nest's DI
graph, plus bridge helpers (a `Logger` sink, `ConfigService` secrets), an exception
filter, and an SSE bridge. It adds **no capability** — every piece sits on a core
extension point, and the `Logger` sink and `ConfigService` bridge **delegate** to core's
`loggerSink` / `credential.from` rather than reimplement them. So `stitchapi` stays a peer
dependency and the package forks nothing (contract-not-dependency).

```sh
pnpm add @stitchapi/nest@rc stitchapi@rc
# peers you already have in a Nest app: @nestjs/common, @nestjs/core, rxjs, reflect-metadata
```

> [!IMPORTANT]
>
> Call `app.enableShutdownHooks()` in `main.ts`. Without it Nest never fires
> `OnApplicationShutdown`, so the seam's trace is not flushed and its store not closed.

## Configure the shared client — `forRoot` / `forRootAsync`

`forRoot` configures the app-wide shared infrastructure (one `store`, one trace
sink) and a default seam carrying your `SeamConfig` defaults (`baseUrl`, `headers`,
`auth`, `retry`, `throttle`, `cache`, …). The **Nest `Logger` bridge is on by
default** (`logger: true` → `nestLoggerSink(new Logger('Stitch'))`, the same default
as `@stitchapi/fastify`'s plugin): pass sink options (`logger: { lifecycle: false }`),
set `logger: false` to leave tracing as core configures it (off), or set an explicit
`trace` — it wins over the bridge.

```ts
import { StitchModule, fromNestConfig } from '@stitchapi/nest';
import { bearer } from 'stitchapi/auth';

@Module({
    imports: [
        StitchModule.forRootAsync({
            imports: [ConfigModule],
            inject: [ConfigService],
            useFactory: (config: ConfigService) => ({
                baseUrl: config.getOrThrow('API_BASE_URL'),
                store: new RedisStore(config.getOrThrow('REDIS_URL')), // any StitchStore
                auth: bearer(fromNestConfig(config)('API_TOKEN')),
                // logger: false, // opt out of the default Nest Logger trace bridge
            }),
        }),
    ],
})
export class AppModule {}
```

## Injectable stitches — `forFeature` + `defineStitch`

Declare stitches with `defineStitch(build)` — the injection **token is optional** (a
unique `Symbol` is generated; pass `defineStitch(token, build)` only when you need a
stable, well-known token). Register them per feature module, which may also own its
**own upstream seam** (a `seam.config` with its `baseUrl`/`auth`), built over the shared
store + trace — omit `seam` to attach the stitches to the default seam.

```ts
// users.stitches.ts
export const GetUser = defineStitch((s) =>
    s.stitch({ name: 'getUser', path: '/users/{id}', output: UserSchema }),
);

@Module({
    imports: [
        StitchModule.forFeature({
            seam: {
                config: {
                    baseUrl: 'https://api.example.com',
                    auth: bearer(env('TOKEN')),
                },
            },
            stitches: [GetUser],
        }),
    ],
})
export class UsersModule {}

@Injectable()
export class UsersService {
    // Injected<typeof GetUser> keeps the type linked to the definition.
    constructor(
        @InjectStitch(GetUser)
        private readonly getUser: Injected<typeof GetUser>,
    ) {}
    find(id: string) {
        return this.getUser({ params: { id } }); // PromiseLike<User>; .stream() for events
    }
}
```

## Multi-tenant — `forFeatureScoped` (principal in request scope)

Multi-tenancy is **principal-scoped over the shared store** (separate sessions/tokens
per tenant, one connection pool) — never a per-request store. `forFeatureScoped` wires
the request-scoped `seam.as(principal)` handle and the request-scoped stitches for you:

```ts
@Module({
    imports: [
        StitchModule.forFeatureScoped({
            seam: {
                config: {
                    baseUrl: 'https://api.example.com',
                    auth: bearer(env('TOKEN')),
                },
            },
            stitches: [GetUser],
            principal: (req) => req.user?.tenantId,
        }),
    ],
})
export class UsersModule implements NestModule {
    configure(consumer: MiddlewareConsumer) {
        // Middleware, not a guard: it verifies the session and sets `req.user`.
        consumer.apply(SessionMiddleware).forRoutes(UsersController);
    }
}
```

Each request resolves `GetUser` from `seam.as(tenantId)`. Note a request-scoped provider
makes its consumers request-scoped too (a per-request instantiation cost).

**Set the identity in middleware, not in a guard.** Nest runs middleware, then creates
request-scoped providers, then runs guards. An identity that only a guard sets (Passport's
`AuthGuard` included) is not there yet when `principal` reads it. Guards can still
_authorize_ what the middleware identified. On the Fastify platform, Nest middleware gets
the raw request, so what it sets is on `req.raw`: read `req.raw.user?.tenantId`.

**Take the id from an authenticated identity:** a verified session or token. A request
header the client can set, such as `x-tenant`, is not one, unless a trusted proxy sets it
and strips the client's copy.

When `principal` returns `undefined`, the request fails with a `500` and the log says why.
To serve requests without a principal, pass `anonymous: true`: they get the **unbound**
base seam (the feature seam, or the root seam when no `seam.config` is given) and share its
state. Don't return a made-up id like `'anonymous'` instead; every such request would share
one principal's session. Leave `anonymous` off when a guard sets your identity, because
every request would then look anonymous.

Outside HTTP (BullMQ, `@Cron`, microservices) there is no `REQUEST`: inject the singleton
seam and bind explicitly — `seam.as(job.data.tenantId)`.

## Bridges

- **`nestLoggerSink(logger?, { lifecycle? })`** — a `TraceSink` that forwards the event
  stream to a Nest `Logger`, by level: `error` → `error`; `drift` → `error`/`warn`/`debug`
  by the finding's level; a `retry`/`circuit` `progress` → `warn`; `start`/`result`/`done`
  → `debug`/`verbose` (the happy path, hidden at Nest's default level — `lifecycle: false`
  drops them). It logs **only metadata** and strips the URL query, so it is safe on a
  secret-bearing seam: a custom sink receives **un-redacted** events, so never log
  `event.input`/headers or a `delta` chunk raw.
- **`fromNestConfig(config)(key)`** — a `ConfigService`-backed secret thunk (core's `env()`
  twin). Synchronous, so it cannot fetch a rotating secret per call — use
  `oauth2`/`cookieSession` for that.
- **`nestBorrowStore(store)`** — wraps an app-owned `StitchStore` so the seam never
  `close()`s it (the app owns disposal). `NestConfigServiceLike` is the structural type
  `fromNestConfig` accepts.

> [!NOTE]
>
> `nestLoggerSink` / `fromNestConfig` / `nestBorrowStore` / `NestConfigServiceLike` are
> the ecosystem-qualified names required by
> [ADR 0012](../../docs/adr/0012-integration-symbol-naming.md) — the former bare names
> were removed at the 1.0 GA cut.

## Errors → HTTP — `StitchExceptionFilter`

A failed stitch throws a `StitchError` (or a subclass such as `RateLimitError`) carrying the
upstream `status`; the filter recognises every subclass through core's `isStitchError`.
Register `StitchExceptionFilter` globally to turn it into an `HttpException` — **`502 Bad
Gateway` by default** (every upstream failure is a gateway error; it never leaks an
upstream's `401`/`404` to your client), so controllers calling stitches need no try/catch:

```ts
// main.ts — needs the HTTP adapter, like any BaseExceptionFilter subclass:
app.useGlobalFilters(new StitchExceptionFilter(app.getHttpAdapter()));
// configure the status (e.g. propagate the upstream status instead of 502):
//   new StitchExceptionFilter(app.getHttpAdapter(), { status: (e) => e.status ?? 502 })
// …or as a provider: { provide: APP_FILTER, useClass: StitchExceptionFilter }
```

The options envelope is `StitchErrorOptions` — the same `{ status?, disclose?, body? }` shape as
`@stitchapi/hono`'s and `@stitchapi/elysia`'s error helpers. `status` takes a fixed number
or a `(err) => number` function. Outside a filter, use `stitchError.map(err, { status })` /
`stitchError.is(err)` directly.

`stitchError` is the same namespace every `@stitchapi` host adapter exports for this one
concept. It has no `.handler` member: Nest registers a filter **instance** through DI, so
the handler stays the `StitchExceptionFilter` class above — the Nest idiom, and what
ADR 0012 rule 1 blesses for a host adapter's primary surface.

The client-facing **body** defaults to
`{ error: { status: 502, message: 'Bad Gateway' } }` — the raw `err.message` is withheld, because it can disclose an
internal hostname (a transport failure reads like
`getaddrinfo ENOTFOUND payments.internal.corp`) or the upstream's status (`HTTP 401`). The
original error is always attached as the exception's `cause` for server-side logging. Shape
your own envelope with `body`: `{ body: (e, status) => ({ error: 'Payment provider unavailable' }) }`,
or opt in to the raw message with `{ body: (e) => ({ error: e.message }) }` when the
upstream messages are known safe.

A rate limit that carries the upstream's wait also sends `Retry-After`. `disclose: true` puts
the raw message in the same body, and `body` replaces the body. The filter sets that header; an exception you throw yourself from
`stitchError.map` cannot carry it.

## Streaming → SSE — `streamStitchSse`

Return a stitch's `stream()` (or any `StitchEventSource`) from a Nest `@Sse()` endpoint:
`delta` chunks become messages, a run that succeeds ends with a
`done` message, an `error` event (or a throw) ends it with a `stitch-error` message, and a client
disconnect aborts the upstream run. The options (`StreamStitchSseOptions`) are the set every host
shares: `delta`, `error`, `done` and `retry`.

```ts
@Sse('chat')
chat(@Query('q') q: string) {
    return streamStitchSse(this.complete.stream({ body: { prompt: q } }), {
        delta: (c: any) => c.text, // map a delta chunk → message data
    });
}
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
payments.internal.corp`) or the upstream's status (`HTTP 401`) to the client. The
observable completes rather than errors, because Nest writes an errored one with the error's
own message. Observe the real failure server-side with `error: { observe }`, and shape the
client frame with `error`: `error: (e) => e.message` opts in to the raw message,
`error: () => 'Stream unavailable'` sets a curated one.

## Testing

Swap the transport globally with the seam's `adapter`, or override a stitch provider:

```ts
StitchModule.forRoot({ adapter: mockAdapter }); // every stitch hits the mock
// or: Test.createTestingModule(...).overrideProvider(GetUser.token).useValue(fakeStitch)
```

## Contributing

Issues and pull requests are welcome — see the [contributing guide](../../CONTRIBUTING.md) for local setup, the verify gate, and how to open a PR against `main`.
