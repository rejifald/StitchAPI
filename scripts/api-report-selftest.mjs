#!/usr/bin/env node
// Self-test for the API-report gate (#854) — run by `pnpm api:check` after the gate itself.
//
// The gate is a text classifier over generated reports, and a classifier that is wrong in the quiet
// direction passes everything. So this builds a miniature repository in a temp dir (two published
// packages with hand-written `lib/*.d.mts`, a P26 member table, a CHANGELOG and a git history),
// proves the gate is green on it, then applies one MUTATION at a time and asserts the verdict: a
// removal or a narrowing on a stable surface goes red until declared, an addition or a change on an
// experimental surface stays green. It drives the real script as a child process
// (`API_REPORT_ROOT` points it at the fixture), so what is tested is exactly what CI runs.
import { spawnSync } from 'node:child_process';
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'api-report.mjs');

const STABLE_DTS = `/** The store a consumer implements. */
interface Store {
    get(key: string): Promise<string | undefined>;
    /** Writes. */
    set(key: string, value: string): Promise<void>;
}
type Mode = 'a' | 'b' | 'c';
interface Hidden {
    depth: number;
    label: string;
}
/** @experimental */
interface Trial {
    one: string;
    two: string;
}
declare function open(mode: Mode): Store;
declare const hidden: Hidden;

export { type Mode, type Store, type Trial, hidden, open };
`;

const EXP_DTS = `/** @experimental */
interface Exp {
    a: string;
    b: string;
}
/** @experimental */
declare function exp(): Exp;

export { type Exp, exp };
`;

const CONTRACT = `# Contract

<!-- R12 members: fixture -->

| Surface | Since | Why |
| --- | --- | --- |
| \`@fx/exp\` | 1.0.0 | fixture |

<!-- /R12 members -->
`;

const CHANGELOG = `# Changelog

## [Unreleased]

## [0.0.1] — 2026-01-01

- First.
`;

const pkg = (name) =>
    JSON.stringify({
        name,
        version: '1.0.0',
        exports: {
            '.': {
                import: {
                    types: './lib/index.d.mts',
                    default: './lib/index.mjs',
                },
            },
        },
    });

const root = mkdtempSync(join(tmpdir(), 'api-report-selftest-'));
const put = (rel, text) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
};
const read = (rel) => readFileSync(join(root, rel), 'utf8');
// Git exports GIT_DIR, GIT_INDEX_FILE and friends to the hooks it runs (this self-test runs from the
// pre-push hook), and every git child inherits them — so without this, the fixture's `git init` and
// `git add` would act on the repository being pushed, not on the fixture. Strip them for every child.
const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
);
const git = (...args) => {
    const r = spawnSync(
        'git',
        [
            '-c',
            'user.name=fixture',
            '-c',
            'user.email=fixture@example.invalid',
            '-c',
            'commit.gpgsign=false',
            ...args,
        ],
        { cwd: root, env: cleanEnv, encoding: 'utf8' },
    );
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
};
const env = { ...cleanEnv, API_REPORT_ROOT: root };
delete env.CI;
delete env.API_REPORT_BASE;
const run = (...args) =>
    spawnSync(process.execPath, [SCRIPT, '--no-build', ...args], {
        cwd: root,
        env,
        encoding: 'utf8',
    });

put('packages/stable/package.json', pkg('@fx/stable'));
put('packages/stable/lib/index.d.mts', STABLE_DTS);
put('packages/exp/package.json', pkg('@fx/exp'));
put('packages/exp/lib/index.d.mts', EXP_DTS);
put('docs/CONTRACT.md', CONTRACT);
put('CHANGELOG.md', CHANGELOG);
git('init', '-q', '-b', 'main');
if (run('--write').status !== 0) throw new Error('fixture: --write failed');
git('add', '-A');
git('commit', '-q', '-m', 'chore: base');
const BASE = git('rev-parse', 'HEAD');

let failures = 0;
const reset = () => {
    git('reset', '-q', '--hard', BASE);
    git('clean', '-qfd');
};
// Apply `mutate`, optionally regenerate and commit with `message`, then expect the check's verdict.
function scenario(
    title,
    { mutate, regenerate = true, message, expect, mention },
) {
    reset();
    mutate();
    if (regenerate) run('--write');
    if (message) {
        git('add', '-A');
        git('commit', '-q', '-m', message);
    }
    const r = run('--check', '--base', BASE);
    const out = r.stdout + r.stderr;
    const ok =
        (expect === 'pass' ? r.status === 0 : r.status !== 0) &&
        (!mention || out.includes(mention));
    if (!ok) {
        failures++;
        console.error(
            `✗ ${title}: expected ${expect}${mention ? ` mentioning "${mention}"` : ''}, got exit ${r.status}\n${out}`,
        );
    } else {
        console.log(`✓ ${title}`);
    }
}
const edit = (rel, from, to) => () => {
    const text = read(rel);
    if (!text.includes(from))
        throw new Error(`fixture edit: "${from}" not in ${rel}`);
    put(rel, text.replace(from, to));
};
const STABLE = 'packages/stable/lib/index.d.mts';
const removeSet = edit(
    STABLE,
    '    /** Writes. */\n    set(key: string, value: string): Promise<void>;\n',
    '',
);

