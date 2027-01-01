/**
 * Server-side sandbox runner (Node) — the headless counterpart of the browser
 * `PlaygroundClient`. Runs a snippet in a fresh child process against the
 * fake-API sim, returning the same structured `RunResult`.
 *
 * Reuses the env-agnostic `makeBrowserWorkerRunner` for the time limit, abort and
 * result mapping. The child is the bundled `dist/node-worker.mjs`
 * (`worker-main.node.ts`).
 *
 * ─── What the child process is ──────────────────────────────────────────────
 * No in-process measure holds a snippet in Node: `Function('return this')()`
 * reaches the real global. So it gets a process of its own, started with
 *   - Node's permission model with read access to its own bundle and nothing
 *     else: no other file reads, no writes, no child processes, workers, addons,
 *     WASI or inspector,
 *   - V8's flags frozen at start, and `node:sqlite` switched off,
 *   - an empty environment and an empty working directory made for the run,
 *   - limits this process enforces: time, memory and output. The child is killed
 *     with SIGKILL, also after a normal run,
 *   - a limit on CPU time that the kernel enforces, which also holds when this
 *     process is gone. The child ends by itself once its parent changes.
 *
 * ─── What it does not contain ───────────────────────────────────────────────
 *   - The network. Code that loads `node:net` opens real connections, and can
 *     create a socket file where the user may write.
 *   - Signals to other processes of the same user. This process keeps its own
 *     debugger closed (`guardParent`) and cannot do so for the others, so signals
 *     and the network together can give a snippet the access that they have.
 *   - Host facts, such as the user name and network interfaces.
 * So the list above holds against mistakes, not against intent; Node says the same
 * of its permission model. A caller that offers this runner to anyone else must say
 * so and ask for an explicit opt-in, as mcp/server.ts does.
 */
import type { CodeRunner, RunRequest, RunResult } from '../component/runner';
import { type WorkerLike, makeBrowserWorkerRunner } from './browser-runner';
import { READY_LINE, RESULT_FD, decodeResult } from './node-wire';

import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

/** Default hard cap for an agent-submitted snippet (overridable per call). */
export const SANDBOX_DEFAULT_TIMEOUT_MS = 5_000;

/** Memory the snippet may use, buffers outside the V8 heap included. */
export const SANDBOX_MEMORY_LIMIT_MB = 512;

/** Bytes the child may write, result and stderr together. */
export const SANDBOX_OUTPUT_LIMIT_BYTES = 1024 * 1024;

/** The V8 heap limit. Lower than the memory limit, which also counts buffers. */
const HEAP_LIMIT_MB = 256;

/**
 * The pause between two reads of the child's memory. It is a sample, not a kernel
 * limit: fast growth passes the limit for as long as the next read takes, and on
 * macOS a read starts `ps`, which is slow on a loaded machine.
 */
const MEMORY_POLL_MS = 200;

/** How much of the child's stderr an error message quotes. */
const STDERR_QUOTE_BYTES = 2_000;

/**
 * CPU seconds after which the kernel ends the child. A backstop for when this
 * process is gone, so it is well above what `MAX_TIMEOUT_MS` lets a run use.
 */
export const SANDBOX_CPU_LIMIT_SECONDS = 120;

/**
 * Starts the child under its kernel limits: CPU time, and no core file. Each step
 * must succeed for the next to run. `exec` keeps the process id, and `env -i` drops
 * the variables the shell adds.
 */
const START_SCRIPT = `ulimit -t ${SANDBOX_CPU_LIMIT_SECONDS} && ulimit -c 0 && exec /usr/bin/env -i "$0" "$@"`;

/** Without these there is no containment to speak of, so there is no run. */
const REQUIRED_FLAGS = ['--permission', '--no-experimental-sqlite'];

/**
 * Required too, but a V8 flag, which `allowedNodeEnvironmentFlags` does not list. A
 * Node that lacks it exits at start with `BAD_OPTION_EXIT_CODE`.
 */
