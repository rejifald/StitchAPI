// @stitchapi/shell — run a STATIC local command as a StitchAPI surface (ADR 0008). A Node-only
// peer package: core never imports it, so `node:child_process` never reaches a browser bundle
// (the browser-first gate). It is the first consumer of the transport-replacing `Surface.execute`
// hook — the command runs INSIDE the resilience chain, so `retry` / `throttle` / `circuit` /
// `timeout` / `signal` / `trace` all apply to a subprocess exactly as they do to an HTTP call.
//
// SECURITY — what the library guarantees, and what stays with the author:
//   • the executable is STATIC, bound at construction (`shell(command)` / `shell({ command })`),
//     NEVER taken from call input;
//   • arguments are an ARRAY of strings passed straight to `execFile` — there is NO shell
//     (`shell: true` is never set, no `/bin/sh -c`), so `;` `|` `$()` backticks `*` `>` reach the
//     program as plain text;
//   • nothing is interpolated — each argv element is one process argument, verbatim;
//   • no shell does not make every argument harmless: a program acts on its own options and
//     subcommands. So the call may add to the command line only as far as the author bounded it:
//     through an `input.body` schema, or as operands (no leading `-`) after the fixed `args`;
//   • the subprocess env is FAIL-CLOSED (empty by default) so a secret in `process.env` can't leak
//     into a child — pass exactly what's needed (incl. `PATH` for a bare command name, or use an
//     absolute command path).
import { type ExecException, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve as resolvePath } from 'node:path';
import { compact, size, stitch } from 'stitchapi';
import type {
    AdapterRequest,
    AdapterResult,
    AtLeastOne,
    Stitch,
    StitchConfig,
    Surface,
} from 'stitchapi';

/** The default cap on buffered stdout/stderr — Node's own `execFile` default is 1 MiB; a command
 *  run as a stitch is usually reporting, so the surface is more generous. */
const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;

/** The defaults bound to a shell surface (the static command + how to run it) — the RESOLVED
 *  view, not the authoring one: the `buffer` shorthand is folded and its size token parsed once,
 *  at construction, so the hot path never re-parses. The fields that reach `execFile` keep that
 *  call's spelling (`maxBuffer`, bytes) so the mapping is one-to-one and nothing here reads as a
 *  second public name for the `buffer` envelope. */
interface ShellDefaults {
    command: string;
    args: string[];
    cwd?: string;
    env?: Record<string, string>;
    decode: 'text' | 'json';
    maxBuffer: number;
}

// Fold the `buffer` slot's scalar shorthand — `'4mb'` ≡ `{ max: '4mb' }` (CONTRACT.md P12) — and
// resolve it to the byte count `execFile` wants. An unparseable token yields `undefined` from
// `size.parse` and lands on the default, so a typo can never widen the cap to "unbounded" (P25).
function resolveMaxBuffer(buffer: ShellOptions['buffer']): number {
    const max =
        typeof buffer === 'object' && buffer !== null ? buffer.max : buffer;
    return size.parse(max) ?? DEFAULT_MAX_BUFFER;
}

function configError(message: string): Error {
    const e = new Error(`shell: ${message}`);
    e.name = 'StitchConfigError';
    return e;
}

const isStringArray = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((a) => typeof a === 'string');

const NOT_STRINGS =
    'arguments must be a string[] passed as the call `body` (e.g. `run({ body: ["main"] })`).';

// The full command line for one call: the fixed `args`, then what the call adds. Read from the
// COMPOSED config, so an `input.body` schema counts wherever it was declared (a fragment as much
// as the literal options), and `body` is already that schema's parsed value. It runs while the
// request is built — before the resilience chain — so a refusal starts no process and is never
// retried.
function commandLine(
    d: ShellDefaults,
    cfg: Parameters<NonNullable<Surface['buildRequest']>>[0],
    body: unknown,
): string[] {
    const argv = body === undefined ? [] : body;
    if (!isStringArray(argv)) throw configError(NOT_STRINGS);
    if (cfg.input?.body === undefined) {
        if (argv.length > 0 && d.args.length === 0) {
            throw configError(
                'this stitch takes no call arguments. Declare `args` (the fixed part; the call then adds operands) or an `input: { body: schema }`.',
            );
        }
        if (argv.some((a) => a.startsWith('-'))) {
            throw configError(
                'a call argument may not start with "-". Put a fixed option in `args`, or declare an `input: { body: schema }` for what the call may pass.',
            );
        }
    }
    return [...d.args, ...argv];
}

