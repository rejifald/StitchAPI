# StitchAPI glossary

The words the runtime's design uses for its own concepts. Definitions only; how they are built lives
in the ADRs and the code.

## A call, from outside in

**Run**:
One logical call of a stitch, from its `start` event to its `done` event. It may take several
physical requests.
_Avoid_: call (when the events or the identity matter), execution

**Attempt**:
One counted try within a run. Resending after an auth refresh stays in the same attempt.
_Avoid_: retry (the first try is an attempt too)

**Physical request**:
One request handed to the transport, up to its open. A retry, an auth-refresh resend, a page and a
reconnect are each a new physical request.
_Avoid_: attempt, HTTP call

**Open**:
The moment a physical request has a response the runtime can rule on. For a streaming surface that is
when the response headers arrive, before any of the body; what follows belongs to the run.
_Avoid_: connect, start

**Retry**:
A further attempt at a physical request that has not opened successfully yet.
_Avoid_: reconnect, resend

**Reconnect**:
Opening a stream again after its connection failed: a drop, resumed from the last event, or a first
open whose retries ran out. Never a retry: the two are configured and counted separately.
_Avoid_: retry, resubscribe
