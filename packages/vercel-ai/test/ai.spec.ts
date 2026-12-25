// @stitchapi/vercel-ai behaviour, driven with fake stitches. No engine, no AI SDK — the
// tool object is structural, so we assert its shape and run its `execute`.
import { stitchExecute, stitchTool } from '../src';
import type { StitchLike } from '../src';

import type { RedactedStitchConfig } from 'stitchapi';
import { stubStitch } from 'stitchapi/testing';
import { describe, expect, test } from 'vitest';

function unaryStitch<T>(settle: (input: unknown) => Promise<T>): StitchLike<T> {
    return (input?: unknown): PromiseLike<T> => ({
        then: (onf, onr) => settle(input).then(onf, onr),
    });
}

// A fake schema object — the adapter passes it through opaquely.
const schema = { _schema: 'z.object({ id })' };

// --- stitchExecute ---------------------------------------------------------

describe('stitchExecute', () => {
    test('passes the args straight through as the stitch input by default', async () => {
        let seen: unknown;
        const stitch = unaryStitch(async (input) => {
            seen = input;
            return { ok: true };
        });
        const execute = stitchExecute(stitch);
        await expect(execute({ params: { id: '1' } })).resolves.toEqual({
            ok: true,
        });
        expect(seen).toEqual({ params: { id: '1' } });
    });

    test('toInput maps a model-friendly shape onto the stitch input', async () => {
        let seen: unknown;
        const stitch = unaryStitch(async (input) => {
            seen = input;
            return { ok: true };
        });
        const execute = stitchExecute(stitch, (args: { id: string }) => ({
            params: { id: args.id },
        }));
        await execute({ id: '7' });
        expect(seen).toEqual({ params: { id: '7' } });
    });

    test('a stitch failure rejects (for the SDK to surface)', async () => {
        const stitch = unaryStitch(async () => {
            throw new Error('upstream down');
        });
        await expect(stitchExecute(stitch)({})).rejects.toThrow(
            'upstream down',
        );
    });

    test('a `toInput` that throws rejects', async () => {
        const execute = stitchExecute(
            unaryStitch(async () => 1),
            () => {
                throw new Error('bad args');
            },
        );
        await expect(execute({})).rejects.toThrow('bad args');
    });
});

// A header of the call replaces a configured one, so the model only sets one the stitch declares.
describe('what a model may set on a real stitch', () => {
    const args = {
        params: { id: '1' },
        query: { page: 2 },
        body: { note: 'hi' },
        variables: { v: 1 },
        headers: { 'x-tenant': 'globex' },
        onProgress: 'yes',
        signal: {},
    };
    const { params, query, body, variables, headers } = args;
    const run = async (
        config: Partial<RedactedStitchConfig>,
        toInput?: () => unknown,
    ) => {
        const spy = stubStitch('ok', { config });
        const execute = stitchExecute(
            spy as unknown as StitchLike<unknown>,
            toInput as () => unknown,
        );
        await execute(args);
        return spy.calls()[0];
    };

    test('without a headers schema, a header is dropped', async () => {
        expect(await run({ path: '/x' })).toEqual({
            params,
            query,
            body,
            variables,
        });
    });

    test('with one, it goes through', async () => {
        const input = { headers: schema as never };
        expect(await run({ path: '/x', input })).toEqual({
            params,
            query,
            body,
            variables,
            headers,
        });
    });

    test('what `toInput` returns is passed on whole', async () => {
        const mapped = { headers: { 'x-request-id': 'r-1' } };
        expect(await run({ path: '/x' }, () => mapped)).toEqual(mapped);
    });
});

// --- stitchTool ------------------------------------------------------------

describe('stitchTool', () => {
    test('returns a tool object carrying both v4 (parameters) and v5 (inputSchema) keys', () => {
        const stitch = unaryStitch(async () => ({ name: 'Ada' }));
        const tool = stitchTool(stitch, {
            description: 'Fetch a user by id',
            inputSchema: schema,
            toInput: (args: { id: string }) => ({ params: { id: args.id } }),
        });

        expect(tool.description).toBe('Fetch a user by id');
        expect(tool.parameters).toBe(schema);
        expect(tool.inputSchema).toBe(schema);
        expect(typeof tool.execute).toBe('function');
    });

    test('the tool execute runs the stitch with the mapped input', async () => {
        let seen: unknown;
        const stitch = unaryStitch(async (input) => {
            seen = input;
            return { name: 'Ada' };
        });
        const tool = stitchTool(stitch, {
            inputSchema: schema,
            toInput: (args: { id: string }) => ({ params: { id: args.id } }),
        });
        await expect(tool.execute({ id: '7' })).resolves.toEqual({
            name: 'Ada',
        });
        expect(seen).toEqual({ params: { id: '7' } });
    });

    test('omitting description leaves it unset', () => {
        const tool = stitchTool(
            unaryStitch(async () => 1),
            {
                inputSchema: schema,
            },
        );
        expect('description' in tool).toBe(false);
    });

    // --- positional shorthand (P15): stitchTool(stitch, schema) -------------

    test('positional shorthand ≡ stitchTool(stitch, { inputSchema: schema })', async () => {
        let seen: unknown;
        const stitch = unaryStitch(async (input) => {
            seen = input;
            return { name: 'Ada' };
        });
        const tool = stitchTool(stitch, schema);

        expect(tool.parameters).toBe(schema);
        expect(tool.inputSchema).toBe(schema);
        expect('description' in tool).toBe(false);
        // The args ARE the stitch input — no toInput in the shorthand.
        await expect(tool.execute({ params: { id: '7' } })).resolves.toEqual({
            name: 'Ada',
        });
        expect(seen).toEqual({ params: { id: '7' } });
    });

    test('the two forms are told apart by the inputSchema key, not shape', () => {
        const stitch = unaryStitch(async () => 1);
        // A schema-like arg WITHOUT an inputSchema key is the schema itself —
        // even one carrying envelope-sounding keys like `description`.
        const schemaWithDescription: { description: string; type: string } = {
            description: 'a JSON-schema description field',
            type: 'object',
        };
        const positional = stitchTool(stitch, schemaWithDescription);
        expect(positional.inputSchema).toBe(schemaWithDescription);
        expect(positional.parameters).toBe(schemaWithDescription);
        expect('description' in positional).toBe(false);

        // An arg WITH an inputSchema key is the options envelope.
        const envelope = stitchTool(stitch, { inputSchema: schema });
        expect(envelope.inputSchema).toBe(schema);
    });
});