// What a failed run tells the caller and the trace sinks: the command and how it ended. Node's own
// error carries the whole command line — in its message ("Command failed: … <args>\n<stderr>", or
// the offending value for an argument it rejects) and as `cmd` / `spawnargs` properties — so none
// of that object travels on. `name` and `code` do: retry and abort handling read them.
function runError(command: string, error: unknown): Error {
    const { name, code, signal, syscall } = error as ExecException;
    let how = `failed (${String(code)})`;
    if (signal) how = `was terminated by signal ${signal}`;
    else if (name === 'AbortError') how = 'was aborted';
    else if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
        how = 'exceeded maxBuffer';
    else if (syscall) how = `could not be spawned (${String(code)})`;
    const safe = new Error(`shell: ${command} ${how}`);
    safe.name = name;
    return Object.assign(safe, compact({ code, signal }));
}

// Run the static command with the argv `commandLine` built (`req.body`). A non-zero exit maps to status 500 with `{ exitCode, stdout, stderr }`
// so it surfaces as a StitchError (or an accepted result via `verdict.accept`); a spawn failure
// (ENOENT) or an abort rejects, so the resilience chain sees a transport error.
function runCommand(
    d: ShellDefaults,
    req: AdapterRequest,
): Promise<AdapterResult> {
    const argv = req.body;
    // Checked again here: a request hook can replace the body after it was built.
    if (!isStringArray(argv)) return Promise.reject(configError(NOT_STRINGS));
    const url = `shell:${d.command}`;
    return new Promise<AdapterResult>((resolve, reject) => {
        const child = execFile(
            d.command,
            argv,
            compact({
                cwd: d.cwd,
                env: d.env ?? {}, // FAIL-CLOSED: no inherited process.env
                signal: req.signal,
                maxBuffer: d.maxBuffer,
                encoding: 'utf8',
            }),
            (err, stdout, stderr) => {
                if (err) {
                    // A non-zero EXIT carries a numeric `.code` (the exit status) → a "response".
                    // A spawn failure (ENOENT/EACCES) or an abort carries a string code / no code
                    // → a transport error: reject so retry/abort handling sees it.
                    const code = (err as NodeJS.ErrnoException).code;
                    if (typeof code === 'number') {
                        resolve({
                            status: 500,
                            headers: {},
                            body: { exitCode: code, stdout, stderr },
                            url,
                        });
                        return;
                    }
                    reject(err);
                    return;
                }
                let body: unknown = stdout;
                if (d.decode === 'json') {
                    try {
                        body = JSON.parse(stdout);
                    } catch {
                        /* not JSON — hand back the raw text */
                    }
                }
                resolve({ status: 200, headers: {}, body, url });
            },
        );
        // No input is ever written, so end it: a program that reads stdin sees EOF, not a wait.
        child.stdin?.end();
    }).catch((e: unknown) => {
        // One exit for both failure paths: the callback's, and what `execFile` throws at once (an
        // argument with a null byte, quoted in the message).
        throw runError(d.command, e);
    });
}

// `cwd` and `env` decide what a command reads but are no part of the call, so a cached stitch puts
// a digest of them on its pseudo-endpoint, which the key is derived from: one shared store then
// keeps two directories or environments apart. A digest, so no value is written into a key or a
// trace. A `cache.keyOf` replaces the request in the key, digest included, so it is refused beside
// a `cwd` or `env`.
function cacheUrl(
    d: ShellDefaults,
    cfg: Parameters<NonNullable<Surface['buildRequest']>>[0],
    url: string,
): string {
    if (!cfg.cache) return url;
    if (cfg.cache.keyOf && (d.cwd !== undefined || d.env !== undefined)) {
        throw configError(
            '`cache.keyOf` cannot be combined with `cwd` or `env`: its key would not tell them apart. Remove `keyOf`.',
        );
    }
    const context = JSON.stringify([
        resolvePath(d.cwd ?? '.'),
        Object.entries(d.env ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)),
    ]);
    const digest = createHash('sha256').update(context).digest('hex');
    // Ahead of any `#`: the key drops a fragment.
    const [head = '', ...fragment] = url.split('#');
    const joint = head.includes('?') ? '&' : '?';
    return [`${head}${joint}context=${digest}`, ...fragment].join('#');
}

