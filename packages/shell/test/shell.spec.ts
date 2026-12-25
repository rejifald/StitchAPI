// @stitchapi/shell — the security model is the load-bearing part, so the suite proves it: a call
// adds only what the author bounded, argv arrives as literal arguments (no shell interprets metacharacters), the env is
// fail-closed (no process.env leak), a non-zero exit is a StitchError, and the resilience chain
// (timeout) wraps the subprocess. The node binary itself is the controlled subprocess.
import { shell } from '../src/index';

import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Adapter, memoryStore } from 'stitchapi';

const NODE = process.execPath; // an absolute path — no PATH needed to resolve it

// Most cases below hand node a script at call time, so they declare what a call may pass.
const anyArgs = { body: () => true };

// Prints the arguments that follow the script.
const PRINT_ARGV =
    'process.stdout.write(JSON.stringify(process.argv.slice(1)))';

// A perfectly valid transport, used only to prove the `adapter` KEY is rejected — the value is
// never the problem, and it is never called, because this surface replaces the transport.
const unusedAdapter: Adapter = () =>
    Promise.reject(new Error('the shell surface must never reach an adapter'));

test('runs a static command; stdout is the result (text mode)', async () => {
    const echo = shell(NODE, { input: anyArgs });
    await expect(
        echo({ body: ['-e', 'process.stdout.write("hello")'] }),
    ).resolves.toBe('hello');
});

test('the envelope form shell({ command }) is the same surface', async () => {
    const echo = shell({ command: NODE, input: anyArgs });
    await expect(
        echo({ body: ['-e', 'process.stdout.write("hello")'] }),
    ).resolves.toBe('hello');
});

test('decode: "json" parses stdout', async () => {
    const j = shell<{ a: number }>(NODE, {
        decode: 'json',
        input: anyArgs,
    });
    await expect(
        j({ body: ['-e', 'process.stdout.write(JSON.stringify({a:1}))'] }),
    ).resolves.toEqual({ a: 1 });
});

test('argv elements are literal — shell metacharacters are inert (there is no shell)', async () => {
    const dump = shell<string[]>(NODE, {
        decode: 'json',
        input: anyArgs,
    });
    const evil = '; rm -rf / `whoami` $HOME && echo pwned';
    const out = await dump({
        body: [
            '-e',
            'process.stdout.write(JSON.stringify(process.argv))',
            evil,
        ],
    });
    // The whole metacharacter blob arrives as ONE intact argv element — never split, expanded, or
    // interpreted: there is no shell between the call and the program.
    expect(out).toContain(evil);
    expect(out.filter((a) => a === evil)).toHaveLength(1);
});

test('fail-closed env: process.env does NOT leak into the subprocess', async () => {
    process.env['SHELL_SECRET_LEAK'] = 'nope';
    try {
        const dumpEnv = shell<Record<string, string>>(NODE, {
            decode: 'json',
            input: anyArgs,
        });
        const out = await dumpEnv({
            body: ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
        });
        expect(out['SHELL_SECRET_LEAK']).toBeUndefined();
    } finally {
        delete process.env['SHELL_SECRET_LEAK'];
    }
});

test('explicit env IS passed to the subprocess', async () => {
    const dumpEnv = shell<Record<string, string>>({
        command: NODE,
        decode: 'json',
        env: { FOO: 'bar' },
        input: anyArgs,
    });
    const out = await dumpEnv({
        body: ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
    });
    expect(out['FOO']).toBe('bar');
});

test('a non-zero exit surfaces as a StitchError carrying the exit code + stderr', async () => {
    const fail = shell(NODE, { input: anyArgs });
    await expect(
        fail({
            body: ['-e', 'process.stderr.write("boom"); process.exit(3)'],
        }),
    ).rejects.toMatchObject({
        status: 500,
        body: { exitCode: 3, stderr: 'boom' },
    });
});

test('arguments must be a string[] — a non-array body is rejected', async () => {
    const x = shell(NODE, { input: anyArgs });
    await expect(x({ body: { not: 'an array' } })).rejects.toThrow(
        /string\[\]/,
    );
});

test('the resilience chain wraps the subprocess — a per-attempt timeout aborts it', async () => {
    const slow = shell(NODE, {
        timeout: { each: 50 },
        input: anyArgs,
    });
    await expect(
        slow({ body: ['-e', 'setTimeout(() => {}, 5000)'] }),
    ).rejects.toBeTruthy();
});

