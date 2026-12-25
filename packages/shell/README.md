# @stitchapi/shell

[![npm](https://img.shields.io/npm/v/@stitchapi/shell?color=2563EB&label=npm)](https://www.npmjs.com/package/@stitchapi/shell)

> **Experimental.** `@stitchapi/shell` ships in the 1.x line but may change shape or behaviour in a minor release, with each change and its migration listed in the changelog. [Stability](https://stitchapi.dev/docs/reference/stability) says what that means and how a surface graduates.

Run a **static local command** as a StitchAPI surface — so a subprocess gets the same `retry` /
`throttle` / `circuit` / `timeout` / `trace` treatment as an HTTP call, through the same engine
([ADR 0008](../../docs/adr/0008-non-http-surfaces-and-pipe.md)).

This is a **Node-only peer package**: core never imports it, so `node:child_process` never reaches a
browser bundle.

```ts
import { shell } from '@stitchapi/shell';

const gitStatus = shell('git', {
    args: ['status', '--porcelain'],
    env: { PATH: process.env.PATH! },
});

const changes = await gitStatus(); // stdout (string)
const inSrc = await gitStatus({ body: ['src'] }); // git status --porcelain src
```

## What a call may add to the command line

The command line is the fixed `args`, then the strings the call passes as `body`. How far the call
may add to it is for you to say:

| You declare             | The call may pass                                            |
| ----------------------- | ------------------------------------------------------------ |
| `input: { body }`       | whatever the schema accepts, options included (parsed value) |
| `args`, and no schema   | operands: an element that starts with `-` is refused         |
| neither (or `args: []`) | nothing: no `body`, or `[]`                                  |

A refused call fails with a `StitchError` whose `cause` is a `StitchConfigError`, before any process
starts, and `retry` does not repeat
it.

A schema decides alone, so make it name what it allows:

```ts
const gitLog = shell('git', {
    args: ['log', '--oneline'],
    env: { PATH: process.env.PATH! },
    input: {
        body: (v: unknown) =>
            Array.isArray(v) && v.every((a) => /^--max-count=\d+$/.test(a)),
    },
});

await gitLog({ body: ['--max-count=5'] });
```

## Security

- **Static executable.** `command` is bound at construction — `shell(command, …)` or
  `shell({ command, … })` — **never** taken from call input, exactly as a credential is bound at
  construction.
- **No shell.** Arguments are a `string[]` passed straight to `child_process.execFile`
  (`shell: true` is never set), and each element is one process argument, verbatim. `;` `|` `$()`
  backticks `*` `>` reach the program as plain text; nothing is interpolated.
- **The program still reads its arguments.** A program can act on its own options and subcommands,
  so bound what a call may add. If the program has a subcommand that runs other programs, fix the
  subcommand in `args`. An operand can still name any file, branch or host the program can reach:
  declare a schema where that matters.
- **Fail-closed env.** The subprocess inherits **no** `process.env` by default, so a secret in the
  parent environment cannot leak into a child. Pass exactly what's needed — including `PATH` for a
  bare command name, or use an absolute command path.

## Result

- Exit `0` → the value is `stdout` (a `string`; pass `decode: 'json'` to `JSON.parse` it).
- A non-zero exit → a `StitchError` (status `500`) whose `.body` is `{ exitCode, stdout, stderr }`
  (or accept it as a normal result with `verdict: { accept: … }`).
- A timeout / caller `AbortSignal` aborts the subprocess (it runs inside the resilience chain).
  There is **no time limit by default**: set `timeout` to bound a run.
- A command that could not run to an exit (killed by a signal, not found, over `buffer`, aborted)
  rejects with the command name and how it ended. The arguments and `stderr` are left out.
- The child's stdin is closed at once: a program that reads it sees end of input.
- With `cache`, the key tells `cwd` and `env` apart. `cache.keyOf` cannot be combined with either.

## Options

Two spellings: the positional shorthand `shell(command, options?)` names the required `command`, or
pass the full `ShellOptions` envelope `shell({ command, … })`. The options are the optional `args` /
`cwd` /
`env` / `decode` (`'text'` default, or `'json'`) / `buffer` (below), plus the usual `StitchConfig`
keys (`retry`, `throttle`, `timeout`, `circuit`, `trace`, …) — all applied by the engine around the
subprocess. The positional options bag must set at least one field — all-defaults is spelled by
omitting it, never `{}`.

Two `StitchConfig` keys are **not** inherited, because neither could do anything here: `wire` (the
HTTP wire format — a subprocess has none; stdout is read via `decode`) and `adapter` (this surface
runs the command _instead of_ a transport, so an adapter passed here would never be called). Both
are compile-time errors rather than silently ignored config.

`buffer` caps the buffered `stdout`/`stderr` (default 10 MiB; exceeding it fails the call). It is a
`ShellBufferOptions` envelope whose dominant field takes a byte count or a size token, and it
collapses to that scalar:

```ts
shell('git', { args: ['diff'], buffer: '4mb' }); // ≡ { buffer: { max: '4mb' } }
shell('git', { args: ['diff'], buffer: 4096 }); // ≡ { buffer: { max: 4096 } }
```

Tokens are powers of 1024 (`'1mb'` = 1 048 576), parsed by core's shared `size.parse`. An
unparseable token falls back to the default — never to "unbounded".

## Contributing

Issues and pull requests are welcome — see the [contributing guide](../../CONTRIBUTING.md) for local setup, the verify gate, and how to open a PR against `main`.
