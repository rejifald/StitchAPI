// What the library reads as the NAME of a secret (`src/util.ts`). One rule, asked by every output:
// a URL query, a headers/query map, and a payload. These tables pin the names it catches, and the
// ordinary ones it must leave alone.
import { secrets } from '../src';
import { apiKey } from '../src/auth';
import { redactKeys, redactSecretsDeep, scrubUrl } from '../src/util';

import { describe, expect, test } from 'vitest';

const inUrl = (name: string): boolean =>
    scrubUrl(`https://h.test/?${encodeURIComponent(name)}=v-1`).endsWith(
        '=REDACTED',
    );
const inMap = (name: string): boolean =>
    (redactKeys({ [name]: 'v-1' }) as Record<string, string>)[name] ===
    '[REDACTED]';
const inPayload = (name: string): boolean =>
    (redactKeys({ [name]: 'v-1' }, undefined, true) as Record<string, string>)[
        name
    ] === '[REDACTED]';

describe('names of a secret', () => {
    test.each([
        'pass',
        'password',
        'passphrase',
        'passcode',
        'pwd',
        'pin',
        'otp',
        'jwt',
        'id_jwt',
        'private_key',
        'privateKey',
        'client_assertion',
        'samlAssertion',
        'authorization',
        'x-authorization',
        'cookie',
        'set-cookie',
        'x-auth',
        'accessKey',
        'access-key',
        'api-key',
        'access_token',
        'clientSecret',
    ])('%s is one in a URL, a map and a payload', (name) => {
        expect([inUrl(name), inMap(name), inPayload(name)]).toEqual([
            true,
            true,
            true,
        ]);
        expect(secrets.has(name)).toBe(true);
        expect(secrets.has(name.toUpperCase())).toBe(true);
    });

    test.each([
        'author',
        'authority',
        'authorizationUrl',
        'monkey',
        'keyboard',
        'keyword',
        'compass',
        'passenger',
        'bypass',
        'pinned',
        'shipping',
        'spin',
        'option',
        'postcode',
        'codec',
        'design',
        'assertions',
        'idempotency-key',
        'cache-key',
        'page',
        'sort',
    ])('%s is an ordinary name everywhere', (name) => {
        expect([inUrl(name), inMap(name), inPayload(name)]).toEqual([
            false,
            false,
            false,
        ]);
        expect(secrets.has(name)).toBe(false);
    });

    test('a count beside a secret word stays readable in a payload', () => {
        const usage = { tokenCount: 12, max_tokens: 1000, passwordless: true };
        expect(redactKeys(usage, undefined, true)).toEqual(usage);
    });

    test('a numeric pin or one-time code is a value, not a count', () => {
        expect(
            redactKeys({ pin: 1234, otp: 987654, page: 3 }, undefined, true),
        ).toEqual({ pin: '[REDACTED]', otp: '[REDACTED]', page: 3 });
    });

    test('a number is the secret where the name ends in the word for one', () => {
        const held = { password: 48291, api_key: 77120, session_token: 9931 };
        for (const v of Object.values(
            redactKeys(held, undefined, true) as object,
        ))
            expect(v).toBe('[REDACTED]');
        const counts = {
            output_tokens: 12,
            token_limit: 4096,
            price_per_token: 0.002,
            secret_version: 3,
        };
        expect(redactKeys(counts, undefined, true)).toEqual(counts);
    });

    test('code, key and auth are data in a payload and credentials in a URL', () => {
        for (const name of ['code', 'key', 'auth'])
            expect([inUrl(name), inMap(name), inPayload(name)]).toEqual([
                true,
                true,
                false,
            ]);
    });

    test('a part in brackets is judged like the nested field it spells', () => {
        expect(
            scrubUrl('https://h.test/?filter[sig]=S&sig[0]=S&filter[page]=2'),
        ).toBe(
            'https://h.test/?filter[sig]=REDACTED&sig[0]=REDACTED&filter[page]=2',
        );
        expect(redactKeys({ filter: { sig: 'S', page: 2 } })).toEqual({
            filter: { sig: '[REDACTED]', page: 2 },
        });
    });

    // Registration is process-wide and cannot be undone, so it comes last in this file.
    test('`apiKey({ in: "query" })` under a built-in name leaves payload fields of that name alone', () => {
        apiKey({ in: 'query', name: 'key', secret: 'S' });
        expect(inUrl('key')).toBe(true);
        expect(inPayload('key')).toBe(false);
    });

    test('a registered name is a secret in every grammar, `auth` included', () => {
        secrets.register('Member_Ref');
        expect([inUrl('member_ref'), inPayload('member_ref')]).toEqual([
            true,
            true,
        ]);
        expect(scrubUrl('/x?f[member_ref]=S&member_ref[0]=S')).toBe(
            '/x?f[member_ref]=REDACTED&member_ref[0]=REDACTED',
        );
        secrets.register('auth');
        expect(inPayload('auth')).toBe(true);
    });
});

