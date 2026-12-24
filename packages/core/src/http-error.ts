// The `stitchapi/http-error` subpath: what an HTTP server answers when a stitch it called fails.
// The `@stitchapi/*` hosts write this reply as it is; use it directly in a server they do not cover.
// Reached only through the subpath, so `import { stitch }` pulls in none of it.
export { failureReply, genericReply, isStitchFailure } from './failure';
export type {
    FailureReply,
    StitchErrorLike,
    StitchErrorOptions,
} from './failure';
