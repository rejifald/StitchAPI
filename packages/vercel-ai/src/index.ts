// @stitchapi/vercel-ai — expose a stitch as a Vercel AI SDK tool.
//
// StitchAPI is agent-native through the MCP surface (`stitchapi/mcp`), the canonical
// way to hand a stitch to any agent. This is the framework-specific convenience for
// apps already on the [Vercel AI SDK](https://sdk.vercel.ai): wrap a stitch as a
// `tool()` the model can call inside `generateText` / `streamText`. The stitch runs
// as the tool's `execute`, so the model gets **typed, validated** data back — and
// the credential stays behind the boundary (capability, not credential).
//
// Structural, version-bridged: it imports nothing from `ai`, and the returned tool
// carries BOTH `parameters` (AI SDK v4) and `inputSchema` (v5) pointing at one
// schema, so it drops into either. `ai` is an OPTIONAL peer.
import { size } from 'stitchapi';
import type { AtLeastOne, Stitch } from 'stitchapi';

// ---------------------------------------------------------------------------
// The structural call contract
// ---------------------------------------------------------------------------

/**
 * A callable returning an awaitable validated output. The real `Stitch` satisfies
 * it; so does a plain fake in a test.
 *
 * @experimental
 */
// The MINIMAL await-only stitch duck-type (CONTRACT.md P9): this adapter never calls `.stream()`,
// so it accepts any `(input?) => PromiseLike<T>`. The RICH canonical `StitchLike` (awaitable +
// streamable) lives in `@stitchapi/query-core`; a real stitch satisfies both.
export type StitchLike<T, Input = unknown> = (input?: Input) => PromiseLike<T>;

/**
 * The validated output type of a stitch (or `StitchLike`).
 *
 * @experimental
 */
export type QueryOutput<S> =
    S extends Stitch<infer O, infer _I>
        ? O
        : S extends StitchLike<infer O2, infer _I2>
          ? O2
          : unknown;

/**
 * The input type of a stitch (or `StitchLike`).
 *
 * @experimental
 */
export type QueryInput<S> =
    S extends Stitch<infer _O, infer I>
        ? I
        : S extends StitchLike<infer _O2, infer I2>
          ? I2
          : unknown;

// ---------------------------------------------------------------------------
// stitchExecute — the tool `execute`
// ---------------------------------------------------------------------------

/**
 * The AI SDK tool-execution options (the subset this adapter reads).
 *
 * @experimental
 */
export interface ToolExecuteOptions {
    toolCallId?: string;
    /** Aborted when the run is. It becomes the stitch input's `signal`, so the request, its
     *  retries and its waits stop too. */
    abortSignal?: AbortSignal;
}

/**
 * An AI SDK tool `execute` function: `(args, options) => Promise<result>`.
 *
 * @experimental
 */
export type ToolExecute<Args, Output> = (
    args: Args,
    options?: ToolExecuteOptions,
) => Promise<Output>;

// The part of a stitch input this adapter handles itself.
interface HandledInput {
    headers?: unknown;
    signal?: AbortSignal;
    onProgress?: unknown;
}

const isObject = (value: unknown): value is object =>
    typeof value === 'object' && value !== null;

// Args that ARE the input come from the model, which may set `headers` only on a stitch that
// declares an `input.headers` schema to validate them. The MCP server has the same rule.
// `signal` and `onProgress` are live objects, which JSON args can't hold.
function modelInput(stitch: unknown, args: unknown): unknown {
    const { __config } = stitch as Partial<Pick<Stitch, '__config'>>;
    if (!isObject(args)) return args;
    const input: HandledInput = { ...args };
    if (__config?.input?.headers === undefined) delete input.headers;
    if (!(input.signal instanceof AbortSignal)) delete input.signal;
    if (typeof input.onProgress !== 'function') delete input.onProgress;
    return input;
}

// Run the stitch under the run's abort signal, beside one that `toInput` set.
async function runLinked<T>(
    stitch: StitchLike<T>,
    input: unknown,
    abortSignal: AbortSignal | undefined,
): Promise<T> {
    // An input that isn't an object has no slot for a signal.
    if (!abortSignal || (input !== undefined && !isObject(input)))
        return stitch(input);
    const own = (input as HandledInput | undefined)?.signal;
    if (!own) return stitch({ ...input, signal: abortSignal });

    const both = new AbortController();
    const signals = [own, abortSignal];
    const relay = (): void => {
        both.abort(signals.find((signal) => signal.aborted)?.reason);
    };
    if (signals.some((signal) => signal.aborted)) relay();
    for (const signal of signals) signal.addEventListener('abort', relay);
    try {
        return await stitch({ ...input, signal: both.signal });
    } finally {
        for (const signal of signals)
            signal.removeEventListener('abort', relay);
    }
}

