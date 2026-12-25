// How a redacted output is written, beside WHAT it leaves out (`redaction-every-output.spec.ts`):
// one line per event, bounded text, owner-only files, and the parts of a request that stay readable.
import {
    StitchError,
    createTrace,
    graphql,
    loggerSink,
    secrets,
    stitch,
} from '../src';
import type { Adapter, StitchEvent } from '../src';
import { consoleSink } from '../src/trace';
import { redactEventForTransport, traceView } from '../src/trace-view';
import { oneLine, scrubText } from '../src/util';

import {
    chmodSync,
    existsSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';

const dir = mkdtempSync(join(tmpdir(), 'stitch-shape-'));
afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
    vi.restoreAllMocks();
});

const answer =
    (body: unknown, status = 200): Adapter =>
    async (req) => ({ status, headers: {}, body, url: req.url });
const errorEvent = (message: string): StitchEvent => ({
    type: 'error',
    name: 's',
    message,
    attempts: 1,
    at: 0,
});

describe('one event, one line', () => {
    const TEXT = 'first\nsecond\r\u001b[2Jthird\u009b\u2028end';
    const LINE = 'first\\nsecond\\u000d\\u001b[2Jthird\\u009b\\u2028end';

    test('a control character is written as its escape; other text is untouched', () => {
        expect(oneLine(TEXT)).toBe(LINE);
        expect(oneLine('Привіт, "wörld" 🎉 \\n')).toBe(
            'Привіт, "wörld" 🎉 \\n',
        );
    });

    test('consoleSink adds colours of its own and passes no others on', () => {
        const lines: string[] = [];
        vi.spyOn(process.stderr, 'write').mockImplementation((line) => {
            lines.push(String(line));
            return true;
        });
        consoleSink().handle(errorEvent(TEXT), { name: 's' });
        expect(lines).toEqual([`\u001b[31m✗ s ${LINE}\u001b[0m\n`]);
    });

    test('loggerSink and traceView write one line; a `format` of your own is logged as written', () => {
        const lines: string[] = [];
        const log = (line: string): void => void lines.push(line);
        const logger = { error: log, warn: log, info: log, debug: log };
        loggerSink(logger).handle(errorEvent(TEXT), { name: 's' });
        loggerSink(logger, { format: () => 'a\nb' }).handle(errorEvent('x'), {
            name: 's',
        });
        expect(lines).toEqual([`s ${LINE}`, 'a\nb']);

        const view = traceView(errorEvent(TEXT), { name: 's' })!;
        expect(view.message).toBe(`✗ s ${LINE} (1 attempt(s))`);
        expect(view.fields['message']).toBe(LINE);
    });
});

describe('text an upstream wrote', () => {
    const failing = (message: string) =>
        graphql({
            url: 'https://h.test/graphql',
            document: '{ me }',
            adapter: answer({ errors: [{ message }] }),
        });

    test('a GraphQL error message stays readable, on one line', async () => {
        const { error } = await failing('not found\nid: 7').safe({});
        expect(error?.message).toBe('GraphQL: not found\\nid: 7');
    });

    test('and is cut at a bound', async () => {
        const { error } = await failing('x'.repeat(100_000)).safe({});
        expect(error!.message.length).toBeLessThan(1100);
        expect(error!.message.endsWith('…')).toBe(true);
    });

    test('a secret the bound would cut in half is taken out first', async () => {
        const password = 'p'.repeat(20) + 'q'.repeat(20);
        const { error } = await failing(
            'x'.repeat(970) + password + 'y'.repeat(100),
        ).safe({ variables: { password } });
        expect(error!.message).not.toContain('pppp');
        expect(error!.message).toContain('REDACTED');
    });
});

describe('scrubText', () => {
    test('masks what the request holds under a secret name, whole and longest first', () => {
        expect(
            scrubText('tried hunter22 then hunter22-long, for ada', {
                body: { user: 'ada', password: 'hunter22' },
                variables: { secret: 'hunter22-long' },
            }),
        ).toBe('tried REDACTED then REDACTED, for ada');
    });

    test('masks a credential without its scheme word too', () => {
        const req = {
            url: 'https://h.test/',
            method: 'GET',
            headers: { authorization: 'Bearer abc.def' },
        };
        expect(scrubText('bad token abc.def', {}, req)).toBe(
            'bad token REDACTED',
        );
    });

    test('leaves ordinary fields, and a value too short to tell from text', () => {
        expect(
            scrubText('status code E1 for key us-east, pin ab', {
                body: { code: 'E1', key: 'us-east', pin: 'ab' },
            }),
        ).toBe('status code E1 for key us-east, pin ab');
    });

    test('a value no URL can hold does not stop it', () => {
        expect(
            scrubText('x \ud800abcd', { body: { password: '\ud800abcd' } }),
        ).toBe('x REDACTED');
    });
});