scenario('unchanged tree is green', {
    mutate: () => {},
    regenerate: false,
    expect: 'pass',
});
scenario('a stale report fails', {
    mutate: removeSet,
    regenerate: false,
    expect: 'fail',
    mention: 'stale:   packages/stable/api/index.api.md',
});
scenario('a missing report fails', {
    mutate: () => rmSync(join(root, 'packages/exp/api/index.api.md')),
    regenerate: false,
    expect: 'fail',
    mention: 'missing: packages/exp/api/index.api.md',
});
scenario('an orphaned report fails', {
    mutate: () => put('packages/stable/api/gone.api.md', '# gone\n'),
    regenerate: false,
    expect: 'fail',
    mention: 'orphan:  packages/stable/api/gone.api.md',
});
scenario(
    'a member removed from a consumer-implemented interface fails undeclared',
    {
        mutate: removeSet,
        message: 'feat: drop set',
        expect: 'fail',
        mention: 'Store › set(key: string, value: string): Promise<void>;',
    },
);
scenario('a `!:` commit alone is not enough', {
    mutate: removeSet,
    message: 'feat!: drop set',
    expect: 'fail',
    mention: 'BREAKING CHANGE** entry',
});
scenario('a `!:` commit plus a BREAKING CHANGE entry passes', {
    mutate: () => {
        removeSet();
        edit(
            'CHANGELOG.md',
            '## [Unreleased]\n',
            '## [Unreleased]\n\n### Removed\n\n- **BREAKING CHANGE: `Store.set` is gone.**\n',
        )();
    },
    message: 'feat!: drop set',
    expect: 'pass',
});
scenario('a BREAKING CHANGE entry in an older release does not count', {
    mutate: () => {
        removeSet();
        edit('CHANGELOG.md', '- First.', '- **BREAKING CHANGE: old.**')();
    },
    message: 'feat!: drop set',
    expect: 'fail',
});
scenario('an API-Compatible trailer passes, and is printed', {
    mutate: removeSet,
    message: 'feat: drop set\n\nAPI-Compatible: fixture says so',
    expect: 'pass',
    mention: 'fixture says so',
});
scenario('a narrowed union fails', {
    mutate: edit(
        STABLE,
        "type Mode = 'a' | 'b' | 'c';",
        "type Mode = 'a' | 'b';",
    ),
    message: 'feat: narrow',
    expect: 'fail',
    mention: "Mode | 'c'",
});
scenario('a widened union passes', {
    mutate: edit(
        STABLE,
        "type Mode = 'a' | 'b' | 'c';",
        "type Mode = 'a' | 'b' | 'c' | 'd';",
    ),
    message: 'feat: widen',
    expect: 'pass',
});
scenario('an optional member added passes', {
    mutate: edit(
        STABLE,
        '    get(key: string)',
        '    has?(key: string): Promise<boolean>;\n    get(key: string)',
    ),
    message: 'feat: add has',
    expect: 'pass',
});
scenario('a re-wrapped signature is not a loss', {
    mutate: edit(
        STABLE,
        'declare function open(mode: Mode): Store;',
        'declare function open(\n    mode: Mode,\n): Store;',
    ),
    message: 'style: wrap',
    expect: 'pass',
});
scenario('a field removed from a referenced, unexported type fails', {
    mutate: edit(STABLE, '    label: string;\n', ''),
    message: 'feat: drop label',
    expect: 'fail',
    mention: 'Hidden › label: string;',
});
scenario('an export removed fails', {
    mutate: edit(STABLE, ', open };', ' };'),
    message: 'feat: unexport open',
    expect: 'fail',
    mention: 'export `open` removed',
});
scenario('an @experimental declaration on a stable package changes freely', {
    mutate: edit(STABLE, '    two: string;\n', ''),
    message: 'feat: trial',
    expect: 'pass',
});
scenario('a P26 member package changes freely', {
    mutate: edit('packages/exp/lib/index.d.mts', '    b: string;\n', ''),
    message: 'feat: exp',
    expect: 'pass',
});
scenario('a report keeps @experimental and drops prose', {
    mutate: () => {},
    regenerate: false,
    expect: 'pass',
});
const report = read('packages/stable/api/index.api.md');
if (
    !report.includes('/** @experimental */\ninterface Trial') ||
    report.includes('Writes.')
) {
    failures++;
    console.error(
        `✗ report normalization: expected the @experimental marker kept and JSDoc prose dropped\n${report}`,
    );
}

rmSync(root, { recursive: true, force: true });
if (failures) {
    console.error(`\n✗ api-report self-test: ${failures} scenario(s) wrong.`);
    process.exit(1);
}
console.log(
    '\n✓ api-report self-test: every mutation got the expected verdict.',
);
