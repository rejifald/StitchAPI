// Direct unit tests for the pure retry helpers in src/resilience.ts. resilience.spec.ts exercises
// retry/Retry-After through the ENGINE; the formula and the header parser themselves are never
// asserted directly. These pin them:
//   backoffDelay   — fixed (constant), expo (2^(attempt-2), clamped at attempt 1), the backoff.max cap,
//                    and expo-jitter (the default) staying within [0, computed) and under backoff.max.
//   parseRetryAfter— nullish/empty → undefined, delta-seconds → ms (whitespace tolerated), an
//                    HTTP-date (all three RFC 9110 spellings, read as UTC) → ms-until-then against
//                    the clock, and zero, past or malformed values → undefined, never 0.
import { backoffDelay, parseRetryAfter } from '../src/resilience';
import { manualClock } from '../src/test-clock';
import type { RetryOptions } from '../src/types';

describe('backoffDelay', () => {
    test('fixed backoff is constant regardless of attempt', () => {
        const o: RetryOptions = { backoff: { curve: 'fixed', base: 50 } };
        expect(backoffDelay(2, o)).toBe(50);
        expect(backoffDelay(7, o)).toBe(50);
    });

    test('expo backoff doubles from attempt 2 (base * 2^(attempt-2))', () => {
        const o: RetryOptions = { backoff: { curve: 'expo', base: 100 } };
        expect(backoffDelay(1, o)).toBe(100); // exp clamped to 0
        expect(backoffDelay(2, o)).toBe(100); // 100 * 2^0
        expect(backoffDelay(3, o)).toBe(200); // 100 * 2^1
        expect(backoffDelay(4, o)).toBe(400); // 100 * 2^2
    });

    test('expo backoff is capped at backoff.max', () => {
        const o: RetryOptions = {
            backoff: { curve: 'expo', base: 100, max: 1000 },
        };
        expect(backoffDelay(20, o)).toBe(1000);
    });

    test('backoff.base/backoff.max accept duration strings (P17 widening)', () => {
        const o: RetryOptions = {
            backoff: { curve: 'expo', base: '1s', max: '3s' },
        };
        expect(backoffDelay(2, o)).toBe(1000); // '1s' → 1000ms
        expect(backoffDelay(4, o)).toBe(3000); // 4000 clamped to '3s'
    });

    test('expo-jitter (the default) stays within [0, computed) and under backoff.max', () => {
        for (let i = 0; i < 100; i++) {
            const d = backoffDelay(3); // default backoff.base 100 → computed 200
            expect(d).toBeGreaterThanOrEqual(0);
            expect(d).toBeLessThan(200);
        }
        const capped: RetryOptions = { backoff: { base: 100, max: 500 } };
        for (let i = 0; i < 100; i++) {
            // attempt 10 → computed 25_600; jitter is large but the cap holds.
            expect(backoffDelay(10, capped)).toBeLessThanOrEqual(500);
        }
    });
});

describe('parseRetryAfter', () => {
    test('nullish / empty → undefined', () => {
        expect(parseRetryAfter(undefined)).toBeUndefined();
        expect(parseRetryAfter('')).toBeUndefined();
        expect(parseRetryAfter('   ')).toBeUndefined();
    });

    test('delta-seconds → milliseconds (whitespace tolerated)', () => {
        expect(parseRetryAfter('120')).toBe(120_000);
        expect(parseRetryAfter('  120  ')).toBe(120_000);
    });

    test('an HTTP-date → ms until then, measured against the clock', () => {
        const base = 1_700_000_000_000; // a round-second epoch (HTTP-date has 1s resolution)
        const header = new Date(base + 10_000).toUTCString();
        expect(parseRetryAfter(header, manualClock(base))).toBe(10_000);
    });

    // The three spellings of one instant (RFC 9110 §5.6.7), 10 s after `base`. All are UTC, so
    // the result must not depend on the host's `TZ`.
    const base = Date.UTC(2023, 10, 14, 22, 13, 20);
    const spellings = [
        'Tue, 14 Nov 2023 22:13:30 GMT',
        'Tuesday, 14-Nov-23 22:13:30 GMT',
        'Tue Nov 14 22:13:30 2023',
    ];

    test.each(spellings)('reads %s as UTC', (header) => {
        expect(parseRetryAfter(header, manualClock(base))).toBe(10_000);
    });

    test('asctime pads a one-digit day with a space', () => {
        const clock = manualClock(Date.UTC(1994, 10, 6, 8, 49, 27));
        expect(parseRetryAfter('Sun Nov  6 08:49:37 1994', clock)).toBe(10_000);
    });

    test('an RFC 850 year is read at most 50 years ahead, else in the past', () => {
        const at = (yy: string) =>
            parseRetryAfter(
                `Sunday, 06-Nov-${yy} 08:49:37 GMT`,
                manualClock(base),
            );
        expect(at('73')).toBe(Date.UTC(2073, 10, 6, 8, 49, 37) - base);
        expect(at('74')).toBeUndefined(); // 1974, not 2074
        expect(at('94')).toBeUndefined();
    });

    test.each(spellings)('%s at or before the clock → undefined', (header) => {
        for (const now of [base + 10_000, base + 15_000]) {
            expect(parseRetryAfter(header, manualClock(now))).toBeUndefined();
        }
    });

    test.each([
        '0',
        '00',
        '+120',
        '1.5',
        '-5',
        '-30',
        '120s',
        'not-a-date',
        '2099-01-01T00:00:00Z',
        '2099-01-01',
        'Nov 14 2099',
        'Tue, 14 Nov 2099 22:13:30',
        'Tue, 14 Nov 2099 22:13:30 +0200',
        'Tue, 14 Foo 2099 22:13:30 GMT',
        'Tue, 14 Nov 2099 99:13:30 GMT',
    ])('%s → undefined', (value) => {
        expect(parseRetryAfter(value, manualClock(base))).toBeUndefined();
    });
});
