/**
 * The trace sinks a snippet gets on both tiers: core's own, with the console and
 * the file path forced off.
 *
 *   - `file`: `fileSink(path)` and `createTrace({ file })` create and append to the
 *     path they are given. A snippet has no files, so nothing is written, and a
 *     notice says so. Silence would make a snippet from the trace guide look like
 *     it worked.
 *   - `console`: core defaults it to TRUE and writes to `process.stderr`, or to
 *     `console.error` without one. Trace reaches the run panel as StitchTraceEntry
 *     (SANDBOX §5.7), so it stays out of the captured `console.*` stream.
 */
import { emitShimNotice } from './notices';

import { createTrace as coreCreateTrace } from 'stitchapi';
import type { TraceSink } from 'stitchapi';

type TraceOptions = NonNullable<Parameters<typeof coreCreateTrace>[0]>;

/** `createTrace` with both destinations off. */
export function createTrace(opts?: TraceOptions): TraceSink {
    if (opts?.file) {
        emitShimNotice(
            'createTrace',
            'JSONL trace files are a no-op in the sandbox: nothing is written ' +
                'to disk (SANDBOX §5.7).',
        );
    }
    return coreCreateTrace({ ...opts, console: false, file: false });
}

/** Core's console-only sink; the console is off here, so it writes nothing. */
export function consoleSink(): TraceSink {
    emitShimNotice(
        'consoleSink',
        'Console trace is disabled in the sandbox: trace events do not reach ' +
            'the captured console stream (SANDBOX §5.7).',
    );
    return createTrace();
}

/** Core's file-only sink; no file is created or written here. */
export function fileSink(
    path?: string,
    opts?: Omit<TraceOptions, 'console' | 'file'>,
): TraceSink {
    emitShimNotice(
        'fileSink',
        `JSONL trace files are a no-op in the sandbox${
            path ? ` (${path} is not written)` : ''
        }: nothing is written to disk (SANDBOX §5.7).`,
    );
    return createTrace(opts);
}
