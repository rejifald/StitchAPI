/**
 * Node tier tests — the child process that runs a snippet, over the REAL built
 * bundle (`dist/node-worker.mjs`), and the MCP tool that offers it.
 *
 * What the process may do is asserted from inside it: each probe asks for a Node
 * module the way any code can, and reports what it got. The network probe talks to
 * a server this test starts on the loopback address.
 *
 * Run with:  pnpm --filter @stitchapi/sandbox test:smoke
 */
import type { RunResult } from '../component/runner';
import { MAX_TIMEOUT_MS } from './browser-runner';
import {
    SANDBOX_CPU_LIMIT_SECONDS,
    SANDBOX_OUTPUT_LIMIT_BYTES,
    makeNodeRunner,
} from './node-runner';
import { decodeResult, encodeResult } from './node-wire';

import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import {
    chmodSync,
    existsSync,
    mkdtempSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import inspector from 'node:inspector';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

let passed = 0;
let failed = 0;

function assert(label: string, condition: boolean, detail?: unknown): void {
    if (condition) {
        console.log(`  PASS  ${label}`);
        passed++;
    } else {
        console.error(`  FAIL  ${label}`, detail ?? '');
        failed++;
    }
}

const BUNDLE = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../dist/node-worker.mjs',
);
if (!existsSync(BUNDLE)) {
    console.error(`missing ${BUNDLE} — run \`build:mcp\` first.`);
    process.exit(2);
}

const runner = makeNodeRunner(BUNDLE);
// Generous: the process start counts, and CI machines are slow.
const run = (code: string, timeoutMs = 20_000): Promise<RunResult> =>
    runner.run({ code, timeoutMs });

const NODE = `const node = (name) =>
    Function('return this')().process.getBuiltinModule('node:' + name);`;

/** Run `expression` in the child; its value, or the code of what it threw. */
async function probe(expression: string): Promise<unknown> {
    const result = await run(
        `${NODE}
        try { return await (${expression}); }
        catch (e) { return 'threw ' + (e.code ?? e.message); }`,
    );
    return result.error ?? result.value;
}

// The MCP server pulls in core's mcp.ts, which reads this build-time constant.
(globalThis as { __PKG_VERSION__?: string }).__PKG_VERSION__ = '0.0.0-test';

const DENIED = 'threw ERR_ACCESS_DENIED';

const SERVER = resolve(dirname(BUNDLE), 'mcp.mjs');
const pause = (ms: number): Promise<void> =>
    new Promise((done) => setTimeout(done, ms));

/** Wait until `check` holds, for at most `ms`; whether it did. */
async function until(check: () => boolean, ms: number): Promise<boolean> {
    for (const end = Date.now() + ms; Date.now() < end; await pause(100))
        if (check()) return true;
    return check();
}

/** The built MCP server, and what it has replied so far. */
function startServer(): {
    child: ChildProcess;
    send(message: unknown): void;
    replies(): Record<string, any>[];
} {
    const child = spawn(process.execPath, [SERVER, '--unsafe-snippets'], {
        stdio: ['pipe', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout.on('data', (chunk) => (out += String(chunk)));
    return {
        child,
        send: (message) => child.stdin.write(`${JSON.stringify(message)}\n`),
        replies: () =>
            out
                .split('\n')
                .slice(0, -1)
                .map((line) => JSON.parse(line) as Record<string, any>),
    };
}

const snippetCall = (
    id: number,
    code: string,
    timeoutMs = 20_000,
): unknown => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'run_in_sandbox', arguments: { code, timeoutMs } },
});

/** The snippet process that a server has started, if there is one. */
function snippetProcess(serverPid: number): number | undefined {
    const rows = execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,args='], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
    }).split('\n');
    for (const row of rows) {
        const [, pid, ppid, args = ''] =
            /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(row) ?? [];
        if (Number(ppid) === serverPid && args.includes('node-worker.mjs'))
            return Number(pid);
    }
    return undefined;
}

