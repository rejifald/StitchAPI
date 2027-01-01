/**
 * Sandbox MCP server — exposes the StitchAPI sandbox to agents over MCP (stdio).
 *
 * Wraps core's transport-agnostic `createMcpServer` (which provides `run_stitch`
 * + `list_stitches`) and, with `unsafeSnippets`, adds a `run_in_sandbox` tool that
 * runs an arbitrary snippet in the Node sandbox. The host process must override
 * `globalThis.fetch` with the sim shim BEFORE handling calls (see `bin.ts`) so
 * `run_stitch` is sim-backed too.
 *
 * `run_in_sandbox` is an opt-in because the Node sandbox leaves the network and
 * signals open (node-runner.ts lists what it contains and what it does not). Its
 * description says the same to the agent and to whoever approves the call.
 */
import {
    type JsonRpcMessage,
    type McpServer,
    type McpServerOptions,
    createMcpServer,
} from '../../../packages/core/src/mcp';
import type { StitchRegistry } from '../../../packages/core/src/registry';
import { summarizeNotices } from '../component/output-format';
import type { LogEntry, RunResult } from '../component/runner';
import { MAX_TIMEOUT_MS } from '../runtime/browser-runner';
import {
    SANDBOX_DEFAULT_TIMEOUT_MS,
    SANDBOX_MEMORY_LIMIT_MB,
    SANDBOX_OUTPUT_LIMIT_BYTES,
    runInSandbox,
} from '../runtime/node-runner';

import type { Readable, Writable } from 'node:stream';

/** MCP `tools/call` result shape (mirrors core's private `ToolResult`). */
interface ToolResult {
    content: { type: 'text'; text: string }[];
    isError?: boolean;
}

const RUN_IN_SANDBOX_TOOL = {
    name: 'run_in_sandbox',
    description:
        'Run a TypeScript/JavaScript snippet on this machine, in a separate Node ' +
        'process, against a fake-API simulator. The StitchAPI surface — `stitch`, ' +
        'auth helpers, etc. — is in scope, and `fetch` and stitches reach the ' +
        'simulator; use its demo routes on api.example.com (e.g. /users, /users/2, ' +
        '/status/500). Top-level await is allowed. Returns captured console logs, ' +
        'the resolved value, any error, and notices.\n' +
        'CONTAINED: the process has an empty environment and an empty working ' +
        "directory. Node's permission model denies it file reads and writes, child " +
        'processes, worker threads and native addons. It is killed at its time ' +
        `limit, over ${SANDBOX_MEMORY_LIMIT_MB} MB of memory (sampled, so a short burst can pass it), or over 1 MB of output.\n` +
        "NOT CONTAINED: (1) the network. Code that loads Node's network modules can " +
        'open real connections, to this machine and its local network included, and ' +
        'can create socket files. (2) Signals to other processes of the same user. ' +
        '(3) Host facts, such as the user name and network interfaces. The network ' +
        'and signals together can give a snippet the access that other processes of ' +
        'the user have, files included. The contained list holds against mistakes, ' +
        'not against intent: run only code you would run on this machine yourself.',
    inputSchema: {
        type: 'object',
        properties: {
            code: {
                type: 'string',
                description: 'The TS/JS snippet to run.',
            },
            timeoutMs: {
                type: 'number',
                minimum: 1,
                maximum: MAX_TIMEOUT_MS,
                description:
                    'Optional hard time limit (ms); the run is killed past it. ' +
                    'It includes the start of the process, which can take a second ' +
                    'or more on a busy machine. ' +
                    `Default ${SANDBOX_DEFAULT_TIMEOUT_MS}, at most ${MAX_TIMEOUT_MS}.`,
            },
        },
        required: ['code'],
    },
} as const;

function textResult(text: string, isError = false): ToolResult {
    return {
        content: [{ type: 'text', text }],
        ...(isError ? { isError: true } : {}),
    };
}

/** One log line, as `console` would join it. Compact: indenting can multiply its size. */
function formatLog({ level, args }: LogEntry): string {
    const body = args
        .map((arg) =>
            typeof arg === 'object' && arg !== null
                ? JSON.stringify(arg)
                : String(arg),
        )
        .join(' ');
    return level === 'log' ? body : `[${level}] ${body}`;
}

/** Render a `RunResult` as the JSON an agent reads (formatted logs + value/error/notices). */
function formatRunResult(r: RunResult): string {
    return JSON.stringify({
        ok: !r.error,
        durationMs: r.durationMs,
        logs: r.logs.map(formatLog),
        value: r.value ?? null,
        error: r.error
            ? {
                  name: r.error.name,
                  message: r.error.message,
                  phase: r.error.phase,
                  reason: r.error.reason ?? null,
              }
            : null,
        notices: summarizeNotices(r.notices),
    });
}

/** The reply for a finished run: its result, or an error when that cannot be sent. */
function runReply(result: RunResult): ToolResult {
    let text: string;
    try {
        text = formatRunResult(result);
    } catch (e) {
        return textResult(
            `The snippet ran, but its result cannot be written as JSON: ${String(e)}`,
            true,
        );
    }
    if (text.length > SANDBOX_OUTPUT_LIMIT_BYTES)
        return textResult(
            `The snippet ran, but its result is over the limit of ${SANDBOX_OUTPUT_LIMIT_BYTES} characters once written as JSON. Return or log less.`,
            true,
        );
    return textResult(text, Boolean(result.error));
}

