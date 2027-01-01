/**
 * The result line of the Node tier: what the child process writes and what the
 * parent accepts from it (worker-main.node.ts, node-runner.ts).
 *
 * The child first writes {@link READY_LINE}, before it has seen the snippet, so
 * that the parent can measure it at rest. The result is one line of JSON on a
 * pipe, not `process.send`, so the parent can count the bytes before it parses
 * anything. The child ran the snippet, so its line is untrusted:
 * {@link decodeResult} copies the known fields and throws on the rest.
 */
import type { LogLevel, RunError } from '../component/runner';
import type {
    ResultMessage,
    WireError,
    WireLog,
    WireNotice,
} from './worker-protocol';

/** The file descriptor the child writes its result to. */
export const RESULT_FD = 3;

/** What the child writes once it is loaded and waits for its input. */
export const READY_LINE = 'ready\n';

const LEVELS: readonly LogLevel[] = ['log', 'info', 'warn', 'error', 'debug'];

/** A value as `[json]`, or as its name where JSON would turn it into `null`. */
type Encoded = [unknown] | string;

const UNENCODABLE: Record<string, unknown> = {
    undefined: undefined,
    NaN: NaN,
    Infinity: Infinity,
    '-Infinity': -Infinity,
};

function encode(value: unknown): Encoded {
    const name = String(value);
    return typeof value !== 'string' &&
        Object.hasOwn(UNENCODABLE, name) &&
        Object.is(UNENCODABLE[name], value)
        ? name
        : [value];
}

function decode(value: unknown): unknown {
    if (Array.isArray(value) && value.length === 1) return value[0];
    if (typeof value === 'string' && Object.hasOwn(UNENCODABLE, value))
        return UNENCODABLE[value];
    return malformed();
}

/** The child's result as one line of JSON, newline included. */
export function encodeResult(result: ResultMessage): string {
    const { logs, value, notices, error, transpileError } = result;
    return `${JSON.stringify({
        logs: logs.map((log) => ({ ...log, args: log.args.map(encode) })),
        value: encode(value),
        notices,
        error,
        transpileError,
    })}\n`;
}

/** Parse and check a result line. Throws unless every field has its shape. */
export function decodeResult(line: string): ResultMessage {
    const raw = record(JSON.parse(line));
    return {
        type: 'result',
        logs: list(raw.logs).map(readLog),
        notices: list(raw.notices).map(readNotice),
        value: decode(raw.value),
        ...(raw.error !== undefined && { error: readError(raw.error) }),
        ...(raw.transpileError !== undefined && {
            transpileError: readTranspileError(raw.transpileError),
        }),
    };
}

function readLog(raw: unknown): WireLog {
    const { level, args, at } = record(raw);
    if (!LEVELS.includes(level as LogLevel) || typeof at !== 'number')
        return malformed();
    return { level: level as LogLevel, args: list(args).map(decode), at };
}

function readNotice(raw: unknown): WireNotice {
    const { kind, surface, message } = record(raw);
    if (kind !== 'shim' && kind !== 'info') return malformed();
    return {
        kind,
        message: text(message),
        ...(surface !== undefined && { surface: text(surface) }),
    };
}

function readError(raw: unknown): WireError {
    const { name, message, stack } = record(raw);
    return {
        name: text(name),
        message: text(message),
        ...(stack !== undefined && { stack: text(stack) }),
    };
}

function readTranspileError(raw: unknown): RunError {
    const { line, column } = record(raw);
    return {
        ...readError(raw),
        phase: 'transpile',
        ...(typeof line === 'number' && { line }),
        ...(typeof column === 'number' && { column }),
    };
}

function record(value: unknown): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return malformed();
    return value as Record<string, unknown>;
}

function list(value: unknown): unknown[] {
    return Array.isArray(value) ? value : malformed();
}

function text(value: unknown): string {
    return typeof value === 'string' ? value : malformed();
}

function malformed(): never {
    throw new Error('the snippet process returned a malformed result');
}
