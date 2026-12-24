// Cancelling a run from the outside. Two parts: a controller linked to a caller's signal (the
// parallel combinators, stitchapi/pipe), and `openStream`, which reads an event stream that can be
// stopped at any moment (the SSE hosts, stitchapi/sse-emit and `stitch serve`).

/**
 * A controller LINKED to the caller's signal: an outer abort aborts it too, with the same reason.
 * Aborting it also drops the listener, so a long-lived outer signal does not collect one per use.
 */
export function linkedController(parent?: AbortSignal): AbortController {
    const ctrl = new AbortController();
    if (parent) {
        if (parent.aborted) ctrl.abort(parent.reason);
        else
            parent.addEventListener(
                'abort',
                () => {
                    ctrl.abort(parent.reason);
                },
                { once: true, signal: ctrl.signal },
            );
    }
    return ctrl;
}

/**
 * Where a stitch's `.stream()` generator carries the input of the run it will make. An async
 * generator queues `return()` behind a pending `next()`, so only the run's own signal can stop one
 * that is waiting on its upstream. A run reads its input at the first `next()`, so whoever drives
 * the generator can still give it a signal until then.
 *
 * `Symbol.for`, because the reader is another entry point (and may be another copy of the package).
 * Non-enumerable on the generator, so logging one never prints the call's input.
 */
export const RUN_INPUT = Symbol.for('stitchapi.runInput');

/** An event stream a driver can stop while the next event is still on its way. */
export interface OpenStream<E> {
    /** The next event, or `undefined` once the source has ended or the stream was released. */
    next(): Promise<E | undefined>;
    /**
     * Stop the source. A stitch's run is aborted and read to its end, so its trace still gets the
     * closing events; any other source is ended where it stands. A pending {@link next} resolves at
     * once. Resolves when the source has cleaned up, never rejects; safe to repeat.
     */
    release(): Promise<void>;
}

/** Open `source` for reading. Nothing runs until the first `next()`. */
export function openStream<E>(source: AsyncIterable<E>): OpenStream<E> {
    const iterator = source[Symbol.asyncIterator]();
    const input = (
        source as { [RUN_INPUT]?: { signal?: AbortSignal | undefined } }
    )[RUN_INPUT];
    const ctrl = linkedController(input?.signal);
    if (input) input.signal = ctrl.signal;
    let wake: (() => void) | undefined;
    let released: Promise<void> | undefined;
    let last: Promise<IteratorResult<E>> | undefined;
    // An aborted run ends itself, with one `done`. A trace sink sees an event only when it is read,
    // and OTLP exports on `done`, so read on. A run nobody has read is left unstarted.
    const finish = async (): Promise<void> => {
        let step = await last;
        while (step && !step.done) {
            step = await iterator.next();
            // Still sending: the abort was ignored. (The read above may hold an older delta.)
            if ((step.value as { type?: string } | undefined)?.type === 'delta')
                return;
        }
    };
    return {
        next: () =>
            released
                ? Promise.resolve(undefined)
                : new Promise<E | undefined>((resolve, reject) => {
                      wake = () => {
                          resolve(undefined);
                      };
                      last = iterator.next();
                      last.then((r) => {
                          resolve(r.done ? undefined : r.value);
                      }, reject);
                  }),
        release: () =>
            (released ??= (async () => {
                ctrl.abort();
                wake?.();
                try {
                    if (input) await finish();
                    await iterator.return?.();
                } catch {
                    // The reader has gone: nobody is left to tell that the cleanup failed.
                }
            })()),
    };
}