test('a spawn failure (missing binary) rejects as a transport error — NOT a 500 exit response', async () => {
    // ENOENT carries a STRING `code`, so `runCommand` rejects (transport error) rather than
    // resolving to a status-500 "response" the way a non-zero EXIT (numeric code) does — the
    // resilience chain then sees a real transport failure (retryable/abortable), not a result.
    const missing = shell('/no/such/binary-xyz-stitchapi');
    await expect(missing({ body: [] })).rejects.toThrow(/ENOENT/);
});

test('cwd sets the subprocess working directory', async () => {
    const dir = realpathSync(tmpdir());
    const pwd = shell(NODE, { cwd: dir, input: anyArgs });
    const out = await pwd({
        body: ['-e', 'process.stdout.write(process.cwd())'],
    });
    // realpath both sides so a symlinked temp dir (/var → /private/var) compares equal.
    expect(realpathSync(out)).toBe(dir);
});

test('decode: "json" falls back to the raw text when stdout is not valid JSON', async () => {
    const j = shell<unknown>(NODE, {
        decode: 'json',
        input: anyArgs,
    });
    await expect(
        j({ body: ['-e', 'process.stdout.write("not json")'] }),
    ).resolves.toBe('not json');
});

test('exceeding the buffer cap rejects as a transport error (not a 500 response)', async () => {
    const tiny = shell(NODE, { buffer: 4, input: anyArgs });
    await expect(
        tiny({ body: ['-e', 'process.stdout.write("x".repeat(100))'] }),
    ).rejects.toThrow(/maxBuffer/i);
});

test('the buffer scalar also takes a size token, and the token really caps at runtime', async () => {
    // A widened TYPE is not a widened runtime, so this asserts the bound, not the signature.
    // `'1kb'` must resolve to 1024 bytes: 4 KB of stdout is over a parsed `'1kb'` but far under
    // the 10 MiB default, so a rejection here can ONLY mean the token was honoured (an ignored
    // token would fall back to the default and resolve).
    const tiny = shell(NODE, { buffer: '1kb', input: anyArgs });
    await expect(
        tiny({ body: ['-e', 'process.stdout.write("x".repeat(4096))'] }),
    ).rejects.toThrow(/maxBuffer/i);

    // Under the parsed cap, the same surface still works.
    await expect(
        tiny({ body: ['-e', 'process.stdout.write("x".repeat(100))'] }),
    ).resolves.toBe('x'.repeat(100));
});

test('the envelope form `buffer: { max }` binds the same runtime cap as the shorthand', async () => {
    // The shorthand is only real if it folds to the envelope: same 4 KB write, same rejection,
    // and the same resolve under the cap — proved on the spelled-out form, not just the scalar.
    const tiny = shell(NODE, { buffer: { max: '1kb' }, input: anyArgs });
    await expect(
        tiny({ body: ['-e', 'process.stdout.write("x".repeat(4096))'] }),
    ).rejects.toThrow(/maxBuffer/i);
    await expect(
        tiny({ body: ['-e', 'process.stdout.write("x".repeat(100))'] }),
    ).resolves.toBe('x'.repeat(100));

    // …and a raw byte count reads the same way through the envelope.
    const four = shell(NODE, { buffer: { max: 4 }, input: anyArgs });
    await expect(
        four({ body: ['-e', 'process.stdout.write("x".repeat(100))'] }),
    ).rejects.toThrow(/maxBuffer/i);
});

test('an unparseable size token lands on the default cap, not on 0/NaN', async () => {
    // `size.parse('one gigabyte')` → undefined → the 10 MiB default. A `NaN`/`0` cap would
    // reject even this two-byte write; resolving proves the fallback is the real default.
    const bad = shell(NODE, {
        buffer: 'one gigabyte',
        input: anyArgs,
    });
    await expect(
        bad({ body: ['-e', 'process.stdout.write("ok")'] }),
    ).resolves.toBe('ok');
    // Same through the envelope — the fallback lives in the fold, not in the scalar branch.
    const alsoBad = shell(NODE, {
        buffer: { max: 'one gigabyte' },
        input: anyArgs,
    });
    await expect(
        alsoBad({ body: ['-e', 'process.stdout.write("ok")'] }),
    ).resolves.toBe('ok');
});

