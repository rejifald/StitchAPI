/**
 * R2 — the module-import pass that runs last in `transpile()`.
 *
 * The snippet runs as an `AsyncFunction` body: its identifiers resolve to the
 * scope names worker-entry injects, and there is no module loader (`require` is
 * `undefined`, SEC-31). This pass parses the type/JSX-erased JS and:
 *   1. rejects dynamic `import()` and `import.meta`,
 *   2. rewrites each static `import` to `const … = __stitchImport('<spec>')`, and
 *   3. strips `export` (a snippet returns its last value; exports never ran).
 * `__stitchImport` is the curated registry worker-entry binds into scope; only
 * its specifiers resolve, everything else throws.
 *
 * ─── Why it parses ──────────────────────────────────────────────────────────
 * Whether a `/` starts a regex, or where a template's `${…}` ends, depends on
 * the grammar, so a character scan can take code for text. The gate therefore
 * reads the token list of Sucrase's own parser, and fails closed: text that does
 * not parse, or that Sucrase and the engine would split into different tokens
 * ({@link assertSameTokens}), is an error, never `{ js }`. The rewritten text is
 * gated once more, because that is the text that runs.
 *
 * This is one layer. Code built from a string at run time (`Function('…')`)
 * never passes here: the browser tier relies on the Worker's CSP for that, the
 * Node tier on the child process (node-runner.ts).
 */
import type { SucraseToken } from 'sucrase/dist/esm/parser/index.js';

/** The scope-injected module registry a rebound import calls. */
const IMPORT_REGISTRY = '__stitchImport';

export type ParseTokens = (js: string) => Token[];

/** One parsed token: its kind, and where it sits in the source. */
export interface Token {
    /** `keyword` only where the word IS the keyword, not a property name. */
    kind: 'keyword' | 'regexp' | 'literal' | 'other';
    text: string;
    start: number;
    end: number;
}

/** A snippet that uses a module form the sandbox does not have. */
export class UnsupportedImportError extends Error {
    override name = 'UnsupportedImportError';
}

const DYNAMIC_IMPORT_MESSAGE =
    "Dynamic import() isn't available in the playground. " +
    "Everything from 'stitchapi' is already in scope; use a static " +
    "`import { … } from 'stitchapi'` (or 'zod') instead.";

/**
 * Load Sucrase's parser. Rejects when Sucrase cannot be loaded: without a parser
 * there is no gate, so there is no run either.
 */
export async function loadTokenParser(): Promise<ParseTokens> {
    const [{ parse }, { TokenType: tt }] = await Promise.all([
        import('sucrase/dist/esm/parser/index.js'),
        import('sucrase/dist/esm/parser/tokenizer/types.js'),
    ]);
    const kindOf = (token: SucraseToken): Token['kind'] => {
        if (token.type === tt._import || token.type === tt._export)
            return 'keyword';
        if (token.type === tt.regexp) return 'regexp';
        return token.type === tt.string || token.type === tt.template
            ? 'literal'
            : 'other';
    };
    // No JSX, no TypeScript, no Flow: this is the JS the engine will be given.
    return (js) =>
        parse(js, false, false, false)
            .tokens.filter((token) => token.type !== tt.eof)
            .map((token) => ({
                kind: kindOf(token),
                text: js.slice(token.start, token.end),
                start: token.start,
                end: token.end,
            }));
}

/** Apply the pass. Throws on anything it does not accept. */
export function rebindModuleImports(js: string, parse: ParseTokens): string {
    const tokens = parse(js);
    assertSameTokens(js, tokens);

    let out = '';
    let copied = 0;
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i]!;
        assertNotDynamic(tokens, i);
        if (token.kind !== 'keyword') continue;
        const statement =
            token.text === 'import'
                ? readImport(tokens, i)
                : readExport(tokens, i);
        out += js.slice(copied, token.start) + statement.code;
        copied = tokens[statement.last]!.end;
        i = statement.last;
    }
    out += js.slice(copied);

    // Gate the text that runs, not only the text it was made from.
    const final = parse(out);
    assertSameTokens(out, final);
    final.forEach((token, i) => {
        assertNotDynamic(final, i);
        if (token.kind === 'keyword')
            throw new UnsupportedImportError(
                `Unsupported \`${token.text}\` in a snippet.`,
            );
    });
    return out;
}

/**
 * Reject `import(…)` and `import.…` (`meta`, `defer(…)`, `source(…)`). An `import`
 * that Sucrase files under plain names counts as well, unless a dot or `#` before it
 * makes it a member. So a snippet cannot declare a method called `import`.
 */
function assertNotDynamic(tokens: Token[], i: number): void {
    const token = tokens[i]!;
    if (token.text !== 'import' || token.kind === 'literal') return;
    const next = tokens[i + 1]?.text;
    if (next !== '(' && next !== '.') return;
    if (
        token.kind === 'keyword' ||
        !['.', '?.', '#'].includes(tokens[i - 1]?.text ?? '')
    )
        throw new UnsupportedImportError(DYNAMIC_IMPORT_MESSAGE);
}

/** What may not follow `await` on its line; see {@link assertSameTokens}. */
const UNSURE_AFTER_AWAIT = ['{', '++', '--'];

