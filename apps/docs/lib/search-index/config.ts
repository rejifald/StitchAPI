// Shared configuration for the build-time semantic docs index (P1) and the
// retrieval route that will consume it (P2). Kept in one place so the build
// pipeline and the serving path can never disagree on the model, the vector
// dimension, or the Orama schema.
//
// See docs/proposals/search-docs.md.

// Local-open embedding model (transformers.js). Self-contained: no API key, no
// third-party service in the build. all-MiniLM-L6-v2 is 384-dim and is what the
// proposal's §6 spike measured.
export const EMBED_MODEL = 'Xenova/all-MiniLM-L6-v2';

// The commit of the model repository to use, and the digest of each file that embedding reads
// from it: `sha256` for the weights, the git blob id for the small files, as the Hub lists them at
// https://huggingface.co/api/models/<EMBED_MODEL>/tree/<EMBED_REVISION>?recursive=true
// To move to another revision or dtype, change all of it together, and EMBED_REVISION in
// packages/docs-mcp/src/config.ts too.
export const EMBED_REVISION = '751bff37182d3f1213fa05d7196b954e230abad9';
export const EMBED_FILES = {
    'config.json': 'blob:72147e4ff4426ebedbfa2146c4a0999def51a313',
    'tokenizer.json': 'blob:c17ed520ed8438736732a54957a69306b8822215',
    'tokenizer_config.json': 'blob:37fca74771bc76a8e01178ce3a6055a0995f8093',
    'onnx/model.onnx':
        'sha256:759c3cd2b7fe7e93933ad23c4c9181b7396442a2ed746ec7c1d46192c469c46e',
} as const;

// fp32 (not a quantized variant) so the same text embeds to the same vector
// build-to-build — the determinism the index build asserts. Quantization is a
// P3 cold-start lever, not a P1 default.
export const EMBED_DTYPE = 'fp32' as const;

// all-MiniLM-L6-v2 emits 384-dim sentence embeddings.
export const EMBED_DIM = 384;

// The Orama field that holds each chunk's embedding. Hybrid search (P2) reads
// BM25 over the text fields and ANN over this one.
export const VECTOR_FIELD = 'embedding';

// Orama collection schema. The text fields back BM25; `embedding` backs vector
// search. `as const` keeps `vector[384]` a literal so it satisfies Orama's
// `vector[${number}]` field type. Reused verbatim by the P2 route when it
// restores the persisted index.
export const ORAMA_SCHEMA = {
    pageUrl: 'string',
    pageTitle: 'string',
    heading: 'string',
    anchor: 'string',
    text: 'string',
    embedding: 'vector[384]',
} as const;

// Upper bound on a search query's length. The public retrieval surfaces (the
// /api/search-docs route and the hosted MCP `search_docs` tool) feed untrusted
// input straight into the embedder, which tokenizes the whole raw string with
// no cap. Without a bound a multi-MB query pins CPU/memory and blows the
// serverless maxDuration, denying search to everyone. 512 chars is generous for
// a semantic query. Enforced at the shared seam (searchDocs) so every caller is
// bounded, and mirrored as a schema `.max()` on the callers for early rejection.
export const MAX_QUERY_LEN = 512;

// Build artifact location, relative to apps/docs. Regenerated every deploy from
// the MDX (same source as llms.txt) and never committed — see .gitignore.
export const INDEX_DIR = '.search-index';
export const INDEX_FILE = 'docs-index.json';
export const MANIFEST_FILE = 'manifest.json';
// Every page's full Markdown, for get_doc (scripts/build-docs-pages.ts).
export const PAGES_FILE = 'docs-pages.json';

// Vendored copy of EMBED_MODEL's files, relative to apps/docs. scripts/
// fetch-embed-model.mts populates it as a deploy build step; embed.ts's
// Vercel-only env.localModelPath reads from it at runtime (no HuggingFace CDN
// fetch, no cold-start-vs-maxDuration race); next.config.mjs's
// outputFileTracingIncludes ships it into the serverless functions. Same
// "regenerated every deploy, never committed" treatment as INDEX_DIR above —
// see .gitignore. Kept here, next to EMBED_MODEL/EMBED_DTYPE, so the fetch
// script, the runtime, and the bundler config can't drift apart on where the
// model lives.
export const MODEL_DIR = '.model-cache';