describe('text inside a value', () => {
    test('a JSON or form body sent as a string loses the values of its secret names', () => {
        expect(
            redactSecretsDeep('{"password":"S","user":"ada","n":[1,2]}'),
        ).toBe('{"password":"REDACTED","user":"ada","n":[1,2]}');
        expect(redactSecretsDeep('user=ada&password=S&n=1')).toBe(
            'user=ada&password=REDACTED&n=1',
        );
        expect(redactSecretsDeep('client_secret=S')).toBe(
            'client_secret=REDACTED',
        );
    });

    test('a URL in a benign field loses its credentials', () => {
        expect(
            redactSecretsDeep({ next: 'https://u:S@h.test/?token=S&page=2' }),
        ).toEqual({ next: 'https://h.test/?token=REDACTED&page=2' });
    });

    test.each([
        '{ "user" : "ada",  "n": 1.0 }',
        '{"cut short": ',
        '[1, 2, 3]',
        'dGVzdA==',
        'a sentence, with a = b in it',
        '',
    ])('text with nothing to hide keeps every byte: %s', (text) => {
        expect(redactSecretsDeep(text)).toBe(text);
    });
});

describe('`redact` patterns', () => {
    const body = () => ({
        contacts: [
            { email: 'a@x', city: 'Lviv' },
            { email: 'b@x', city: 'Kyiv' },
        ],
    });

    test('`[]` matches every element, as in the path of a drift finding', () => {
        expect(redactSecretsDeep(body(), ['contacts[].email'])).toEqual({
            contacts: [
                { email: 'REDACTED', city: 'Lviv' },
                { email: 'REDACTED', city: 'Kyiv' },
            ],
        });
    });

    test('an index matches that element only', () => {
        expect(redactSecretsDeep(body(), ['contacts[1].email'])).toEqual({
            contacts: [
                { email: 'a@x', city: 'Lviv' },
                { email: 'REDACTED', city: 'Kyiv' },
            ],
        });
    });
});

describe('scrubUrl: values', () => {
    const enc = encodeURIComponent;

    test('a percent-encoded URL in a query value is read as the pairs it holds', () => {
        const next = enc('https://u:S@o.test/cb?token=S&page=2');
        expect(scrubUrl(`https://h.test/?next=${next}&x=1`)).toBe(
            `https://h.test/?next=${enc('https://o.test/cb?token=REDACTED&page=2')}&x=1`,
        );
    });

    test('so is one encoded twice', () => {
        const inner = enc('https://o.test/?sig=a&page=2');
        const outer = enc(`https://m.test/?to=${inner}`);
        expect(scrubUrl(`https://h.test/?next=${outer}`)).toBe(
            `https://h.test/?next=${outer.replace('sig%253Da', 'sig%253DREDACTED')}`,
        );
    });

    test('an encoded value with no secret in it keeps every byte', () => {
        const clean = `https://h.test/?q=${enc('héllo & wörld? a=b')}&next=${enc('https://o.test/?page=2')}`;
        expect(scrubUrl(clean)).toBe(clean);
    });

    test('an apostrophe belongs to the value, and a closing quote does not', () => {
        expect(scrubUrl("https://h.test/?token=a'b&page=2")).toBe(
            'https://h.test/?token=REDACTED&page=2',
        );
        expect(scrubUrl("https://u:p'w@h.test/x")).toBe('https://h.test/x');
        expect(scrubUrl("cannot reach 'https://h.test/?token=S', retry")).toBe(
            "cannot reach 'https://h.test/?token=REDACTED', retry",
        );
        expect(scrubUrl("['https://h.test','a@b.test']")).toBe(
            "['https://h.test','a@b.test']",
        );
    });

    test('scrubbing twice changes nothing more', () => {
        for (const text of [
            `https://h.test/?next=${enc('https://o.test/?token=S')}`,
            "https://u:p'w@h.test/?key=a'b.c&sig[0]=S",
        ]) {
            const once = scrubUrl(text);
            expect(scrubUrl(once)).toBe(once);
        }
    });

    // The cost has to grow with the text, not with its square: 8 times the text may take 8 times as
    // long, and 64 is the square. The bound sits between, and each size is the best of a few runs, in
    // CPU time, so a busy machine does not count.
    test.each([
        ['encoded separators', '%26'],
        ['encoded slashes', '%2F%2F'],
        ['encoded pairs', '%3Ftoken%3D.'],
        ['ever deeper encoding', '%25'],
        ['apostrophes', "?a='"],
        ['template braces', '?token={'],
        ['pairs in a pair', '?a=token='],
        ['brackets', 'a['],
    ])('the cost is linear in the text: %s', (_name, unit) => {
        const cost = (repeat: number): number => {
            const text = `https://h.test/?${unit.repeat(repeat)}`;
            let best = Infinity;
            for (let i = 0; i < 5; i++) {
                const from = process.cpuUsage();
                scrubUrl(text);
                best = Math.min(best, process.cpuUsage(from).user / 1000);
            }
            return best;
        };
        cost(4000); // warm up
        expect(cost(64_000)).toBeLessThan(Math.max(cost(8000) * 32, 50));
    });
});
