// The shared byte→line plumbing for streaming surfaces (ADR 0005 Decision 5, Q3). Turns a
// `ReadableStream<Uint8Array>` into UTF-8 text lines, correctly carrying state across chunk
// boundaries: a multi-byte character split between two chunks (the streaming `TextDecoder`) and a
// line split between two chunks (the {@link carry}). Lines are split on `\n` only and yielded WITHOUT
// the terminator; a trailing line with no final newline is yielded at end-of-stream.
//
// `stream`'s `'lines'` / `'ndjson'` decoders consume these lines directly; `sse`'s frame parser
// layers the event-stream grammar on top (stripping a trailing `\r`, grouping by blank lines). They
// share this plumbing, not a decoder — `text/event-stream` is a protocol, "lines" is not.
import { carry } from './carry';
import { JSON_STREAM_DEFAULT_MAX_BUFFER_CHARS } from './json-stream';

/**
 * Read UTF-8 lines off `stream`, splitting on `\n` and yielding each line WITHOUT its terminator.
 *
 * `maxBufferChars` caps the length — in characters of the DECODED text, not bytes off the socket —
 * of a single UN-TERMINATED line held as the carry: an upstream that streams bytes with no `\n` would
 * otherwise grow client memory without limit (an OOM DoS), so once the carry exceeds the cap we throw
 * a descriptive Error instead. This mirrors the `'json'` decoder's per-value cap (`json-stream.ts`)
 * — same default (~8M chars), same "the engine turns the throw into an
 * `error` event" contract (`runStreaming`), so an abusive body fails the stream cleanly rather than
 * OOM-ing. Overridable per-stream via `stream.buffer.chars`.
 *
 * Only newly decoded text is searched for `\n`; the carry is appended to and read once, when its line
 * ends. The work is therefore proportional to the bytes received, however small the chunks are.
 *
 * On any completion — normal end OR an early generator `.return()` (a consumer `break`s without
 * aborting a signal) — the `finally` proactively `cancel()`s the underlying stream before releasing
 * the reader lock, so an abandoned SSE/line consumer closes the HTTP connection instead of leaking it
 * until GC. Aborting via the request signal already tears the body down; this covers break-without-abort.
 * `cancel()` on an already-closed stream is a spec no-op, so cancelling unconditionally is safe.
 */
export async function* lineReader(
    stream: ReadableStream<Uint8Array>,
    maxBufferChars: number = JSON_STREAM_DEFAULT_MAX_BUFFER_CHARS,
): AsyncGenerator<string, void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    // The un-terminated line so far. A legitimate long-but-terminated line stream never trips the cap:
    // what counts is the text after the last `\n`.
    const held = carry();
    // Split one piece of decoded text, completing the carried line with its first segment.
    function* split(text: string): Generator<string, void> {
        let from = 0;
        for (
            let nl = text.indexOf('\n');
            nl >= 0;
            nl = text.indexOf('\n', from)
        ) {
            const line = held.take(text.slice(from, nl));
            from = nl + 1;
            yield line;
        }
        if (from < text.length) held.add(text.slice(from));
        if (held.length > maxBufferChars) {
            throw new Error(
                `line reader: un-terminated line exceeded the stream.buffer.chars cap (${String(
                    maxBufferChars,
                )}); a stream with no newline was sent`,
            );
        }
    }
    try {
        for (;;) {
            const r = await reader.read();
            if (r.done) break;
            yield* split(decoder.decode(r.value, { stream: true }));
        }
        // Flush any bytes the streaming decoder held back (a split multi-byte char), then yield the
        // unterminated trailing line, if any.
        yield* split(decoder.decode());
        if (held.length > 0) yield held.take();
    } finally {
        // Cancel the body on any exit path (early `break` / error / normal end) so an abandoned
        // consumer proactively closes the connection; then release the lock. `.catch` swallows a
        // reject from a body already torn down by an abort.
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}