/**
 * Reject the few spellings Sucrase reads differently from the engine, which runs
 * the text as a script body:
 *   - `<!--`, and `-->` at the start of a line, are comments in a script. Sucrase
 *     reads them as operators.
 *   - `await` is an ordinary name inside a function that is not async. Sucrase
 *     always reads the operator, so the two can disagree about what a line break,
 *     `/`, `{`, `++` or `--` after it means.
 */
function assertSameTokens(js: string, tokens: Token[]): void {
    tokens.forEach((token, i) => {
        const previous = tokens[i - 1];
        const startsLine = /[\n\r\u2028\u2029]/.test(
            js.slice(previous?.end ?? 0, token.start),
        );
        if (
            (token.text === '<' && js.startsWith('<!--', token.start)) ||
            (token.text === '--' &&
                js[token.end] === '>' &&
                (startsLine || !previous))
        ) {
            throw new SyntaxError(
                'HTML-style comments (`<!--`, `-->`) are not supported in a snippet.',
            );
        }
        if (
            previous?.text === 'await' &&
            (startsLine ||
                token.kind === 'regexp' ||
                UNSURE_AFTER_AWAIT.includes(token.text))
        ) {
            throw new SyntaxError(
                'A line break, a regular expression, `{`, `++` or `--` directly after ' +
                    '`await` is not supported in a snippet. Put the awaited value on ' +
                    'the same line, or in parentheses.',
            );
        }
    });
}

interface Statement {
    /** What replaces the statement. */
    code: string;
    /** Index of the statement's last token. */
    last: number;
}

/**
 * Turn a static import into `const` bindings that read from the registry, e.g.
 *   `{ a, b as c }`   → `const { a, b: c } = __stitchImport("m");`
 *   `* as ns`         → `const ns = __stitchImport("m");`
 *   `Def, { a }`      → `const Def = __stitchImport("m").default; const { a } = …`
 * The registry call has no side effect, so repeating it is fine, and an import
 * that binds nothing still makes the call, so an unknown module is reported.
 */
function readImport(tokens: Token[], start: number): Statement {
    let i = start + 1;
    const text = (at = i): string | undefined => tokens[at]?.text;
    const fail = (): never => {
        throw new UnsupportedImportError(
            'This form of `import` is not supported in a snippet. Use ' +
                "`import { … } from 'stitchapi'`.",
        );
    };

    let defaultName: string | undefined;
    let namespaceName: string | undefined;
    let named: string[] | undefined;

    if (!isString(tokens[i])) {
        if (text() !== '{' && text() !== '*') {
            defaultName = text();
            i += 1;
            if (text() === ',') i += 1;
        }
        if (text() === '*') {
            namespaceName = text(i + 2);
            i += 3;
        } else if (text() === '{') {
            named = [];
            i += 1;
            while (i < tokens.length && text() !== '}') {
                if (text(i + 1) === 'as') {
                    named.push(`${text()}: ${text(i + 2)}`);
                    i += 3;
                } else {
                    named.push(text() ?? '');
                    i += 1;
                }
                if (text() === ',') i += 1;
            }
            i += 1;
        }
        if (text() !== 'from') fail();
        i += 1;
    }
    const specifier = tokens[i];
    if (!specifier || !isString(specifier)) return fail();

    const call = `${IMPORT_REGISTRY}(${JSON.stringify(specifier.text.slice(1, -1))})`;
    const parts: string[] = [];
    if (named?.length) parts.push(`const { ${named.join(', ')} } = ${call};`);
    if (defaultName) parts.push(`const ${defaultName} = ${call}.default;`);
    if (namespaceName) parts.push(`const ${namespaceName} = ${call};`);
    return {
        code: parts.length ? parts.join(' ') : `${call};`,
        last: endOfModuleStatement(tokens, i),
    };
}

/** Drop `export`: the declaration stays, a re-export or an export list goes. */
function readExport(tokens: Token[], start: number): Statement {
    const next = tokens[start + 1]?.text;
    if (next === 'default') return { code: '', last: start + 1 };
    if (next !== '{' && next !== '*') return { code: '', last: start };

    let i = start + 1;
    if (next === '{') {
        while (i < tokens.length - 1 && tokens[i]!.text !== '}') i += 1;
        if (tokens[i + 1]?.text !== 'from') {
            return { code: '', last: skipSemicolon(tokens, i) };
        }
    }
    while (i < tokens.length - 1 && !isString(tokens[i])) i += 1;
    return { code: '', last: endOfModuleStatement(tokens, i) };
}

/** From the specifier: skip `with { … }` and one `;`. */
function endOfModuleStatement(tokens: Token[], specifier: number): number {
    let i = specifier;
    if (tokens[i + 1]?.text === 'with') {
        i += 2;
        while (i < tokens.length - 1 && tokens[i]!.text !== '}') i += 1;
    }
    return skipSemicolon(tokens, i);
}

function skipSemicolon(tokens: Token[], i: number): number {
    return tokens[i + 1]?.text === ';' ? i + 1 : i;
}

function isString(token: Token | undefined): boolean {
    return token?.kind === 'literal' && /^['"]/.test(token.text);
}
