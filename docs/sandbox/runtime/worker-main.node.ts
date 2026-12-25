/**
 * Node child-process entry — the process body for the SERVER-side sandbox.
 *
 * The Node counterpart of `worker-main.ts` (browser). Same execution core
 * (`runSnippetInWorker`), but it:
 *   - binds the REAL `stitchapi` (Node-native — no B1 shims, except for the trace
 *     sinks, which write no file), and
 *   - routes ALL `fetch` through the sandbox-sim NODE adapter (global override),
 *     so a snippet's `stitch()` calls hit the fake API.
 *
 * Nothing in this file holds a snippet: `Function('return this')()` reaches the
 * real global. What does, and what stays open (the network, for one), is the way
 * `node-runner.ts` starts this process; its header has the list.
 *
 * The process writes `READY_LINE`, reads one `RunMessage` from stdin, whose `js` is
 * the source as submitted, writes one result line to `RESULT_FD`, and ends.
 *
 * Bundled to `dist/node-worker.mjs` by `build-sandbox-mcp.mjs` (esbuild, platform
 * node).
 */
import { createFetchShim } from '../../../packages/sandbox-sim/src/adapters/node';
import { allHandlers } from '../../../packages/sandbox-sim/src/handlers';
import type { SimKnobs } from '../contracts/sim';
import { hardenWorkerGlobal } from './harden-worker-global';
import { READY_LINE, RESULT_FD, encodeResult } from './node-wire';
// The curated importable-module registry (zod, ajv, `@stitchapi/json-schema`, …),
// generated from `playground-packages.mjs` — same set the browser entry exposes,
// so a snippet runs identically on either tier. See gen-sandbox-modules.mjs.
import { sandboxModules } from './sandbox-modules.generated';
import { drainNotices } from './shims/notices';
import * as traceSinks from './shims/trace-sinks';
import { transpile } from './transpile';
import { type WorkerEnv, runSnippetInWorker } from './worker-entry';
import type { ResultMessage, RunMessage } from './worker-protocol';

import { readFileSync, writeSync } from 'node:fs';
import * as stitchBuild from 'stitchapi';
import { apiKey, basic, bearer, oauth2 } from 'stitchapi/auth';
import { otlp } from 'stitchapi/otlp';

// Baseline knobs for the current run, mutated by `env.applyKnobs`; the shim
// reads it on every request. URL-explicit knobs still win (see dispatch).
let currentKnobs: SimKnobs | undefined;

// Take the transports (`WebSocket`, `EventSource`, …) off the real global, so that
// a snippet does not open one by accident. Not a boundary: `node:net` is still
// there for code that goes looking. Runs before the sim-`fetch` install and never
// touches `fetch`.
hardenWorkerGlobal();

// The sandbox-sim dispatch shim — the `fetch` a snippet sees. It opens no real
// socket; an unknown route returns the sandbox-404 (SEC-01..04).
const simFetch = createFetchShim(allHandlers, () => currentKnobs);

// Route the bundled `stitch` core through the sim too (it calls the bare global
// `fetch`), not just snippet-level `fetch(...)`.
(globalThis as { fetch?: unknown }).fetch = simFetch;

// The four credential strategies live in `stitchapi/auth`, not the main barrel
// (ADR 0021 / #545), so the namespace above does not carry them. They are pure
// header/query builders — no ambient authority — and the browser tier exposes
// them by the same names, so merging them here is what makes a snippet run
// identically on either tier (a snippet's `bearer('…')` is the case that broke).
//
// The rest of that entry stays OUT on purpose: `env` reads the host environment
// and `credential.file` reads the host disk, which would defeat the clean `process`
// shadow below. The browser tier only has them because they are shimmed there.
//
// `otlp` is merged the same way: it left the main barrel for `stitchapi/otlp` (#871/#872), and
// the playground still offers it by name on both tiers (PLAYGROUND_SURFACE_NAMES).
const authBuild = { bearer, apiKey, basic, oauth2, otlp };

const env: WorkerEnv = {
    // The whole real `stitchapi` surface, exposed name-by-name into the snippet.
    // The trace sinks replace core's, which append to any path they are given.
    stitchBuild: {
        ...stitchBuild,
        ...authBuild,
        ...traceSinks,
    } as unknown as Record<string, unknown>,
    // Modules a snippet may `import` beyond 'stitchapi' (rebound via __stitchImport).
    modules: sandboxModules,
    fetch: simFetch as unknown as WorkerEnv['fetch'],
    // A clean `process` shadow for the snippet scope (no host env leakage). Core
    // itself still reads the real `process` in its own module scope.
    process: { env: {}, platform: 'node-sandbox', versions: {} },
    crypto: (globalThis as { crypto?: unknown }).crypto,
    // Filled by the trace sinks above.
    drainNotices,
    // Install the run's baseline knobs so `simFetch` applies them to every call.
    applyKnobs: (knobs) => {
        currentKnobs = knobs;
    },
};

/** Transpile and run the submitted source. */
async function runSource(message: RunMessage): Promise<ResultMessage> {
    const transpiled = await transpile(message.js);
    return 'error' in transpiled
        ? {
              type: 'result',
              logs: [],
              notices: [],
              transpileError: transpiled.error,
          }
        : runSnippetInWorker(env, { ...message, js: transpiled.js });
}

// Hold the process open while a snippet awaits something that never comes, so that
// it runs into its time limit, as it does in the browser. That limit is the parent's,
// so end once the parent is gone and another process has taken its place.
const parent = process.ppid;
setInterval(() => {
    if (process.ppid !== parent) process.exit(1);
}, 1_000);

writeSync(RESULT_FD, READY_LINE);
const message = JSON.parse(readFileSync(0, 'utf8')) as RunMessage;
const line = Buffer.from(encodeResult(await runSource(message)));
for (let sent = 0; sent < line.length;) {
    sent += writeSync(RESULT_FD, line, sent);
}
process.exit(0);
