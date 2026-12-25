// Vendors EMBED_MODEL's files into MODEL_DIR (see lib/search-index/config.ts)
// so the deployed /api/search-docs and /api/mcp functions never fetch them from
// the HuggingFace CDN at request time — the P3 cold-start fix (see
// lib/search-index/embed.ts for the localModelPath / allowRemoteModels=false
// runtime side, and next.config.mjs's outputFileTracingIncludes for how this
// directory reaches the deployed function).
//
// Downloads the files that EMBED_FILES names, from the pinned commit, and checks
// each one against its digest BEFORE anything parses it: the weights go into a
// native ONNX parser, and the vectors into packages we publish. The layout
// (`<repo>/<file>`) is the one transformers.js looks up under localModelPath. The
// inference at the end runs with remote models off, so a file missing from the
// list fails here rather than at request time.
//
// Idempotent: a file already present with the right digest is kept, and one with
// another digest is fetched again, so a restored CI cache is checked too.
//
// Two callers run this:
//   1. The `next build` prebuild step (prebuild-search-index.mjs), gated to
//      Vercel/deploy so a plain `verify` docs build stays network-free.
//   2. The `search-relevance` job in .github/workflows/verify.yml, directly and
//      up front — behind an actions/cache of MODEL_DIR, so the normal case is a
//      restored copy and this is a no-op. That job then runs the index build and
//      the eval with VENDORED_EMBED_MODEL set, which locks embed.ts onto this
//      directory with allowRemoteModels=false. Net effect: the only step in that
//      job that may touch the network is this one, it is cached, and it retries
//      — the eval itself can no longer reach the CDN at all, so it cannot flake
//      on one (PR #758 died exactly that way; see withRetry below).
// Locally, populate the same directory by hand to test the route with
// allowRemoteModels=false:
//   pnpm --filter @stitchapi/docs fetch:embed-model
import {
    EMBED_DTYPE,
    EMBED_FILES,
    EMBED_MODEL,
    EMBED_REVISION,
    MODEL_DIR,
} from '../lib/search-index/config';
import { matchesDigest } from '../lib/search-index/file-digest';

import { env, pipeline } from '@huggingface/transformers';
import {
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const modelDir = resolve(appRoot, MODEL_DIR);
const repoDir = resolve(modelDir, EMBED_MODEL);

// A cold vendor pulls ~83 MB from the HuggingFace CDN, which rate-limits (429)
// when several runners ask at once — four dependabot runs starting inside 40
// seconds is enough, and that is precisely how PR #758's `search-relevance` job
// died (run 33160105565: `Error (429) ... resolve/main/onnx/model.onnx`, after
// the index had already chunked 140 pages). A 429 is transient and this download
// is idempotent — it goes file by file, so a retry asks only for the one that failed. Retry with
// backoff rather than failing a required check on someone else's traffic burst.
const ATTEMPTS = 4;
const BACKOFF_MS = [2_000, 8_000, 20_000];

async function withRetry<T>(label: string, run: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        try {
            return await run();
        } catch (error) {
            if (attempt >= ATTEMPTS) throw error;
            const waitMs = BACKOFF_MS[attempt - 1] ?? 20_000;
            const why = error instanceof Error ? error.message : String(error);
            console.warn(
                `[fetch-embed-model] ${label} failed ` +
                    `(attempt ${attempt}/${ATTEMPTS}): ${why}`,
            );
            console.warn(`[fetch-embed-model] retrying in ${waitMs / 1000}s…`);
            await new Promise((r) => setTimeout(r, waitMs));
        }
    }
}

/** Recursively sum file sizes under `dir` (small tree — a handful of model
 * files: config, tokenizer, ONNX weights). */
function dirSize(dir: string): number {
    let total = 0;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, entry.name);
        total += entry.isDirectory() ? dirSize(full) : statSync(full).size;
    }
    return total;
}

async function fetchFile(file: string, digest: string): Promise<void> {
    const target = resolve(repoDir, file);
    if (existsSync(target) && matchesDigest(readFileSync(target), digest))
        return;
    const url = `https://huggingface.co/${EMBED_MODEL}/resolve/${EMBED_REVISION}/${file}`;
    const bytes = await withRetry(file, async () => {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`(${response.status}) ${url}`);
        const body = Buffer.from(await response.arrayBuffer());
        if (!matchesDigest(body, digest))
            throw new Error(`${file} does not match its digest in EMBED_FILES`);
        return body;
    });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
}

async function main(): Promise<void> {
    console.log(
        `[fetch-embed-model] ${EMBED_MODEL}@${EMBED_REVISION.slice(0, 12)} (${EMBED_DTYPE}) → ${MODEL_DIR}`,
    );
    for (const [file, digest] of Object.entries(EMBED_FILES))
        await fetchFile(file, digest);

    // One real inference, from disk only: it touches every file a real embed call
    // touches, so an incomplete EMBED_FILES fails the build.
    env.localModelPath = modelDir;
    env.allowRemoteModels = false;
    const extractor = await pipeline('feature-extraction', EMBED_MODEL, {
        dtype: EMBED_DTYPE,
    });
    await extractor('warm the vendored cache', {
        pooling: 'mean',
        normalize: true,
    });

    const bytes = dirSize(repoDir);
    console.log(
        `[fetch-embed-model] vendored ${(bytes / (1024 * 1024)).toFixed(1)} MB at ${repoDir}`,
    );
}

await main();