test('old spellings are DELETED and the empty bags are rejected (compile-time)', () => {
    // @ts-expect-error — `maxBuffer` was renamed to the `buffer` envelope (no alias)
    void shell({ command: NODE, maxBuffer: 4 });
    // @ts-expect-error — the HTTP-shaped slot is off this surface; the shell's word is `decode`
    void shell(NODE, { responseType: 'json' });
    // The same slot in its CURRENT spelling: `responseType` moved into the `wire` envelope, and
    // the whole envelope is off this surface — so the rejection has to follow it there, not just
    // guard the retired flat name above.
    // @ts-expect-error — `wire` is the HTTP wire format; a subprocess has none of it
    void shell(NODE, { wire: { response: 'json' } });
    // @ts-expect-error — a subprocess yields text or JSON, nothing else
    void shell(NODE, { decode: 'blob' });
    // The surface carries `execute`, and the engine runs `cfg.kind.execute ?? adapter` — so a
    // transport passed here is NEVER called, not even as a fallback. It used to type-check and
    // sit silently unused (CONTRACT.md P24: inert config must not type-check). `unusedAdapter` is
    // a well-formed `Adapter`, so these are rejected for being the wrong KEY, not a bad value.
    // @ts-expect-error — `adapter` is off this surface; `execute` replaces the transport
    void shell(NODE, { adapter: unusedAdapter });
    // @ts-expect-error — and through the envelope form too, not just the positional bag
    void shell({ command: NODE, adapter: unusedAdapter });
    // @ts-expect-error — the buffer envelope must set a field (P20): pass a scalar or omit it
    void shell(NODE, { buffer: {} });
    // @ts-expect-error — `{}` is not a valid options bag (CONTRACT.md P20): omit it instead
    void shell(NODE, {});
    expect(true).toBe(true);
});

describe('what a call may add to the command line', () => {
    const fixed = ['-e', PRINT_ARGV, '--', 'fixed'];

    test('no `args`, no schema: a call with no body, or [], runs the command', async () => {
        // `env` is empty, so the command is named by its absolute path.
        const noop = shell('/usr/bin/true');
        await expect(noop()).resolves.toBe('');
        await expect(noop({ body: [] })).resolves.toBe('');
    });

    test('no `args`, no schema: any argument is refused before a process starts', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'shell-'));
        const marker = join(dir, 'ran');
        const node = shell(NODE, { retry: 3 });
        const events: string[] = [];
        for await (const ev of node.stream({
            body: [
                '-e',
                `require("fs").writeFileSync(${JSON.stringify(marker)}, "")`,
            ],
        }))
            events.push(ev.type);
        expect(events).not.toContain('retry');
        expect(events).toContain('error');
        expect(existsSync(marker)).toBe(false);
        await expect(node({ body: ['script.js'] })).rejects.toThrow(
            /`args`.*`input: \{ body: schema \}`/,
        );
        rmSync(dir, { recursive: true, force: true });
    });

    test('`args` come first and the call adds operands', async () => {
        const run = shell<string[]>(NODE, { args: fixed, decode: 'json' });
        await expect(run()).resolves.toEqual(['fixed']);
        await expect(run({ body: ['a', 'b c'] })).resolves.toEqual([
            'fixed',
            'a',
            'b c',
        ]);
    });

    test('`args` without a schema: an element that starts with "-" is refused', async () => {
        const run = shell(NODE, { args: fixed });
        for (const element of ['-x', '--long=1', '-', '--']) {
            await expect(run({ body: ['ok', element] })).rejects.toThrow(
                /may not start with "-"/,
            );
        }
    });

    test("changing the caller's array later changes nothing", async () => {
        const args = [...fixed];
        const run = shell<string[]>(NODE, { args, decode: 'json' });
        args.push('added');
        await expect(run()).resolves.toEqual(['fixed']);
    });

    test('an `input.body` schema decides, options included, and its parsed value is used', async () => {
        const run = shell<string[]>(NODE, {
            args: fixed,
            decode: 'json',
            input: {
                // A transforming (Standard Schema) validator: what it returns is what runs.
                body: {
                    '~standard': {
                        version: 1,
                        vendor: 'test',
                        validate: (v: unknown) => ({
                            value: (v as string[]).map((a) => `--${a}`),
                        }),
                    },
                },
            },
        });
        await expect(run({ body: ['short'] })).resolves.toEqual([
            'fixed',
            '--short',
        ]);
    });

    test('a schema declared in a fragment counts', async () => {
        const run = shell(NODE, { extends: [{ input: anyArgs }] });
        await expect(
            run({ body: ['-e', 'process.stdout.write("ok")'] }),
        ).resolves.toBe('ok');
    });

    test('a schema on another slot does not bound the body', async () => {
        const run = shell(NODE, { input: { query: () => true } });
        await expect(run({ body: ['x'] })).rejects.toThrow(/`args`/);
    });
});