/**
 * Build a tool `execute` that runs a stitch. By default the model's `args` ARE the
 * stitch input, except `headers`: those are dropped unless the stitch declares an
 * `input.headers` schema. Pass `toInput` to map a flatter, model-friendly shape onto the
 * stitch's `{ params, query, body }`; what it returns is used as it is, so pick the fields
 * you want instead of spreading `args`:
 *
 * ```ts
 * const execute = stitchExecute(getUser, (args: { id: string }) => ({
 *     params: { id: args.id },
 * }));
 * ```
 *
 * The resolved value is the stitch's validated output — exactly what the model
 * should see. A failure rejects, so the AI SDK's tool-error handling reports it.
 * When the AI SDK aborts the run, the stitch call is aborted with it.
 *
 * @experimental
 */
export function stitchExecute<
    S extends StitchLike<unknown, never>,
    Args = QueryInput<S>,
>(
    stitch: S,
    toInput?: (args: Args) => QueryInput<S>,
): ToolExecute<Args, QueryOutput<S>>;
/**
 * The explicit-types form of {@link stitchExecute}: `stitch` is any `StitchLike<T, Input>`, and the
 * output, input and tool-argument types are named as type arguments instead of read off `stitch`.
 *
 * @experimental
 */
export function stitchExecute<T, Input = unknown, Args = Input>(
    stitch: StitchLike<T, Input>,
    toInput?: (args: Args) => Input,
): ToolExecute<Args, T>;
export function stitchExecute<T>(
    stitch: StitchLike<T>,
    toInput?: (args: unknown) => unknown,
): ToolExecute<unknown, T> {
    return async (args: unknown, options?: ToolExecuteOptions): Promise<T> =>
        runLinked(
            stitch,
            toInput ? toInput(args) : modelInput(stitch, args),
            options?.abortSignal,
        );
}

// ---------------------------------------------------------------------------
// The result size guard
// ---------------------------------------------------------------------------

/**
 * How large a stitch's result may be when it goes to the model.
 *
 * @experimental
 */
export interface StitchToolResultOptions {
    /**
     * Ceiling on the result, in UTF-8 bytes of the text the model would receive (a string raw,
     * anything else as JSON). A raw byte count or a size token — `65536` or `'64kb'` (powers of
     * 1024), parsed by core's `size.parse`. Over it, `execute` rejects and none of the result is
     * delivered. An unparseable token throws from `stitchTool`. Default: no limit.
     */
    max?: number | string;
}

/** Wrap `execute` in the size guard; with no limit set it is returned untouched. */
function boundExecute<Args, Output>(
    execute: ToolExecute<Args, Output>,
    result: StitchToolOptions<Args, unknown>['result'],
): ToolExecute<Args, Output> {
    const max = typeof result === 'object' ? result.max : result;
    if (max === undefined) return execute;
    const limit = size.parse(max);
    // There is no default cap to fall back to, so a typo must not mean "unbounded" (P25).
    if (limit === undefined || Number.isNaN(limit))
        throw new TypeError(
            `bad result.max: ${String(max)} is not a size ('64kb', '1mb' or a byte count)`,
        );
    return async (args, options) => {
        const value = await execute(args, options);
        // `JSON.stringify` returns `undefined` for a void result (typed `string`).
        const text: unknown =
            typeof value === 'string'
                ? value
                : JSON.stringify(value, (_key, v: unknown) =>
                      typeof v === 'bigint' ? String(v) : v,
                  );
        if (typeof text !== 'string') return value;
        const bytes = new TextEncoder().encode(text).byteLength;
        if (bytes <= limit) return value;
        // The same message the MCP server sends.
        throw new Error(
            `The call ran, but its result is ${bytes} bytes, over the ${limit}-byte limit, ` +
                'so none of it is returned: narrow the input (a filter, a page size, an id).',
        );
    };
}

// ---------------------------------------------------------------------------
// stitchTool — the full tool object
// ---------------------------------------------------------------------------

/**
 * A tool object compatible with the Vercel AI SDK's `tools` map, carrying both the
 * v4 (`parameters`) and v5 (`inputSchema`) schema keys.
 *
 * @experimental
 */
export interface StitchTool<Args, Output> {
    description?: string;
    /** AI SDK v4 schema key. */
    parameters: unknown;
    /** AI SDK v5 schema key (same schema). */
    inputSchema: unknown;
    execute: ToolExecute<Args, Output>;
}

/**
 * The envelope form of the second argument to {@link stitchTool}: the schema the model fills, an
 * optional description, and an optional mapping onto the stitch input.
 *
 * @experimental
 */