const FREEZE_V8_FLAGS = '--freeze-flags-after-init';

/** Node's exit code for a command-line option it does not know. */
const BAD_OPTION_EXIT_CODE = 9;

/** Used where this Node has them. */
const OPTIONAL_FLAGS = ['--disable-sigusr1'];

/** `dist/node-worker.mjs` sits beside this module's bundle (`dist/mcp.mjs`). */
const NODE_WORKER_PATH = resolve(
    dirname(fileURLToPath(import.meta.url)),
    'node-worker.mjs',
);

function namedError(name: string, message: string): Error {
    return Object.assign(new Error(message), { name });
}

/** The Node flags of the child, or a throw where the flags cannot hold. */
function childFlags(entry: string): string[] {
    if (process.platform === 'win32') {
        throw namedError(
            'SandboxUnavailable',
            'the Node sandbox needs Linux or macOS: its memory limit cannot be enforced on Windows',
        );
    }
    const supported = (flag: string): boolean =>
        process.allowedNodeEnvironmentFlags.has(flag);
    const missing = REQUIRED_FLAGS.filter((flag) => !supported(flag));
    if (missing.length > 0) {
        throw namedError(
            'SandboxUnavailable',
            `Node ${process.version} does not support ${missing.join(', ')}, which the Node sandbox needs`,
        );
    }
    return [
        ...REQUIRED_FLAGS,
        FREEZE_V8_FLAGS,
        ...OPTIONAL_FLAGS.filter(supported),
        `--allow-fs-read=${entry}`,
        `--max-old-space-size=${HEAP_LIMIT_MB}`,
    ];
}

/**
 * A number of MB that grows with the memory a process uses, or `undefined` when
 * it cannot be read. Only its growth means something. On Linux it is the resident
 * and swapped memory. On macOS it is the virtual size: the resident size leaves out
 * what the system has compressed, and a filled buffer compresses to almost nothing.
 * So on macOS address space that is reserved and never used counts as well, and a
 * snippet that makes a `WebAssembly.Memory` of any size is over the limit.
 */
function memoryMb(pid: number): Promise<number | undefined> {
    return new Promise((done) => {
        if (process.platform === 'linux') {
            try {
                const status = readFileSync(`/proc/${pid}/status`, 'utf8');
                const kb = [...status.matchAll(/^Vm(?:RSS|Swap):\s+(\d+)/gm)];
                done(
                    kb.length > 0
                        ? kb.reduce((sum, m) => sum + Number(m[1]), 0) / 1024
                        : undefined,
                );
            } catch {
                done(undefined);
            }
            return;
        }
        execFile('/bin/ps', ['-o', 'vsz=', '-p', String(pid)], (_e, stdout) => {
            const kb = /\d+/.exec(stdout)?.[0];
            done(kb ? Number(kb) / 1024 : undefined);
        });
    });
}

/** Children alive now, so that they end when this process exits. */
const alive = new Set<ProcessWorker>();
let guarded = false;

/** What this process needs in place before its first child runs. */
function guardParent(): void {
    if (guarded) return;
    guarded = true;
    process.once('exit', () => {
        for (const worker of alive) worker.terminate();
    });
    // Node opens its debugger on SIGUSR1 unless there is a listener.
    process.on('SIGUSR1', () => {});
}

/**
 * One child process as the runner's `WorkerLike`: it takes one `run` message and
 * gives one result, or one error when a limit is hit or the process ends early.
 */
class ProcessWorker implements WorkerLike {
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: ((err: unknown) => void) | null = null;

    private readonly child: ChildProcess;
    private readonly workingDirectory: string;
    private memoryTimer: ReturnType<typeof setTimeout> | undefined;
    private readonly output: Buffer[] = [];
    private readonly stderr: Buffer[] = [];
    private input = '';
    private ready = false;
    /** The child's memory before it has seen the snippet. */
    private memoryAtRest: number | undefined;
    private outputBytes = 0;
    private missedReads = 0;
    private settled = false;

