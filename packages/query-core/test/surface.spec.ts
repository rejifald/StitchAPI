// Public-surface pin for `@stitchapi/query-core`: the barrel's exports, listed exactly. An export
// added or removed in `src/index.ts` fails this test until it is acknowledged here.
//
// The binding-author surface. It does not re-export core's `Stitch` / `StitchEvent` / `StitchResult` (import them from `stitchapi`), and `StreamableResult` / `StitchCallResult` are not exported (a test fake derives its result type as `ReturnType<StitchLike<T>>`).
//
// The list is read from the barrel's SOURCE with the TypeScript parser, because type-only
// exports leave no trace at runtime; the runtime check below then confirms every value export
// is on the list (and that no `export *` smuggles names in).
import * as api from '../src';

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';

const EXPORTS = [
    'CreateStitchQueryOptions',
    'QueryInput',
    'QueryOutput',
    'StitchLike',
    'StitchQuery',
    'StitchQueryOptions',
    'StitchQueryResult',
    'StitchQueryStatus',
    'changeKey',
    'createStitchQuery',
    'stitchKey',
    'stitchQueryOptions',
] as const;

function exportedNamesOfBarrel(): string[] {
    const file = resolve(process.cwd(), 'src/index.ts');
    const source = ts.createSourceFile(
        file,
        readFileSync(file, 'utf8'),
        ts.ScriptTarget.Latest,
        true,
    );
    const names = new Set<string>();
    for (const statement of source.statements) {
        if (ts.isExportDeclaration(statement)) {
            const clause = statement.exportClause;
            if (clause && ts.isNamedExports(clause)) {
                for (const element of clause.elements)
                    names.add(element.name.text);
            } else {
                names.add('*');
            }
        } else if (
            ts.canHaveModifiers(statement) &&
            ts
                .getModifiers(statement)
                ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
        ) {
            if (ts.isVariableStatement(statement)) {
                for (const d of statement.declarationList.declarations) {
                    names.add(d.name.getText());
                }
            } else {
                const named = statement as { name?: ts.Identifier };
                if (named.name) names.add(named.name.text);
            }
        }
    }
    return [...names].sort();
}

describe('@stitchapi/query-core public surface', () => {
    test('the barrel exports exactly the acknowledged names', () => {
        expect(exportedNamesOfBarrel()).toEqual([...EXPORTS].sort());
    });

    test('every runtime export is on the list', () => {
        for (const key of Object.keys(api)) {
            expect(EXPORTS as readonly string[]).toContain(key);
        }
    });
});
