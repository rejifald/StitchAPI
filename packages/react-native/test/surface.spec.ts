// Public-surface pin for `@stitchapi/react-native`: the barrel's exports, listed exactly. An export
// added or removed in `src/index.ts` fails this test until it is acknowledged here.
//
// The barrel is an explicit list, never `export *`: react's surface is named one symbol at a time, so a name added to `@stitchapi/react` does not silently become a react-native export.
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
    'AppActiveRefetchOptions',
    'AppStateLike',
    'AsyncStorageLike',
    'AsyncStorageStoreOptions',
    'EventSubscriptionLike',
    'NetInfoLike',
    'NetInfoStateLike',
    'QueryInput',
    'QueryOutput',
    'ReconnectRefetchOptions',
    'Refetchable',
    'RnStreamAdapterOptions',
    'RnStreamingXhr',
    'RnStreamingXhrCtor',
    'StitchLike',
    'StitchQueryOptions',
    'StitchQueryResult',
    'UseStitchOptions',
    'UseStitchResult',
    'asyncStorageStore',
    'onAppActive',
    'onReconnect',
    'rnStreamAdapter',
    'rnStreamingPolyfills',
    'stitchKey',
    'stitchQueryOptions',
    'useAppActiveRefetch',
    'useReconnectRefetch',
    'useStitch',
    'useStitchStream',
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

describe('@stitchapi/react-native public surface', () => {
    test('the barrel exports exactly the acknowledged names', () => {
        expect(exportedNamesOfBarrel()).toEqual([...EXPORTS].sort());
    });

    test('every runtime export is on the list', () => {
        for (const key of Object.keys(api)) {
            expect(EXPORTS as readonly string[]).toContain(key);
        }
    });

    test('has no `export *`', () => {
        expect(exportedNamesOfBarrel()).not.toContain('*');
    });
});