// The shell surface for one static command. `execute` replaces the transport (ADR 0008); the
// `url` is a `shell:` pseudo-endpoint (the engine's absolute-URL guard is bypassed for a surface
// that carries `execute`). No `interpret` — exit 0 ⇒ stdout is the value; the engine throws on a
// non-zero exit (status 500) like any HTTP failure.
function shellSurface(d: ShellDefaults): Surface {
    return {
        id: 'shell',
        buildRequest: (cfg, input, base) => ({
            ...base,
            url: cacheUrl(d, cfg, base.url),
            body: commandLine(d, cfg, input.body),
        }),
        execute: (req) => runCommand(d, req),
    };
}

/**
 * How the subprocess's buffered output is bounded. One dominant field, so the `buffer` slot also
 * takes its scalar (CONTRACT.md P12): `buffer: '4mb'` ≡ `buffer: { max: '4mb' }`. It is an
 * envelope rather than a bare `maxBufferBytes` key so the next output control (an overflow
 * policy, an encoding) lands inside it instead of adding a top-level word (P21).
 *
 * Inside it `max` needs no unit suffix — the size analogue of core's `BackoffOptions.max`: there
 * is only one thing here to measure (P1), and it bounds a **magnitude**, which is the case P4
 * leaves `max`. Bytes are the house size unit (P25) — the `Chars` family is the marked exception
 * — and a subprocess buffer is natively bytes, as `execFile`'s own `maxBuffer` is.
 *
 * @experimental
 */
export interface ShellBufferOptions {
    /** Ceiling on the buffered stdout/stderr; exceeding it fails the call. A raw byte count or a
     *  size token — `4 * 1024 * 1024` or `'4mb'` (powers of 1024) — parsed by core's shared
     *  `size.parse` (CONTRACT.md P25). Default 10 MiB; an unparseable token falls back to that
     *  default, never to "unbounded". */
    max?: number | string;
}

/**
 * Options for {@link shell}: the static `command` + run controls, plus the shared StitchConfig keys
 * (`retry` / `throttle` / `timeout` / `circuit` / `trace` all apply via the resilience chain).
 * `command` is required by design (CONTRACT.md P15) — the positional `shell(command, options?)`
 * shorthand names it, so the options bag there is `Omit<ShellOptions, 'command'>`.
 *
 * The whole `wire` envelope is omitted from the inherited keys: it describes the HTTP wire format
 * — request body encoding, urlencoded array serialisation, multipart nesting, response reading —
 * and a subprocess has none of it. Its `body` is argv, not an encoded payload, and how stdout
 * becomes a value is spelled once, as `decode` — the house word for "turn raw output into values"
 * (core spells the streaming decoder `stream.decode`). Passing an HTTP-shaped slot to a shell used
 * to type-check and do nothing; now it does not type-check.
 *
 * The envelope is dropped whole rather than by its `response` field: once the four flat slots
 * folded into one word (CONTRACT.md P24), filtering a single field inside it would leave the other
 * three inherited — type-checking and doing nothing, which is the exact hole this closes.
 *
 * `adapter` is omitted on the same ground, one layer down. This surface carries `execute`, and the
 * engine runs `cfg.kind.execute ?? adapter` — so a transport handed to a shell is not merely
 * redundant, it is never consulted, not even as a fallback when the command fails to spawn.
 * `shell({ command, adapter: fetchAdapter() })` used to type-check while the caller's transport sat
 * silently unused, which reads as "this stitch goes over my adapter" and is false. `channel.port`
 * (then `portChannel`) dropped `allowedOrigins` for exactly this reason in #795: a flat shape is never a licence to let
 * inert config type-check (CONTRACT.md P24 carve-out (b)). The other resilience keys stay — `retry`
 * / `throttle` / `circuit` / `timeout` / `trace` all wrap `execute` and genuinely apply.
 *
 * @experimental
 */
