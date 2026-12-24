# ADR 0026 — One physical request, on every surface: a stream ends it at the open

- **Status:** Accepted and implemented (2026-12-24). Closes the question [ADR 0005](./0005-surfaces-and-the-authoring-model.md) Decision 12 left out of scope ("Retry/timeout semantics for a broken stream"). Decision 12 itself stands.
- **Date:** 2026-12-24
- **Tags:** resilience, streaming, engine, behaviour-change

> [!NOTE]
>
> Terms are defined in [GLOSSARY.md](../../GLOSSARY.md): a **physical request** is one request
> handed to the transport, up to its **open**; a **retry** is a further attempt at a request that
> has not opened yet; a **reconnect** opens a stream again after its connection failed.

## Context

The engine had two copies of "send one request". Buffered, paginated and login runs went through
`attemptLoop`; `sse` and `stream` had their own copy inside `runStreaming`. The copies had drifted,
always in the same direction: a rule was added to the first and not to the second. Measured on
`main` before this change:

| Rule                             | Buffered                | `sse` / `stream`                       |
| -------------------------------- | ----------------------- | -------------------------------------- |
| `401` with a refreshable token   | refreshed, resent       | failed with the 401                    |
| `timeout` while waiting to open  | aborted                 | ignored                                |
| `retry`                          | applied                 | ignored                                |
| `circuit`                        | applied                 | ignored: 3 failing calls sent 3        |
| `throttle.delegate` with a rate  | internal throttle inert | still paced: the second call waited    |
| auth `info` events, login parent | present                 | missing: the login was an orphan trace |
| abort during a wait              | `error` + `done`        | thrown past the event stream           |

None of these was a decision, and none was reported: the options typecheck on a streaming stitch and
did nothing. Fixing them one at a time would leave the second copy in place to drift again.

## Decision

**One module sends every physical request.** It takes a request from "may I send?" to its open and
returns a response or throws a failure. `runStreaming` keeps only what is about the body: decoding,
deltas, resume tokens, and when to reconnect.

1.  **A streaming request ends at its open**, when the response headers arrive. `timeout.each` and
    `timeout.total` bound getting there. The live body is bounded only by the caller's abort, which
    stays linked to the transport after the open.
2.  **`retry` covers a stream's first open** exactly as it covers a buffered call. No byte has been
    delivered, so a replay duplicates nothing. A reopen is never retried: `sse.reconnect` owns
    trying again from there.
3.  **Each reopen gets a fresh `timeout.total`**, counting the wait before it. A stream that lived
    for an hour would otherwise always reopen with its budget spent.
4.  **`circuit` counts opens.** A failed open is a failure, a successful one a success, and an open
    breaker blocks new streams and reopens alike. A drop in mid-body is not counted: the host
    accepted the request.
5.  **`sse.reconnect` still rescues a first connection that failed, after `retry` gives up.** The two
    limits add; they do not multiply. A refused HTTP status stays final once `retry` is used up, and
    so does an open breaker.

Three rules differ for a live response, each because its body has not been read:

- It takes no `concurrency` slot (ADR 0005 Decision 12).
- Its verdict is the status alone; `interpret` and `verdict.flag` do not run
  ([ADR 0022](./0022-response-classification-merges-at-interpret.md)).
- A refused response's body is read before anything rules on it, inside the timeout, so
  `refresh.when`, `hooks.onResponse` and `StitchError.body` see the parsed payload a buffered call
  would give them. A live body that a refresh or a retry replaces is cancelled.

Attempts number continuously across retries and reconnects, so `attempts` on `error` and `done` is
the number of counted tries in the run. `reconnect.attempts` limits reconnects only.

## Consequences

- **Breaking, before 1.0.** A streaming stitch that declared `retry`, `timeout` or `circuit` now gets
  them. The one to check is `timeout.total` set to a stream's expected length: it no longer relates
  to the length at all, only to the open.
- A streaming `POST` with `retry` is resent on a transient status, with the same caveat as a buffered
  one: pair it with `idempotency` when it has side effects.
- `hooks.onError` on a stream fires for a transport failure, as on a buffered call, and no longer for
  an auth strategy or a hook that threw.
- A login refused with an HTTP status during an open ends the stream too. Reconnecting would only send
  the same credentials again.
- The rules are pinned by one table run over all three surfaces
  (`packages/core/test/physical-request-surfaces.spec.ts`). A rule added to the loop is added there
  once.
- A caller's abort still counts as a circuit failure on every surface
  ([#705](https://github.com/rejifald/StitchAPI/issues/705)); it now has one place to be fixed.
- Nothing bounds an idle or endless body
  ([#686](https://github.com/rejifald/StitchAPI/issues/686)). That is a separate limit with its own
  name, not a second meaning for `timeout`.

## Rejected

- **`timeout` over the whole stream.** It would end every healthy long-lived feed, and `total` would
  mean "how long may this take to answer" on one surface and "how long may this live" on another.
- **Retrying a reopen.** `retry.attempts` × `reconnect.attempts` requests against a host that is
  already failing, from two options that each look small.
- **Counting a mid-body drop as a circuit failure.** Long-lived connections drop for reasons that say
  nothing about the host (a proxy's idle limit, a deploy), and one feed would block every other call
  that shares its breaker.
- **Keeping two copies and testing them against each other.** The table would catch drift only in the
  rules someone thought to add to it.
