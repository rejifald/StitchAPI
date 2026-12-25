/**
 * stitch-sandbox — MCP server exposing the StitchAPI sandbox to agents (stdio).
 *
 * Tools: `run_stitch` (sim mode — registered stitches against the fake API) and
 * `list_stitches`. This process routes its `fetch` through the sandbox simulator.
 * With `--unsafe-snippets` there is also `run_in_sandbox`, which runs any snippet
 * it is given in a child process. That process has limits, no environment and no
 * access to files through Node, but it can reach the network and signal your other
 * processes (see `runtime/node-runner.ts`), so pass the flag only where you would
 * run the agent's code yourself.
 *
 * Usage:  node dist/mcp.mjs [--module <compiled-stitches.js>] [--unsafe-snippets]
 *   (default: a small demo registry of stitches against api.example.com)
 */
import {
    type StitchRegistry,
    collectStitches,
} from '../../../packages/core/src/registry';
import { createFetchShim } from '../../../packages/sandbox-sim/src/adapters/node';
import { allHandlers } from '../../../packages/sandbox-sim/src/handlers';
import { disposeSandbox } from '../runtime/node-runner';
import { runSandboxStdio } from './server';

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Sim-back ALL fetch in this process so run_stitch hits the fake API, not the net.
// The default fetch adapter binds `globalThis.fetch` when a stitch is CONSTRUCTED,
// so this must run before the default registry is built — hence the dynamic
// import of `./sandbox-stitches` inside main(), below.
(globalThis as { fetch?: unknown }).fetch = createFetchShim(allHandlers);

function flag(argv: string[], ...names: string[]): string | undefined {
    for (let i = 0; i < argv.length; i++) {
        if (names.includes(argv[i] ?? '')) return argv[i + 1];
    }
    return undefined;
}

async function main(): Promise<void> {
    // Imported dynamically so the default registry's stitches are constructed
    // AFTER the sim shim above (the default adapter captures fetch at build time).
    const { sandboxRegistry } = await import('./sandbox-stitches');
    let registry: StitchRegistry = sandboxRegistry;

    const modulePath = flag(process.argv.slice(2), '--module', '-m');
    if (modulePath) {
        const url = pathToFileURL(resolve(process.cwd(), modulePath)).href;
        registry = collectStitches(await import(url));
    }

    const unsafeSnippets = process.argv.includes('--unsafe-snippets');
    const handle = runSandboxStdio(registry, { unsafeSnippets });
    const names = Object.keys(registry);
    process.stderr.write(
        `stitch-sandbox: run_stitch (sim) + list_stitches over MCP (stdio); ` +
            `${names.length} stitch(es): ${names.join(', ')}\n` +
            (unsafeSnippets
                ? 'stitch-sandbox: run_in_sandbox is ON. It runs any code it is given ' +
                  'on this machine, and that code can reach the network and ' +
                  'signal your other processes.\n'
                : 'stitch-sandbox: run_in_sandbox is off (--unsafe-snippets registers it).\n'),
    );

    // A signal ends the server at once. The runner's `exit` hook takes a running
    // snippet with it.
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
        process.once(signal, () => process.exit(0));
    // At the end of its input the server still writes the replies it owes.
    await new Promise<void>((res) => {
        process.stdin.once('close', res);
    });
    handle.close();
    disposeSandbox();
}

void main();
