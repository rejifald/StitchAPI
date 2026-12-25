/**
 * Build-time placeholder type shims — until deps are installed.
 * These are minimal stubs so `tsc --noEmit` passes in the worktree
 * without `npm install`.  Remove once the real packages are installed
 * (their own `.d.ts` files will take precedence via skipLibCheck).
 */

declare module 'sucrase' {
    export interface Options {
        transforms: Array<'typescript' | 'jsx' | 'imports' | 'flow'>;
        [key: string]: unknown;
    }
    export interface TransformResult {
        code: string;
    }
    export function transform(code: string, options: Options): TransformResult;
}

declare module '@babel/standalone' {
    export interface TransformOptions {
        presets?: string[];
        filename?: string;
        [key: string]: unknown;
    }
    export interface TransformResult {
        code: string | null | undefined;
    }
    export function transform(
        code: string,
        options: TransformOptions,
    ): TransformResult;
}

// Sucrase's own parser, which module-imports.ts reads the token list of. The
// package ships types for its main entry only.
declare module 'sucrase/dist/esm/parser/index.js' {
    export interface SucraseToken {
        type: number;
        start: number;
        end: number;
    }
    export function parse(
        input: string,
        isJSXEnabled: boolean,
        isTypeScriptEnabled: boolean,
        isFlowEnabled: boolean,
    ): { tokens: SucraseToken[] };
}

declare module 'sucrase/dist/esm/parser/tokenizer/types.js' {
    export const TokenType: Record<
        '_import' | '_export' | 'regexp' | 'string' | 'template' | 'eof',
        number
    >;
}

// Node.js `process` — present in tsx/ts-node; shim so tsc accepts the test file.
declare const process: {
    exit(code?: number): never;
};
