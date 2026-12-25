// #990: the opt-in size guard. A result over `result.max` never reaches the model.
import { stitchTool } from '../src';

// `'é'` is one UTF-16 code unit and two UTF-8 bytes: 10 bytes, 5 characters.
const TEXT = 'é'.repeat(5);

const run = (
    value: unknown,
    result: number | string | { max: number | string },
) =>
    stitchTool(() => Promise.resolve(value), {
        inputSchema: {},
        result,
    }).execute({});

test('over the limit, execute rejects with both sizes and none of the payload', async () => {
    await expect(run(TEXT, 9)).rejects.toThrow(
        new Error(
            'The call ran, but its result is 10 bytes, over the 9-byte limit, ' +
                'so none of it is returned: narrow the input (a filter, a page size, an id).',
        ),
    );
});

test.each([10, '10b', '1kb', { max: '1kb' }])(
    'at or under the limit (%j) the value resolves unchanged',
    async (limit) => {
        await expect(run(TEXT, limit)).resolves.toBe(TEXT);
    },
);

test('anything but a string is measured as JSON', async () => {
    const value = { a: TEXT }; // `{"a":"ééééé"}`: 18 bytes
    await expect(run(value, { max: 18 })).resolves.toBe(value);
    await expect(run(value, 17)).rejects.toThrow('18 bytes');
    await expect(run({ id: 1n }, '1kb')).resolves.toEqual({ id: 1n });
    await expect(run(undefined, 0)).resolves.toBeUndefined();
});

test('an unparseable limit throws rather than leaving the result unbounded', () => {
    expect(() => run(TEXT, '64k')).toThrow(TypeError);
});