export interface SandboxMcpOptions {
    /** The identity reported on `initialize`; `name` defaults to `stitchapi-sandbox`. */
    server?: McpServerOptions;
    /**
     * Register `run_in_sandbox`. Off by default: the tool runs any code it is
     * given on this machine, and that code can reach the network and signal the
     * user's other processes.
     */
    unsafeSnippets?: boolean;
}

/**
 * Build the sandbox MCP server: core's server (run_stitch + list_stitches +
 * initialize/ping) with `run_in_sandbox` layered on top when `unsafeSnippets` is
 * set. Zero core changes.
 */
export function createSandboxMcp(
    registry: StitchRegistry,
    { server = {}, unsafeSnippets = false }: SandboxMcpOptions = {},
): McpServer {
    const inner = createMcpServer(registry, {
        name: server.name ?? 'stitchapi-sandbox',
        ...(server.version !== undefined ? { version: server.version } : {}),
    });

    async function callRunInSandbox(args: unknown): Promise<ToolResult> {
        const a = (args ?? {}) as { code?: unknown; timeoutMs?: unknown };
        if (typeof a.code !== 'string')
            return textResult('run_in_sandbox requires a string "code"', true);
        if (a.timeoutMs !== undefined && !Number.isFinite(a.timeoutMs))
            return textResult(
                `run_in_sandbox takes "timeoutMs" as a number from 1 to ${MAX_TIMEOUT_MS}`,
                true,
            );
        // The runner holds the number to that range.
        const result = await runInSandbox(
            a.code,
            a.timeoutMs === undefined
                ? {}
                : { timeoutMs: a.timeoutMs as number },
        );
        return runReply(result);
    }

    return {
        async handle(message: JsonRpcMessage): Promise<JsonRpcMessage | null> {
            const id = message.id ?? null;

            // Advertise run_in_sandbox alongside core's tools.
            if (message.method === 'tools/list' && unsafeSnippets) {
                const innerResp = await inner.handle(message);
                const tools =
                    ((innerResp?.result as { tools?: unknown[] } | undefined)
                        ?.tools as unknown[]) ?? [];
                return {
                    jsonrpc: '2.0',
                    id,
                    result: { tools: [...tools, RUN_IN_SANDBOX_TOOL] },
                };
            }

            // Route our tool; delegate everything else to core's server.
            if (message.method === 'tools/call') {
                const p = (message.params ?? {}) as {
                    name?: unknown;
                    arguments?: unknown;
                };
                if (p.name === 'run_in_sandbox') {
                    return {
                        jsonrpc: '2.0',
                        id,
                        result: unsafeSnippets
                            ? await callRunInSandbox(p.arguments)
                            : textResult(
                                  'run_in_sandbox is off: it runs any code it is ' +
                                      'given on this machine. Start stitch-sandbox ' +
                                      'with --unsafe-snippets to register it.',
                                  true,
                              ),
                    };
                }
            }

            return inner.handle(message);
        },
    };
}

export interface SandboxStdioOptions extends SandboxMcpOptions {
    input?: Readable;
    output?: Writable;
}

/**
 * Wire a sandbox MCP server to the stdio transport: newline-delimited JSON-RPC in,
 * newline-delimited responses out, processed in order. Mirrors core's `serveStdio`
 * (which builds its own server, so it can't take our wrapped one).
 *
 * Every request gets a reply: when its response cannot be made or written as JSON,
 * the reply is a JSON-RPC error with the request's id.
 */
export function runSandboxStdio(
    registry: StitchRegistry,
    opts: SandboxStdioOptions = {},
): { server: McpServer; close: () => void } {
    const server = createSandboxMcp(registry, opts);
    const input = opts.input ?? process.stdin;
    const output = opts.output ?? process.stdout;
    input.setEncoding('utf8');

    let buffer = '';
    let chain: Promise<void> = Promise.resolve();

    const errorLine = (id: unknown, code: number, message: string): string =>
        JSON.stringify({
            jsonrpc: '2.0',
            id: typeof id === 'string' || typeof id === 'number' ? id : null,
            error: { code, message },
        });

    /** The reply to one line, or `undefined` for a notification. */
    const answer = async (line: string): Promise<string | undefined> => {
        let message: JsonRpcMessage;
        try {
            message = JSON.parse(line) as JsonRpcMessage;
        } catch {
            return errorLine(null, -32700, 'parse error');
        }
        if (
            typeof message !== 'object' ||
            message === null ||
            Array.isArray(message)
        )
            return errorLine(null, -32600, 'invalid request');
        try {
            const response = await server.handle(message);
            return response ? JSON.stringify(response) : undefined;
        } catch (e) {
            return message.id === undefined
                ? undefined
                : errorLine(message.id, -32603, `internal error: ${String(e)}`);
        }
    };

    const dispatch = async (line: string): Promise<void> => {
        const reply = await answer(line);
        if (reply !== undefined) output.write(`${reply}\n`);
    };

    const onData = (chunk: string): void => {
        buffer += chunk;
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            // A write to a closed output can throw; the queue goes on.
            if (line)
                chain = chain.then(() => dispatch(line)).catch(() => undefined);
        }
    };

    input.on('data', onData);
    return { server, close: () => input.off('data', onData) };
}