describe('the request in a `start` event', () => {
    const start = async (
        path: string,
        params: Record<string, unknown>,
    ): Promise<Extract<StitchEvent, { type: 'start' }>> => {
        const s = stitch({
            baseUrl: 'https://h.test',
            path,
            adapter: answer({}),
        });
        for await (const event of s.stream({ params }))
            if (event.type === 'start') return event;
        throw new Error('no start event');
    };

    test('a secret-named path param is out of the URL for every sink', async () => {
        const event = await start('/reset/{token}/{id}', {
            token: 'a b',
            id: 7,
        });
        expect(event.url).toBe('https://h.test/reset/REDACTED/7');
        expect(redactEventForTransport(event)).toMatchObject({
            input: { params: { token: '[REDACTED]', id: 7 } },
        });
    });

    test('`code` is a path segment in one template and a credential in another', async () => {
        const country = await start('/countries/{code}', { code: 'UA' });
        expect(country.url).toBe('https://h.test/countries/UA');
        expect(redactEventForTransport(country)).toMatchObject({
            input: { params: { code: 'UA' } },
        });

        const callback = redactEventForTransport(
            await start('/cb{?code}', { code: 'abc' }),
        );
        expect(callback).toMatchObject({
            url: 'https://h.test/cb?code=REDACTED',
            input: { params: { code: '[REDACTED]' } },
        });
    });

    test('a slot this version does not know is redacted like a body', () => {
        const event = redactEventForTransport({
            type: 'start',
            name: 's',
            method: 'GET',
            url: 'https://h.test/',
            input: { later: { password: 'S', page: 2 } } as never,
            at: 0,
        });
        expect(event).toMatchObject({
            input: { later: { password: 'REDACTED', page: 2 } },
        });
    });
});

describe('fileSink', () => {
    const event: StitchEvent = {
        type: 'start',
        name: 's',
        method: 'POST',
        url: 'https://h.test/',
        input: { variables: { note: 'n'.repeat(5000) } },
        at: 0,
    };
    const record = (path: string) =>
        JSON.parse(readFileSync(path, 'utf8')) as {
            input: { variables: unknown };
        };

    test('GraphQL variables are bounded like a body', () => {
        const capped = join(dir, 'capped.jsonl');
        createTrace({ console: false, file: capped }).handle(event, {
            name: 's',
        });
        expect(record(capped).input.variables).toMatchObject({
            truncated: true,
        });

        const none = join(dir, 'none.jsonl');
        createTrace({ console: false, file: none, body: false }).handle(event, {
            name: 's',
        });
        expect(record(none).input.variables).toMatchObject({ preview: '' });
    });

    test.skipIf(process.platform === 'win32')(
        'creates its directory and file for their owner only, and leaves an existing file its mode',
        () => {
            const mode = (path: string): number => statSync(path).mode & 0o777;
            const path = join(dir, 'runs', 'trace.jsonl');
            createTrace({ console: false, file: path }).handle(event, {
                name: 's',
            });
            expect(mode(join(dir, 'runs'))).toBe(0o700);
            expect(mode(path)).toBe(0o600);

            const shared = join(dir, 'shared.jsonl');
            writeFileSync(shared, '');
            chmodSync(shared, 0o640);
            createTrace({ console: false, file: shared }).handle(event, {
                name: 's',
            });
            expect(mode(shared)).toBe(0o640);
            expect(existsSync(shared)).toBe(true);
        },
    );
});

describe('names registered after a stitch was built', () => {
    test('the next run is named without the value', async () => {
        const names: string[] = [];
        const s = stitch({
            baseUrl: 'https://h.test',
            path: '/x?late_ref_7=S7&page=2',
            adapter: answer({}),
            trace: { handle: (_event, ctx) => void names.push(ctx.name) },
        });
        secrets.register('late_ref_7');
        await s();
        expect(new Set(names)).toEqual(
            new Set(['/x?late_ref_7=REDACTED&page=2']),
        );
    });
});

describe('StitchError.url', () => {
    test('is readable and not enumerable', () => {
        const err = new StitchError('m', { url: 'https://h.test/?token=S' });
        expect(err.url).toBe('https://h.test/?token=S');
        expect(Object.keys(err)).not.toContain('url');
        expect(err.toJSON().url).toBe('https://h.test/?token=REDACTED');
        expect('url' in new StitchError('m')).toBe(false);
    });
});
