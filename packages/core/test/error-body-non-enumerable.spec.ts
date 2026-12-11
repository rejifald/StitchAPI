// #893: `StitchError.body` and `RateLimitError.response` are readable but NON-enumerable, so a
// serializer that copies an error's own enumerable keys (pino's `err`, rtk-query's
// `serializeError`, spread, `Object.assign`) never sees the unredacted upstream data.
import { RateLimitError, StitchError } from '../src';
import type { AdapterResult } from '../src';

import { describe, expect, test } from 'vitest';

const SECRET = 'bsecret893';
const body = { access_token: SECRET };

describe('StitchError.body', () => {
    const err = new StitchError('boom', { status: 502, attempts: 2, body });

    test('is readable', () => {
        expect(err.body).toBe(body);
    });

    test('is not an own enumerable key', () => {
        expect(Object.keys(err)).not.toContain('body');
        expect(Object.getOwnPropertyNames(err)).toContain('body');
        const seen: string[] = [];
        for (const k in err) seen.push(k);
        expect(seen).not.toContain('body');
    });

    test('is not carried by spread or Object.assign', () => {
        expect(JSON.stringify(Object.assign({}, err))).not.toContain(SECRET);
        expect(JSON.stringify(Object.assign({}, err))).not.toContain(SECRET);
        expect(JSON.stringify(Object.entries(err))).not.toContain(SECRET);
    });

    test('the other public fields stay enumerable', () => {
        expect(Object.keys(err)).toEqual(
            expect.arrayContaining(['status', 'attempts']),
        );
    });

    test('an error without a body has no body key', () => {
        expect(new StitchError('x').body).toBeUndefined();
    });
});

describe('RateLimitError', () => {
    const response: AdapterResult = {
        status: 429,
        headers: { 'set-cookie': 'sid=hsecret893' },
        body,
    };
    const err = new RateLimitError({ status: 429, retryAfter: 1000, response });

    test('response and body are readable', () => {
        expect(err.response).toBe(response);
        expect(err.body).toBe(body);
    });

    test('response and body are not enumerable', () => {
        const keys = Object.keys(err);
        expect(keys).not.toContain('response');
        expect(keys).not.toContain('body');
        expect(keys).toContain('retryAfter');
        expect(JSON.stringify(Object.assign({}, err))).not.toContain(
            'hsecret893',
        );
        expect(JSON.stringify(Object.assign({}, err))).not.toContain(SECRET);
    });
});