describe('the subprocess, its errors and its cache key', () => {
    const run = <T = string>(script: string, options: object = {}) =>
        shell<T>({
            command: NODE,
            args: ['-e', script, '--'],
            ...options,
        });
    const failure = (p: PromiseLike<unknown>): Promise<Error> =>
        Promise.resolve(p).then(
            () => new Error('resolved'),
            (e: unknown) => e as Error,
        );
    // Everything a sink or a caller could read off an error, cause chain included.
    const readable = (e: unknown): string =>
        e instanceof Error
            ? [e.message, JSON.stringify(e), readable(e.cause)].join(' ')
            : '';

    test('stdin is closed: a program that reads it to the end finishes', async () => {
        const reads = run(
            'process.stdin.resume(); process.stdin.on("end", () => process.stdout.write("eof"))',
            { timeout: { each: 4000 } },
        );
        await expect(reads()).resolves.toBe('eof');
    });

    test('a death by signal names the command and the signal, not argv or stderr', async () => {
        const dies = run(
            'process.stderr.write("from-stderr"); process.kill(process.pid, "SIGKILL")',
        );
        const error = await failure(dies({ body: ['argument-value'] }));
        expect(error.message).toContain(
            `${NODE} was terminated by signal SIGKILL`,
        );
        expect(readable(error)).not.toMatch(/argument-value|from-stderr/);
    });

    test('an argument the runtime rejects is not quoted back', async () => {
        const error = await failure(
            run('')({ body: ['argument-value\u0000'] }),
        );
        expect(error.message).toContain('ERR_INVALID_ARG_VALUE');
        expect(readable(error)).not.toContain('argument-value');
    });

    test('a spawn failure carries no argv either', async () => {
        const missing = shell('/no/such/binary-xyz-stitchapi', {
            args: ['fixed-value'],
        });
        const error = await failure(missing({ body: ['argument-value'] }));
        expect(error.message).toContain('ENOENT');
        expect(readable(error)).not.toMatch(/argument-value|fixed-value/);
    });

    test('a shared store keeps `env` and `cwd` apart, and writes neither value', async () => {
        const store = memoryStore();
        const keys: string[] = [];
        const spy = {
            ...store,
            set: (...a: Parameters<typeof store.set>) => {
                keys.push(a[0]);
                return store.set(...a);
            },
        };
        const script = 'process.stdout.write(process.env.T + process.cwd())';
        const make = (env: string, cwd: string) =>
            run(script, {
                env: { T: env },
                cwd,
                cache: '1m',
                store: spy,
            });
        const dir = realpathSync(tmpdir());
        const root = realpathSync('/');
        await expect(make('tenant-a', dir)()).resolves.toBe('tenant-a' + dir);
        await expect(make('tenant-b', dir)()).resolves.toBe('tenant-b' + dir);
        await expect(make('tenant-a', root)()).resolves.toBe('tenant-a' + root);
        expect(keys.join()).not.toContain('tenant-');
    });

    test('the same `cwd` and `env` still share an entry', async () => {
        const store = memoryStore();
        const make = () =>
            run('process.stdout.write(String(process.hrtime.bigint()))', {
                env: { T: 'x' },
                cache: '1m',
                store,
            });
        const first = await make()();
        await expect(make()()).resolves.toBe(first);
    });

    test('`cache.keyOf` beside `env` is refused', async () => {
        const stitched = run('', {
            env: { T: 'x' },
            cache: { ttl: '1m', keyOf: () => 'same' },
        });
        await expect(stitched()).rejects.toThrow(/keyOf/);
    });
});