export interface ShellOptions extends Partial<
    Omit<StitchConfig, 'kind' | 'wire' | 'adapter'>
> {
    /** The executable — STATIC, bound at construction, NEVER from call input. An absolute path
     *  needs no `PATH`; a bare name (`'git'`) needs `env: { PATH: process.env.PATH }`. */
    command: string;
    /** Fixed arguments, bound at construction and placed before the call's. With `args` set, a
     *  call may add operands: an element that starts with `-` is refused. Declare an `input.body`
     *  schema to decide yourself what a call may add, options included. With neither, a call may
     *  add nothing. A program with a subcommand that runs other programs needs the subcommand
     *  fixed here. */
    args?: string[];
    /** Working directory for the subprocess (default: the process cwd). */
    cwd?: string;
    /** Subprocess environment. FAIL-CLOSED: empty by default — pass exactly what's needed; nothing
     *  from `process.env` leaks in unless you put it here. */
    env?: Record<string, string>;
    /** How to read stdout: `'text'` (default — the value is the string) or `'json'` (`JSON.parse`
     *  it, falling back to the raw text). */
    decode?: 'text' | 'json';
    /** Output buffering — {@link ShellBufferOptions}, or its dominant field's scalar:
     *  `buffer: '4mb'` ≡ `buffer: { max: '4mb' }` (CONTRACT.md P12). Default 10 MiB. The
     *  envelope must set a field — omit `buffer` for the default, never `{}` (P20). */
    buffer?: number | string | AtLeastOne<ShellBufferOptions>;
}

/**
 * `shell(command, options?)` — a stitch that runs a static local command, its `stdout` the result.
 * The command line is the fixed `args`, then the call's `string[]` `body`, which is accepted only as
 * far as `args` or an `input.body` schema bounds it (see {@link ShellOptions.args}); everything
 * else (retry/throttle/timeout/trace) is the usual StitchConfig. `T` is the result type (`string` for the default
 * `decode: 'text'`, your shape for `'json'`).
 *
 * Two spellings (CONTRACT.md P15): the positional shorthand names the required `command`, or pass
 * the full {@link ShellOptions} envelope. The positional options bag must set at least one field —
 * all-defaults is spelled by omitting it, never `{}` (P20).
 *
 * @example
 * ```ts
 * import { shell } from '@stitchapi/shell';
 *
 * const gitStatus = shell('git', {
 *     args: ['status', '--porcelain'],
 *     env: { PATH: process.env.PATH! },
 * });
 * const changes = await gitStatus(); // stdout string
 * ```
 *
 * @experimental
 */
export function shell<T = string>(
    command: string,
    options?: AtLeastOne<Omit<ShellOptions, 'command'>>,
): Stitch<T>;
/**
 * {@link shell} with the command inside the options object: `shell({ command: 'git', args, env })`.
 *
 * @experimental
 */
export function shell<T = string>(options: ShellOptions): Stitch<T>;
export function shell<T = string>(
    commandOrOptions: string | ShellOptions,
    positionalOptions?: AtLeastOne<Omit<ShellOptions, 'command'>>,
): Stitch<T> {
    const opts: ShellOptions =
        typeof commandOrOptions === 'string'
            ? { ...positionalOptions, command: commandOrOptions }
            : commandOrOptions;
    const { command, args, cwd, env, decode, buffer, ...rest } = opts;
    const d: ShellDefaults = {
        command,
        // Copied: the caller's array stays theirs, and changing it later changes no command line.
        args: [...(args ?? [])],
        decode: decode ?? 'text',
        maxBuffer: resolveMaxBuffer(buffer),
    };
    if (cwd !== undefined) d.cwd = cwd;
    if (env !== undefined) d.env = env;
    return stitch({
        ...rest,
        kind: shellSurface(d),
        url: rest.url ?? `shell:${command}`,
    }) as unknown as Stitch<T>;
}
