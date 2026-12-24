// stitchapi/http-error: the one reply every HTTP host answers a failed stitch with.
import { RateLimitError, StitchError } from '../src';
import { failureReply, genericReply, isStitchFailure } from '../src/http-error';

import { STATUS_CODES } from 'node:http';

const limited = (retryAfter?: number) =>
    new RateLimitError({
        status: 429,
        response: { status: 429, headers: {}, body: null },
        ...(retryAfter === undefined ? {} : { retryAfter }),
    });

describe('failureReply', () => {
    test('a stitch failure is a 502 that says nothing about the upstream', () => {
        expect(
            failureReply(new StitchError('HTTP 401', { status: 401 })),
        ).toEqual({
            status: 502,
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body: { error: { status: 502, message: 'Bad Gateway' } },
        });
    });

    test('anything else is `undefined`, for the host to deal with', () => {
        expect(failureReply(new Error('x'))).toBeUndefined();
        expect(failureReply('x')).toBeUndefined();
        expect(failureReply(null)).toBeUndefined();
    });

    test('`status` is a number, or a function of the error', () => {
        const err = new StitchError('x', { status: 404 });
        expect(failureReply(err, { status: 503 })?.status).toBe(503);
        expect(
            failureReply(err, { status: (e) => e.status ?? 502 }),
        ).toMatchObject({
            status: 404,
            body: { error: { status: 404, message: 'Not Found' } },
        });
    });

    test.each([200, 302, 399, 600, 0, -1, 404.5, Number.NaN])(
        'a `status` of %s is not an error status, so it is a 502',
        (status) => {
            const err = new StitchError('contract violation', { status });
            const body = vi.fn((_e: Error, answered: number) => answered);
            for (const pick of [status, () => status])
                expect(failureReply(err, { status: pick })).toMatchObject({
                    status: 502,
                    body: { error: { status: 502, message: 'Bad Gateway' } },
                });
            expect(failureReply(err, { status, body })?.body).toBe(502);
        },
    );

    test('the first and last error statuses are kept', () => {
        const err = new StitchError('x');
        expect(failureReply(err, { status: 400 })?.status).toBe(400);
        expect(failureReply(err, { status: 599 })?.status).toBe(599);
    });

    test('`disclose` sends the raw message, and `body` the whole body', () => {
        const err = new StitchError('raw', { status: 404 });
        expect(failureReply(err, { disclose: true })?.body).toEqual({
            error: { status: 502, message: 'raw' },
        });
        expect(
            failureReply(err, { body: (e, status) => [e.message, status] })
                ?.body,
        ).toEqual(['raw', 502]);
    });

    test.each([
        [1, '1'],
        [1500, '2'],
        [0, '0'],
        [-5, '0'],
        [1e30, '86400'],
        [Number.NaN, undefined],
        [Number.POSITIVE_INFINITY, undefined],
        [undefined, undefined],
    ])('a `retryAfter` of %s ms is `Retry-After: %s`', (ms, header) => {
        expect(failureReply(limited(ms))?.headers['retry-after']).toBe(header);
    });
});

describe('isStitchFailure', () => {
    test('core’s errors, and an error merely named after one', () => {
        expect(isStitchFailure(new StitchError('x'))).toBe(true);
        expect(isStitchFailure(limited())).toBe(true);
        for (const name of ['StitchError', 'RateLimitError'])
            expect(
                isStitchFailure(Object.assign(new Error('x'), { name })),
            ).toBe(true);
        expect(isStitchFailure(new TypeError('x'))).toBe(false);
        expect(isStitchFailure({ name: 'StitchError' })).toBe(false);
    });
});

describe('genericReply', () => {
    // The module is edge-safe, so it carries its own table instead of `node:http`'s. Node may word a
    // phrase differently from one version to the next, so only that there is one is compared.
    test('every error status Node knows has a phrase', () => {
        const missing = Object.keys(STATUS_CODES)
            .map(Number)
            .filter((code) => code >= 400)
            .filter((code) =>
                JSON.stringify(genericReply(code)).includes('"Error"'),
            );
        expect(missing).toEqual([]);
    });

    test.each([
        [400, 'Bad Request'],
        [401, 'Unauthorized'],
        [404, 'Not Found'],
        [429, 'Too Many Requests'],
        [503, 'Service Unavailable'],
    ])('%i is "%s"', (status, message) => {
        expect(genericReply(status).body).toEqual({
            error: { status, message },
        });
    });

    test('a status with no registered phrase is "Error"', () => {
        expect(genericReply(599).body).toEqual({
            error: { status: 599, message: 'Error' },
        });
    });
});
