import { version } from './package.json';

import { type Options, defineConfig } from 'tsup';

// Inject the canonical package version as a build-time constant so the shipped
// library never hardcodes it (and never drifts from the published release). Used
// by src/mcp.ts for the version the MCP server reports; declared for `tsc` in
// src/version.d.ts and mirrored in vitest.config.ts so the test run sees it too.
// This stays a literal substitution — package.json is NOT pulled into the bundle.
const define = { __PKG_VERSION__: JSON.stringify(version) };

// Two bundles from one source tree:
//   lib/index.{js,mjs} (+ .d.ts) — the library (function surface), dual-format + types
//   plus serve/mcp/registry/testing/fingerprint/cache as their own subpath entry points (stitchapi/serve, etc.)
//   plus each non-http surface (graphql/sse/stream/download) and the xhr adapter as their own
//   subpath entries (ADR 0005 Decision 10) — `import { stitch }` bundles `http` only; every other
//   surface is reached through its subpath, exactly like the cache engine.
//   lib/cli.js                   — the `stitch` bin (run/trace/serve/mcp), CJS, no types
// `cache` is its own entry so `import { stitch }` never pulls the cache engine (ADR 0003 §11):
// the engine reaches it via a lazy `import('./cache')`, which esm splitting keeps in its chunk.
// `auth` is its own entry for the same reason (ADR 0021): nothing on the core path imports it, so
// off the root barrel the factories are unreachable from `import { stitch }` by construction.
// `otlp` is its own entry for the same reason (the #871/#872 span-tree rewrite put it over budget):
// the root barrel no longer exports it, and the only edge from the core path is the lazy
// `import('./otlp')` behind `STITCH_EXPORT=otlp`, which esm splitting keeps in its own chunk.
//
// The CJS build is code-split too (#896): see `splitting` below.

// A split CJS chunk would reach a lazy entry (`cache`, `otlp`) through a native `import()`, which
// rollup keeps as is in CJS output. A CommonJS consumer's test runner can refuse that (Jest's
// default runtime throws on a dynamic `import()` without --experimental-vm-modules), and the unsplit
// CJS build never emitted one. So in the cjs format, a lazy import of one of our own chunks becomes
// a lazy `require`: still loaded on first use, from the same module cache as `require('stitchapi/cache')`.
// Every consumer of these imports reads named exports off the module, which a `require` returns too.
const lazyRequireInCjs: NonNullable<Options['plugins']>[number] = {
    name: 'lazy-require-in-cjs',
    renderChunk(code) {
        if (this.format !== 'cjs') return;
        return {
            code: code.replace(
                /\bimport\((["'])(\.\/[\w.-]+\.js)\1\)/g,
                'Promise.resolve().then(()=>require($1$2$1))',
            ),
        };
    },
};

export default defineConfig([
    {
        entry: [
            'src/index.ts',
            'src/serve.ts',
            'src/mcp.ts',
            'src/registry.ts',
            'src/testing.ts',
            'src/fingerprint.ts',
            'src/cache.ts',
            'src/auth.ts',
            // the OTLP trace pipeline → stitchapi/otlp; stitch.ts reaches it for STITCH_EXPORT=otlp
            // through a lazy import('./otlp'), like cache, so the root barrel does not export it
            'src/otlp.ts',
            // surfaces (ADR 0005 Decision 10) — subpath-only; the root entry bundles http alone
            'src/graphql.ts',
            'src/sse.ts',
            // the reply an HTTP server answers a failed stitch with → stitchapi/http-error
            'src/http-error.ts',
            // server-side SSE emission kit shared by the HTTP adapters → stitchapi/sse-emit
            'src/sse-emit.ts',
            // metadata-only event view + redactors for custom sinks → stitchapi/trace; root never imports it
            'src/trace-view.ts',
            'src/stream.ts',
            'src/download.ts',
            // the postMessage surface (ADR 0009) → stitchapi/postmessage
            'src/postmessage.ts',
            // non-HTTP surfaces + composition (ADR 0008) → stitchapi/llm, stitchapi/pipe
            'src/llm.ts',
            'src/pipe.ts',
            // the browser-only xhr adapter (upload progress) → stitchapi/xhr
            'src/xhr-adapter.ts',
        ],
        format: ['cjs', 'esm'],
        // Code-split BOTH formats (tsup splits esm by default, cjs only on request). Unsplit, every
        // CJS entry bundled its own copy of each module it reached, so under `require` the subpaths
        // each carried their own StitchError/RateLimitError class (#896: `instanceof` failed across
        // `stitchapi/*`) and their own module-level registries (#898). Split, the CJS entries share
        // chunks exactly as the esm ones do: one class, one registry, per process.
        splitting: true,
        // Load-bearing for the CJS split, not an optimisation: with `treeshake` tsup turns each
        // split chunk into CJS with rollup. Without it tsup uses sucrase, which rewrites `??`/`?.`
        // into helpers and emits a syntax error for a minified class-field initialiser. The esm
        // chunks pass through rollup too; their tree-shaken gzip size is unchanged (check:size).
        treeshake: true,
        plugins: [lazyRequireInCjs],
        minify: true,
        dts: true,
        outDir: 'lib',
        clean: true,
        define,
    },
    {
        // The CLI bundle pulls in src/mcp.ts (via serveStdio), so it needs the
        // same version define.
        entry: ['src/cli.ts'],
        format: ['cjs'],
        minify: true,
        dts: false,
        outDir: 'lib',
        clean: false,
        define,
    },
]);
