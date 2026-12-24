// `stitchapi/trace`: the view a custom sink logs carries no secret, whatever the event holds.
import {
    redactEventForTransport,
    scrubUrl,
    traceView,
} from '../src/trace-view';
import type { StitchEvent } from '../src/types';

import { describe, expect, test } from 'vitest';

const ctx = { name: 'getUser' };

const start = (url: string, input = {}): StitchEvent => ({
    type: 'start',
    name: 'getUser',
    method: 'GET',
    url,
    input,
    at: 0,
});

// [what carries the secret, the event, every secret string it holds]
const CASES: [string, StitchEvent, string[]][] = [
    [
        'userinfo URL',
        start('https://SECRET_USER:SECRET_PASS@api.example.test/u'),
        ['SECRET_USER', 'SECRET_PASS'],
    ],
    [
        'secret query',
        start('https://api.example.test/u?anything=SECRET_QUERY', {
            query: { anything: 'SECRET_QUERY' },
        }),
        ['SECRET_QUERY'],
    ],
    [
        'relative URL with a query',
        start('/u?api_key=SECRET_RELATIVE'),
        ['SECRET_RELATIVE'],
    ],
    [
        'authorization header',
        start('https://api.example.test/u', {
            headers: { authorization: 'Bearer SECRET_HEADER' },
        }),
        ['SECRET_HEADER'],
    ],
    [
        'request body',
        start('https://api.example.test/u', {
            body: { note: 'SECRET_BODY' },
        }),
        ['SECRET_BODY'],
    ],
    [
        'result data',
        {
            type: 'result',
            data: { note: 'SECRET_DATA' },
            status: 200,
            attempts: 1,
            at: 0,
        },
        ['SECRET_DATA'],
    ],
    [
        'delta chunk',
        { type: 'delta', chunk: 'SECRET_CHUNK', at: 0 },
        ['SECRET_CHUNK'],
    ],
    [
        'drift sample',
        {
            type: 'drift',
            finding: {
                level: 'warn',
                path: 'items[].id',
                change: 'coerced',
                sample: 'SECRET_SAMPLE',
            },
            at: 0,
        },
        ['SECRET_SAMPLE'],
    ],
    [
        'info detail',
        { type: 'info', topic: 'auth', detail: 'SECRET_DETAIL', at: 0 },
        ['SECRET_DETAIL'],
    ],
];

describe('traceView', () => {
    test.each(CASES)(
        'keeps the %s out of the view',
        (_what, event, secrets) => {
            const text = JSON.stringify(traceView(event, ctx));
            for (const secret of secrets) expect(text).not.toContain(secret);
        },
    );

    test('has no view for delta, info or an unknown event type', () => {
        const unknown = { type: 'future', at: 0 } as unknown as StitchEvent;
        expect(traceView({ type: 'delta', chunk: 1, at: 0 }, ctx)).toBeNull();
        expect(traceView({ type: 'info', topic: 't', at: 0 }, ctx)).toBeNull();
        expect(traceView(unknown, ctx)).toBeNull();
    });

    test('returns type, level, name, message and fields', () => {
        expect(
            traceView(
                { type: 'progress', phase: 'retry', attempt: 2, at: 0 },
                ctx,
            ),
        ).toStrictEqual({
            type: 'progress',
            level: 'warn',
            name: 'getUser',
            message: '· getUser retry#2',
            fields: { phase: 'retry', attempt: 2 },
        });
    });

    test('the subpath re-exports the full-event redactors', () => {
        expect(scrubUrl('https://u:p@api.example.test/')).toBe(
            'https://api.example.test/',
        );
        const safe = redactEventForTransport(
            start('https://api.example.test/u', {
                headers: { authorization: 'Bearer SECRET_HEADER' },
            }),
        );
        expect(JSON.stringify(safe)).not.toContain('SECRET_HEADER');
    });
});

describe('traceView URLs', () => {
    test.each([
        [
            '//SECRET_USER:SECRET_PASS@api.example.test/u',
            '//api.example.test/u',
        ],
        [
            'https://SECRET_USER:SECRET_PASS@api.example.test:99999/u',
            'https://api.example.test:99999/u',
        ],
        [
            'https://api.example.test/u#token=SECRET_FRAGMENT',
            'https://api.example.test/u#…',
        ],
        ['/u#SECRET_FRAGMENT', '/u#…'],
        [
            'https://api.example.test/u?a=SECRET_QUERY#SECRET_FRAGMENT',
            'https://api.example.test/u?…',
        ],
    ])('reads %s as %s', (url, safe) => {
        expect(traceView(start(url), ctx)?.fields['url']).toBe(safe);
    });
});