function isRunning(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

async function runTests(): Promise<void> {
    const outside = mkdtempSync(join(tmpdir(), 'stitch-sandbox-test-'));
    const file = join(outside, 'file.txt');
    writeFileSync(file, 'content');
    // The runner makes its working directories here, so what it leaves is visible.
    const scratch = mkdtempSync(join(outside, 'tmp-'));
    process.env.TMPDIR = scratch;
    const quoted = JSON.stringify(file);
    const target = JSON.stringify(join(outside, 'new.jsonl'));

    console.log('\nNode tier — ordinary use\n');
    {
        const r = await run(
            `import { z } from 'zod';
            const user: { data: { name: string } } =
                await stitch('https://api.example.com/users/2')();
            console.log('hi', undefined, NaN, { a: 1 });
            console.warn(z.string().parse(user.data.name));
            return user.data.name;`,
        );
        assert('a stitch reaches the simulator', r.value === 'Bob Hoskins', r);
        assert(
            'logs keep their order, level and values',
            r.logs.length === 2 &&
                r.logs[0]!.args[1] === undefined &&
                Number.isNaN(r.logs[0]!.args[2]) &&
                r.logs[1]!.level === 'warn',
            r.logs,
        );
        const thrown = await run(`throw new TypeError('boom')`);
        assert(
            'a throw is reported as a throw',
            thrown.error?.reason === 'throw' &&
                thrown.error.name === 'TypeError',
            thrown.error,
        );
        const syntax = await run(`const x = {`);
        assert(
            'a syntax error is a transpile error',
            syntax.error?.phase === 'transpile',
            syntax.error,
        );
        const dynamic = await run(`await import('node:fs')`);
        assert(
            'a dynamic import is a transpile error',
            dynamic.error?.name === 'UnsupportedImportError',
            dynamic.error,
        );
    }

    console.log('\nNode tier — what the process is denied\n');
    process.env.STITCH_SANDBOX_TEST = 'from the parent';
    assert(
        'the environment is empty',
        // macOS itself adds the one variable that is left out here.
        (await probe(
            `Object.keys(Function('return this')().process.env)
                .filter((name) => name !== '__CF_USER_TEXT_ENCODING').join()`,
        )) === '',
    );
    const denied: Record<string, string> = {
        'reading a file': `node('fs').readFileSync(${quoted}, 'utf8')`,
        'writing a file': `node('fs').writeFileSync(${target}, 'x')`,
        'writing to its working directory': `node('fs').writeFileSync('x', 'x')`,
        'starting a process': `node('child_process').execFileSync('/bin/echo')`,
        'starting a worker': `new (node('worker_threads').Worker)('1', { eval: true })`,
        'the inspector': `node('inspector').open(0, '127.0.0.1')`,
        'a file through import()': `Function("return import('node:fs')")().then((fs) => fs.readFileSync(${quoted}, 'utf8'))`,
    };
    for (const [label, expression] of Object.entries(denied)) {
        const got = await probe(expression);
        assert(`${label} is denied`, got === DENIED, got);
    }
    assert(
        'node:sqlite is not there',
        (await probe(`typeof node('sqlite')`)) === 'undefined',
    );

    {
        const r = await run(
            `${NODE} node('v8').setFlagsFromString('--no-opt'); return 'changed';`,
        );
        assert(
            'a snippet cannot change V8 flags',
            r.error?.name === 'ProcessEnded',
            r,
        );
        const oldNode = join(outside, 'node');
        writeFileSync(
            oldNode,
            '#!/bin/sh\necho "bad option: --x" >&2\nexit 9\n',
        );
        chmodSync(oldNode, 0o755);
        const refused = await makeNodeRunner(BUNDLE, oldNode).run({
            code: 'return 1',
            timeoutMs: 20_000,
        });
        assert(
            'a Node without a needed option is refused, and the message names it',
            refused.error?.name === 'SandboxUnavailable' &&
                refused.error.message.includes('bad option: --x'),
            refused.error,
        );
    }
    {
        // Any free port, so that an open debugger would show up here.
        process.debugPort = 0;
        const sent = await probe(
            `(() => {
                const { process } = Function('return this')();
                return process.kill(process.ppid, 'SIGUSR1');
            })()`,
        );
        await pause(500);
        assert(
            'a signal does not open the debugger of the process that runs snippets',
            sent === true && inspector.url() === undefined,
            { sent, url: inspector.url() },
        );
        inspector.close();
    }

    // The tool description says that the network is open. This pins that it is
    // still true: when a Node release closes it, change the description.
    {
        const server = createServer((_req, res) => res.end('reached'));
        await new Promise<void>((done) => {
            server.listen(0, '127.0.0.1', done);
        });
        const { port } = server.address() as AddressInfo;
        const got = await probe(
            `new Promise((done, fail) => node('net')
                .connect(${port}, '127.0.0.1')
                .on('connect', () => done('connected'))
                .on('error', fail))`,
        );
        server.close();
        assert(
            'the network is open exactly where Node has no flag for it',
            (got === 'connected') ===
                !process.allowedNodeEnvironmentFlags.has('--allow-net'),
            got,
        );
    }

    console.log('\nNode tier — trace sinks write no file\n');
    {
        const event = `{ type: 'start', url: 'x', method: 'GET' }`;
        const r = await run(
            `fileSink(${target}).handle(${event}, { name: 'a' });
            const trace = createTrace({ file: ${target} });
            trace.handle(${event}, { name: 'a' });
            return trace.path;`,
        );
        // Without the shims `handle` throws ERR_ACCESS_DENIED here.
        assert('fileSink and createTrace do not try', !r.error, r.error);
        assert('createTrace has no path', r.value === null, r.value);
        assert('no file appears', !existsSync(join(outside, 'new.jsonl')));
        assert(
            'a notice says so',
            r.notices?.some((n) => n.surface === 'fileSink') === true,
            r.notices,
        );
    }

    console.log('\nNode tier — limits\n');
    {
        const loop = await run('while (true) {}', 1_000);
        assert(
            'time: a busy loop is killed',
            loop.error?.reason === 'timeout',
            loop.error,
        );
        const waiting = await run('await new Promise(() => {})', 1_000);
        assert(
            'time: an endless await is killed',
            waiting.error?.reason === 'timeout',
            waiting.error,
        );
        // 200 characters that take Sucrase minutes to parse.
        const slow = await run(`${'x?(a):b=>'.repeat(22)}1:2`, 2_000);
        assert(
            'time: the transpile step is under the limit too',
            slow.error?.reason === 'timeout',
            slow.error,
        );
        const buffers = await run(
            `const kept = [];
            while (true) {
                kept.push(new Uint8Array(32 * 1024 * 1024).fill(1));
                await new Promise((next) => setTimeout(next, 20));
            }`,
        );
        assert(
            'memory: buffers outside the heap count',
            buffers.error?.name === 'MemoryLimit',
            buffers.error,
        );
        const cpu = await probe(
            `JSON.stringify(Function('return this')().process.report
                .getReport().userLimits.cpu_time_seconds)`,
        );
        assert(
            'cpu: the kernel holds the process to a limit of its own',
            cpu ===
                JSON.stringify({
                    soft: SANDBOX_CPU_LIMIT_SECONDS,
                    hard: SANDBOX_CPU_LIMIT_SECONDS,
                }),
            cpu,
        );
        const heap = await run(
            `const kept = []; while (true) kept.push(new Array(1e6).fill(0.5));`,
        );
        assert(
            'memory: the heap has a limit',
            heap.error?.name === 'MemoryLimit',
            heap.error,
        );
        const output = await run(`return 'x'.repeat(2 * 1024 * 1024)`);
        assert(
            'output: a large result is refused',
            output.error?.name === 'OutputLimit',
            output.error,
        );
        const fits = await run(`return 'x'.repeat(900_000)`);
        assert(
            'output: a result under the limit arrives whole',
            (fits.value as string)?.length === 900_000,
            fits.error,
        );
    }

    console.log('\nNode tier — what the parent accepts\n');
    {
        const forged = await run(
            `${NODE} node('fs').writeSync(3, '{"logs":1}\\n');`,
        );
        assert(
            'a malformed result line is an engine error',
            forged.error?.reason === 'internal',
            forged,
        );
        const ended = await run(`Function('return this')().process.exit(3);`);
        assert(
            'an early exit is an engine error',
            ended.error?.name === 'ProcessEnded',
            ended.error,
        );
        const ok = { type: 'result' as const, logs: [], notices: [] };
        assert(
            'the wire keeps values JSON has no name for',
            Object.is(
                decodeResult(encodeResult({ ...ok, value: NaN })).value,
                NaN,
            ) &&
                decodeResult(encodeResult({ ...ok, value: 'NaN' })).value ===
                    'NaN',
        );
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 300);
        const aborted = await runner.run({
            code: 'while (true) {}',
            signal: controller.signal,
        });
        assert(
            'abort ends the run',
            aborted.error?.reason === 'abort',
            aborted.error,
        );
    }
    assert(
        'no working directory is left behind',
        readdirSync(scratch).length === 0,
        readdirSync(scratch),
    );

    console.log('\nMCP — the snippet tool is an opt-in\n');
    {
        const { createSandboxMcp } = await import('../mcp/server');
        const call = async (
            unsafeSnippets: boolean,
            method: string,
            params?: unknown,
        ): Promise<Record<string, any>> => {
            const server = createSandboxMcp({}, { unsafeSnippets });
            const reply = await server.handle({
                jsonrpc: '2.0',
                id: 1,
                method,
                ...(params ? { params } : {}),
            } as Parameters<typeof server.handle>[0]);
            return reply?.result as Record<string, any>;
        };
        const names = (result: Record<string, any>): string[] =>
            result.tools.map((tool: { name: string }) => tool.name);
        const args = (timeoutMs: unknown): unknown => ({
            name: 'run_in_sandbox',
            arguments: { code: '1', timeoutMs },
        });

        const off = names(await call(false, 'tools/list'));
        assert(
            'without the opt-in the tool is not listed',
            !off.includes('run_in_sandbox') && off.includes('run_stitch'),
            off,
        );
        const refused = await call(false, 'tools/call', args(100));
        assert(
            'without the opt-in a call is refused, and says how to turn it on',
            refused.isError === true &&
                refused.content[0].text.includes('--unsafe-snippets'),
            refused,
        );
        const on = await call(true, 'tools/list');
        const tool = on.tools.find(
            (t: { name: string }) => t.name === 'run_in_sandbox',
        );
        assert('with the opt-in the tool is listed', tool !== undefined);
        assert(
            'its description names what is not contained',
            /NOT CONTAINED:.*network.*[Ss]ignals.*[Hh]ost facts/s.test(
                tool.description,
            ),
        );
        assert(
            'its schema states the longest time limit',
            tool.inputSchema.properties.timeoutMs.maximum === MAX_TIMEOUT_MS,
        );
        const badTimeout = await call(true, 'tools/call', args('soon'));
        assert(
            'a time limit that is no number is refused',
            badTimeout.isError === true &&
                badTimeout.content[0].text.includes('timeoutMs'),
            badTimeout,
        );
    }

    console.log('\nMCP — every request gets a reply\n');
    {
        const server = startServer();
        // Fits the output limit as a value, and not once it is quoted as text.
        const quotes = `const v = { a: '"'.repeat(${SANDBOX_OUTPUT_LIMIT_BYTES * 0.3}) };`;
        server.send(snippetCall(1, `${quotes} console.log(v);`));
        // Deeper than the parent can write out again, on a line made by hand.
        server.send(
            snippetCall(
                2,
                `${NODE} const n = 100000;
                node('fs').writeSync(3, '{"logs":[],"notices":[],"value":[' +
                    '['.repeat(n) + ']'.repeat(n) + ']}\\n');
                await new Promise(() => {});`,
            ),
        );
        server.send(null);
        server.send({ jsonrpc: '2.0', id: 3, method: 'ping' });
        await until(() => server.replies().length >= 4, 60_000);
        const [large, deep, invalid, ping] = server.replies();
        assert(
            'a result over the limit is an error that says so',
            large?.id === 1 &&
                large.result?.isError === true &&
                large.result.content[0].text.includes('over the limit'),
            JSON.stringify(large)?.slice(0, 300),
        );
        assert(
            'a result that cannot be written is an error',
            deep?.id === 2 && deep.result?.isError === true,
            JSON.stringify(deep)?.slice(0, 300),
        );
        assert(
            'JSON that is no request is an error',
            invalid?.error?.code === -32600,
            invalid,
        );
        assert('the next request is answered', ping?.id === 3, ping);
        server.child.kill('SIGKILL');

        // A failure outside any tool: the reply carries the request's id.
        const { runSandboxStdio } = await import('../mcp/server');
        const input = new PassThrough();
        const output = new PassThrough();
        let written = '';
        output.on('data', (chunk) => (written += String(chunk)));
        const { server: mcp, close } = runSandboxStdio({}, { input, output });
        mcp.handle = () => Promise.reject(new Error('broken'));
        input.write('{"jsonrpc":"2.0","id":"a","method":"ping"}\n');
        await until(() => written.includes('\n'), 5_000);
        close();
        const reply = JSON.parse(written || 'null') as Record<
            string,
            any
        > | null;
        assert(
            'a request that fails is answered with its id and an error',
            reply?.id === 'a' && reply.error?.code === -32603,
            reply,
        );
    }

    console.log('\nMCP — a snippet ends with its server\n');
    for (const [signal, code] of [
        // Handled: the server takes even a busy snippet with it.
        ['SIGHUP', 'while (true) {}'],
        ['SIGTERM', 'while (true) {}'],
        // Not handled by anyone: the snippet process sees that it is alone.
        ['SIGKILL', 'await new Promise(() => {});'],
    ] as const) {
        const server = startServer();
        const serverPid = server.child.pid!;
        server.send(snippetCall(1, code, MAX_TIMEOUT_MS));
        let snippet: number | undefined;
        await until(
            () => (snippet = snippetProcess(serverPid)) !== undefined,
            20_000,
        );
        await pause(1_000);
        const before = snippet !== undefined && isRunning(snippet);
        server.child.kill(signal);
        const gone = (): boolean =>
            server.child.exitCode !== null || server.child.signalCode !== null;
        const ended = await until(() => gone() && !isRunning(snippet!), 10_000);
        assert(`${signal} ends the server and its snippet`, before && ended, {
            before,
            ended,
        });
        if (snippet !== undefined && isRunning(snippet))
            process.kill(snippet, 'SIGKILL');
        server.child.kill('SIGKILL');
    }

    rmSync(outside, { recursive: true, force: true });
    console.log(`\n${passed} passed, ${failed} failed\n`);
    if (failed > 0) process.exit(1);
    console.log('NODE TIER OK');
}

runTests().catch((err) => {
    console.error('Unexpected test runner error:', err);
    process.exit(1);
});