export interface StitchToolOptions<Args, Input> {
    /** The tool description the model reads to decide when to call it. */
    description?: string;
    /** The schema the model fills — a Zod schema, or any AI SDK `Schema`. */
    inputSchema: unknown;
    /** Map the model's args onto the stitch input. Default: the args ARE the input, without
     *  `headers` unless the stitch declares an `input.headers` schema. */
    toInput?: (args: Args) => Input;
    /**
     * Opt-in size guard for the result — {@link StitchToolResultOptions}, or its one field's
     * scalar (CONTRACT.md P12): `result: '64kb'` ≡ `result: { max: '64kb' }`.
     */
    result?: number | string | AtLeastOne<StitchToolResultOptions>;
}

/**
 * A schema value accepted positionally by {@link stitchTool} — any object (a Zod
 * schema, an AI SDK `Schema`, …) that does NOT carry an `inputSchema` key. An object
 * that DOES carry one is read as the {@link StitchToolOptions} envelope instead;
 * that key is what tells the two apart.
 *
 * @experimental
 */
export type StitchToolSchema = object & { inputSchema?: never };

/** The envelope form is the one whose second argument carries an `inputSchema` key —
 * a schema itself never does. */
function isToolOptions(
    value: StitchToolOptions<unknown, unknown> | StitchToolSchema,
): value is StitchToolOptions<unknown, unknown> {
    return (
        typeof value === 'object' && value !== null && 'inputSchema' in value
    );
}

/**
 * Wrap a stitch as a Vercel AI SDK tool. Drop it into a `tools` map:
 *
 * ```ts
 * import { generateText } from 'ai';
 * import { z } from 'zod';
 * import { stitchTool } from '@stitchapi/vercel-ai';
 *
 * const { text } = await generateText({
 *     model,
 *     prompt: 'Who is user 7?',
 *     tools: {
 *         getUser: stitchTool(getUser, {
 *             description: 'Fetch a user by id',
 *             inputSchema: z.object({ id: z.string() }),
 *             toInput: ({ id }) => ({ params: { id } }),
 *         }),
 *     },
 * });
 * ```
 *
 * `inputSchema` is the one required field, so it gets a positional shorthand: when the
 * model's args ARE the stitch input and no description is needed,
 * `stitchTool(stitch, schema)` ≡ `stitchTool(stitch, { inputSchema: schema })`:
 *
 * ```ts
 * tools: { getUser: stitchTool(getUser, z.object({ params: z.object({ id: z.string() }) })) }
 * ```
 *
 * Works with AI SDK v4 (reads `parameters`) and v5 (reads `inputSchema`) — the tool
 * carries both.
 *
 * @experimental
 */
export function stitchTool<
    S extends StitchLike<unknown, never>,
    Args = QueryInput<S>,
>(
    stitch: S,
    options: StitchToolOptions<Args, QueryInput<S>>,
): StitchTool<Args, QueryOutput<S>>;
/**
 * The explicit-types form of {@link stitchTool} with an options object: `stitch` is any
 * `StitchLike<T, Input>`, and the output, input and tool-argument types are named as type
 * arguments instead of read off `stitch`.
 *
 * @experimental
 */
export function stitchTool<T, Input = unknown, Args = Input>(
    stitch: StitchLike<T, Input>,
    options: StitchToolOptions<Args, Input>,
): StitchTool<Args, T>;
/**
 * The positional-schema shorthand of {@link stitchTool}: `stitchTool(stitch, schema)` is
 * `stitchTool(stitch, { inputSchema: schema })`, with the tool's types read off `stitch`.
 *
 * @experimental
 */
export function stitchTool<S extends StitchLike<unknown, never>>(
    stitch: S,
    inputSchema: StitchToolSchema,
): StitchTool<QueryInput<S>, QueryOutput<S>>;
/**
 * The explicit-types form of the positional-schema shorthand of {@link stitchTool}:
 * `stitchTool(stitch, schema)` over any `StitchLike<T, Input>`.
 *
 * @experimental
 */
export function stitchTool<T, Input = unknown>(
    stitch: StitchLike<T, Input>,
    inputSchema: StitchToolSchema,
): StitchTool<Input, T>;
export function stitchTool<T>(
    stitch: StitchLike<T>,
    optionsOrSchema: StitchToolOptions<unknown, unknown> | StitchToolSchema,
): StitchTool<unknown, T> {
    const options: StitchToolOptions<unknown, unknown> = isToolOptions(
        optionsOrSchema,
    )
        ? optionsOrSchema
        : { inputSchema: optionsOrSchema };
    // `compact` is the wrong tool here: `parameters`/`inputSchema` are required `unknown`
    // keys it would optionalize. Keep the explicit spread to omit only `description`.
    return {
        // eslint-disable-next-line no-restricted-syntax -- `compact` would optionalize the required `parameters`/`inputSchema: unknown`; keep the explicit spread here
        ...(options.description !== undefined
            ? { description: options.description }
            : {}),
        parameters: options.inputSchema,
        inputSchema: options.inputSchema,
        execute: boundExecute(
            stitchExecute(stitch, options.toInput),
            options.result,
        ),
    };
}