    constructor(entryPath: string, nodePath: string) {
        const entry = realpathSync(entryPath);
        const flags = childFlags(entry);
        this.workingDirectory = realpathSync(
            mkdtempSync(join(tmpdir(), 'stitch-sandbox-')),
        );
        guardParent();
        try {
            this.child = spawn(
                '/bin/sh',
                ['-c', START_SCRIPT, nodePath, ...flags, entry],
                {
                    cwd: this.workingDirectory,
                    env: {},
                    stdio: ['pipe', 'ignore', 'pipe', 'pipe'],
                },
            );
        } catch (e) {
            this.removeWorkingDirectory();
            throw e;
        }
        alive.add(this);

        this.child.on('error', (e) => {
            this.fail(e);
            this.cleanUp();
        });
        this.child.on('close', (code, signal) => {
            this.fail(this.endedEarly(code, signal));
            this.cleanUp();
        });
        // The child can be gone before it has read its input.
        this.child.stdin?.on('error', () => {});
        const result = this.child.stdio[RESULT_FD] as Readable;
        result.on('data', (chunk: Buffer) => {
            if (!this.count(chunk)) return;
            this.output.push(chunk);
            if (!chunk.includes('\n')) return;
            if (this.ready) this.deliver();
            else this.start();
        });
        this.child.stderr?.on('data', (chunk: Buffer) => {
            if (this.count(chunk)) this.stderr.push(chunk);
        });
    }

    postMessage(message: unknown): void {
        // Sent by `start()`, once the child is loaded and measured.
        this.input = JSON.stringify(message);
    }

    terminate(): void {
        this.settled = true;
        clearTimeout(this.memoryTimer);
        this.child.kill('SIGKILL');
        this.removeWorkingDirectory();
    }

    /** Count output against the limit; false once the run is over. */
    private count(chunk: Buffer): boolean {
        if (this.settled) return false;
        this.outputBytes += chunk.length;
        if (this.outputBytes <= SANDBOX_OUTPUT_LIMIT_BYTES) return true;
        this.fail(
            namedError(
                'OutputLimit',
                `Snippet wrote more than ${SANDBOX_OUTPUT_LIMIT_BYTES} bytes of output and was terminated.`,
            ),
        );
        return false;
    }

    /** The child is loaded: measure it at rest, then hand it the snippet. */
    private start(): void {
        const line = Buffer.concat(this.output.splice(0)).toString('utf8');
        if (line !== READY_LINE) {
            this.fail(
                new Error('the snippet process did not start as expected'),
            );
            return;
        }
        this.ready = true;
        void this.measureAtRest().then(() => {
            if (this.settled) return;
            this.child.stdin?.end(this.input);
            this.scheduleMemoryCheck();
        });
    }

    /** Ends with the measure taken, or with the run failed for lack of one. */
    private async measureAtRest(): Promise<void> {
        while (!this.settled && this.memoryAtRest === undefined)
            await this.checkMemory();
    }

    /** One read at a time: the next one starts after this one has answered. */
    private scheduleMemoryCheck(): void {
        this.memoryTimer = setTimeout(() => {
            void this.checkMemory().then(() => {
                if (!this.settled) this.scheduleMemoryCheck();
            });
        }, MEMORY_POLL_MS);
    }

