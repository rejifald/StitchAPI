// What reaches the stitch from a tool call: the model's args, and the run's abort signal.
import { stitchExecute, stitchTool } from '../src';
import type { StitchLike } from '../src';

import { stitch } from 'stitchapi';
import type { AdapterRequest, StitchInput } from 'stitchapi';
import { describe, expect, test, vi } from 'vitest';

const url = 'https://api.example.test/users';

// The adapter passes a tool's schema through, so any object will do.
const toolSchema = { type: 'object' };

const roleHeaders = {
    '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate: (value: unknown) => ({
            value: value as { 'x-role': string },
        }),
    },
};

// An adapter that records each request and answers it.
function recorder() {
    const requests: AdapterRequest[] = [];
    const adapter = async (request: AdapterRequest) => {
        requests.push(request);
        return { status: 200, headers: {}, body: { ok: true } };
    };
    return { requests, adapter };
}

const args = { query: { page: 1 }, headers: { 'x-role': 'admin' } };

describe('headers in the args', () => {
    test('are dropped when the stitch declares no `input.headers`', async () => {
        const { requests, adapter } = recorder();
        const list = stitch({
            url,
            adapter,
            headers: { 'x-role': 'reader' },
        });
        await stitchTool(list, toolSchema).execute(args);
        expect(requests[0]?.headers).toMatchObject({ 'x-role': 'reader' });
        expect(requests[0]?.url).toContain('page=1');
        // The args object itself is left alone.
        expect(args.headers).toEqual({ 'x-role': 'admin' });
    });

    test('are sent when the stitch declares them', async () => {
        const { requests, adapter } = recorder();
        const list = stitch({
            url,
            adapter,
            input: { headers: roleHeaders },
        });
        await stitchTool(
            list as StitchLike<unknown, StitchInput>,
            toolSchema,
        ).execute(args);
        expect(requests[0]?.headers).toMatchObject({ 'x-role': 'admin' });
    });

    test('are sent when `toInput` sets them', async () => {
        const { requests, adapter } = recorder();
        const execute = stitchExecute(stitch({ url, adapter }), () => ({
            headers: { 'x-role': 'editor' },
        }));
        await execute({});
        expect(requests[0]?.headers).toMatchObject({ 'x-role': 'editor' });
    });
});

test('a `signal` or `onProgress` that JSON args hold is not one', async () => {
    const { requests, adapter } = recorder();
    const execute = stitchExecute(stitch({ url, adapter }));
    const json = { signal: {}, onProgress: 'x' } as unknown as StitchInput;
    await execute(json);
    await execute(json, { abortSignal: new AbortController().signal });
    expect(requests).toHaveLength(2);
});

describe('the abort signal of the run', () => {
    test('stops the request and its retries', async () => {
        const run = new AbortController();
        const adapter = vi.fn(
            async ({ signal }: AdapterRequest): Promise<never> =>
                new Promise((_resolve, reject) => {
                    signal?.addEventListener('abort', () => {
                        reject(signal.reason as Error);
                    });
                    run.abort(new Error('run aborted'));
                }),
        );
        const list = stitch({ url, adapter, retry: { attempts: 3 } });
        await expect(
            stitchTool(list, {
                inputSchema: toolSchema,
                result: '1kb',
            }).execute({}, { abortSignal: run.signal }),
        ).rejects.toThrow('run aborted');
        expect(adapter).toHaveBeenCalledTimes(1);
    });

    const inputs: (StitchInput | undefined)[] = [];
    const fake: StitchLike<number, StitchInput> = async (input) => {
        inputs.push(input);
        return 1;
    };

    test('is added to the mapped input, or to no input at all', async () => {
        inputs.length = 0;
        const { signal } = new AbortController();
        await stitchExecute(fake, () => ({ params: { id: 7 } }))(
            {},
            { abortSignal: signal },
        );
        await stitchExecute(fake)(undefined as never, { abortSignal: signal });
        expect(inputs).toEqual([{ params: { id: 7 }, signal }, { signal }]);
    });

    test('leaves the input as it was when there is none', async () => {
        inputs.length = 0;
        const execute = stitchExecute(fake);
        await execute({ params: { id: 7 } }, { toolCallId: 'c1' });
        await execute(undefined as never);
        expect(inputs).toEqual([{ params: { id: 7 } }, undefined]);
    });

    test.each(['own', 'run'] as const)(
        'works beside a signal that `toInput` set (%s aborts)',
        async (which) => {
            const signals = {
                own: new AbortController(),
                run: new AbortController(),
            };
            const waiting: StitchLike<number, StitchInput> = async (input) =>
                new Promise((_resolve, reject) => {
                    input?.signal?.addEventListener('abort', () => {
                        reject(input.signal?.reason as Error);
                    });
                });
            const call = stitchExecute(waiting, () => ({
                signal: signals.own.signal,
            }))({}, { abortSignal: signals.run.signal });
            signals[which].abort(new Error(which));
            await expect(call).rejects.toThrow(which);
        },
    );
});