    private async checkMemory(): Promise<void> {
        const { pid } = this.child;
        if (pid === undefined) return;
        const now = await memoryMb(pid);
        if (this.settled) return;
        if (now === undefined) {
            // One miss is a process that has just ended; more is no limit at all.
            this.missedReads += 1;
            if (this.missedReads >= 5) {
                this.fail(
                    namedError(
                        'SandboxUnavailable',
                        'the memory use of the snippet process cannot be read, so its limit cannot be enforced',
                    ),
                );
            }
            return;
        }
        this.missedReads = 0;
        this.memoryAtRest ??= now;
        if (now - this.memoryAtRest > SANDBOX_MEMORY_LIMIT_MB) {
            this.fail(
                namedError(
                    'MemoryLimit',
                    `Snippet used more than ${SANDBOX_MEMORY_LIMIT_MB} MB of memory and was terminated.`,
                ),
            );
        }
    }

    private deliver(): void {
        const [line = ''] = Buffer.concat(this.output)
            .toString('utf8')
            .split('\n', 1);
        let data: unknown;
        try {
            data = decodeResult(line);
        } catch (e) {
            this.fail(e);
            return;
        }
        this.settled = true;
        this.onmessage?.({ data });
    }

    private endedEarly(code: number | null, signal: string | null): Error {
        const said = Buffer.concat(this.stderr)
            .toString('utf8', 0, STDERR_QUOTE_BYTES)
            .trim();
        if (!this.ready && code === BAD_OPTION_EXIT_CODE) {
            return namedError(
                'SandboxUnavailable',
                `Node ${process.version} does not support an option that the Node sandbox needs: ${said}`,
            );
        }
        if (said.includes('JavaScript heap out of memory')) {
            return namedError(
                'MemoryLimit',
                `Snippet used more than its ${HEAP_LIMIT_MB} MB heap and was terminated.`,
            );
        }
        return namedError(
            'ProcessEnded',
            `The snippet process ended before it returned a result (${
                signal ?? `exit code ${code}`
            }).${said ? `\n${said}` : ''}`,
        );
    }

    /** Report the run's one failure. The runner then calls `terminate()`. */
    private fail(err: unknown): void {
        if (this.settled) return;
        this.settled = true;
        this.onerror?.(err);
    }

    private cleanUp(): void {
        clearTimeout(this.memoryTimer);
        alive.delete(this);
        this.removeWorkingDirectory();
    }

    private removeWorkingDirectory(): void {
        try {
            rmSync(this.workingDirectory, { recursive: true, force: true });
        } catch {
            /* the system clears its temporary directory */
        }
    }
}

/**
 * Build the Node runner. `entry` is the built child bundle; it defaults to the
 * one beside this module's own bundle. `nodePath` is the Node that runs it.
 */
export function makeNodeRunner(
    entry: string = NODE_WORKER_PATH,
    nodePath: string = process.execPath,
): CodeRunner {
    return makeBrowserWorkerRunner({
        // The child transpiles, so that a slow parse is under the limits as well.
        transpileFn: (code) => Promise.resolve({ js: code }),
        // A fresh process per run: nothing carries over from one to the next.
        workerFactory: () => new ProcessWorker(entry, nodePath),
        defaultTimeoutMs: SANDBOX_DEFAULT_TIMEOUT_MS,
    });
}

const runner: CodeRunner = makeNodeRunner();

export interface RunInSandboxOptions {
    /** Hard time limit in ms, at most `MAX_TIMEOUT_MS`; the child is killed past it. */
    timeoutMs?: number;
    /** Cooperative cancellation. */
    signal?: AbortSignal;
}

/**
 * Transpile + run `code` in a child process against the sim. Read the file header
 * for what that does and does not contain. Never rejects for snippet errors —
 * those land in `RunResult.error` (the CodeRunner contract); only an
 * unrecoverable harness bug rejects.
 */
export function runInSandbox(
    code: string,
    opts: RunInSandboxOptions = {},
): Promise<RunResult> {
    const req: RunRequest = { code };
    if (opts.timeoutMs !== undefined) req.timeoutMs = opts.timeoutMs;
    if (opts.signal !== undefined) req.signal = opts.signal;
    return runner.run(req);
}

/** Kill the snippet that is running, if there is one. */
export function disposeSandbox(): void {
    runner.dispose?.();
}
