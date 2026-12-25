// The SHARED query-key fixture table (#880). `@stitchapi/query-core`'s `stitchKey.of` and
// `@stitchapi/swr`'s `swrKey` are two copies of one derivation — swr carries no query-core
// dependency (CONTRACT.md P9), so it forks the code instead of importing it. Both specs run this
// table and assert their key equals the `key` column, so the fork cannot drift from query-core by
// even one byte without one of the two suites failing.
//
// The `key` column is also the frozen key FORMAT: query keys are persisted by cache providers and
// appear in user code (`invalidateQueries`), so a row that changes here is a breaking change and
// needs a CHANGELOG entry.
//
// Self-contained on purpose — no imports — so `packages/swr/test` can load it by relative path
// without gaining a dependency on this package.

/** What a fake stitch carries — the non-enumerable properties of a real one: `__config` (scrubbed),
 * `__rawConfig` (as written), `__principal` and, for a `bound` input, `__inputOf`. */
export interface FixtureConfig {
    readonly config?: Record<string, unknown>;
    readonly rawConfig?: Record<string, unknown>;
    readonly principal?: string;
    /** The input `.with()` bound. */
    readonly bound?: Record<string, object>;
}

export interface KeyFixture extends FixtureConfig {
    readonly title: string;
    readonly input: unknown;
    readonly key: readonly [string, unknown];
}

type FixtureStitch = (
    input?: unknown,
) => PromiseLike<never> & { stream(): AsyncIterable<never> };

/** A fake stitch carrying a fixture's config the way core attaches it: non-enumerable. Callable
 * and awaitable, so it satisfies both query-core's and swr's `StitchLike`. */
export function fixtureStitch(f: FixtureConfig): FixtureStitch {
    const fn: FixtureStitch = () => ({
        then: (onf, onr) =>
            Promise.reject(new Error('fixture stitch: never called')).then(
                onf,
                onr,
            ),
        stream: () => ({
            [Symbol.asyncIterator]: () => ({
                next: () => Promise.resolve({ done: true, value: undefined }),
            }),
        }),
    });
    if (f.config) Object.defineProperty(fn, '__config', { value: f.config });
    if (f.rawConfig)
        Object.defineProperty(fn, '__rawConfig', { value: f.rawConfig });
    if (f.principal !== undefined)
        Object.defineProperty(fn, '__principal', { value: f.principal });
    const { bound } = f;
    if (bound)
        // Every slot is present in the result, as in core's own merge.
        Object.defineProperty(fn, '__inputOf', {
            value: (input: Record<string, object> = {}) => ({
                params: { ...bound['params'], ...input['params'] },
                query: { ...bound['query'], ...input['query'] },
                headers: { ...bound['headers'], ...input['headers'] },
                body: input['body'] ?? bound['body'],
            }),
        });
    return fn;
}

const noop = (): void => undefined;

// A redacted value is `[redacted:<16 hex>]`, a GraphQL document `doc:<16 hex>`: a 64-bit digest.
export const KEY_FIXTURES: readonly KeyFixture[] = [
    {
        title: 'no __config: the literal fallback, a null input',
        input: undefined,
        key: ['stitch', null],
    },
    {
        title: 'a named stitch keys by its name alone',
        config: {
            name: 'getUser',
            baseUrl: 'https://a.test',
            path: '/u/{id}',
            method: 'POST',
            kind: 'http',
        },
        input: { params: { id: '1' } },
        key: ['getUser', { params: { id: '1' } }],
    },
    {
        title: 'a nameless stitch: path only',
        config: { path: '/users/{id}', kind: 'http' },
        input: { params: { id: '1' } },
        key: ['/users/{id}', { params: { id: '1' } }],
    },
    {
        title: 'a nameless stitch: url only',
        config: { url: 'https://a.test/feed', kind: 'http' },
        input: null,
        key: ['https://a.test/feed', null],
    },
    {
        title: 'baseUrl joins path',
        config: { baseUrl: 'https://a.test/v1', path: 'users', kind: 'http' },
        input: {},
        key: ['https://a.test/v1/users', {}],
    },
    {
        title: 'a non-GET method is part of the name',
        config: {
            baseUrl: 'https://a.test',
            path: '/users',
            method: 'post',
            kind: 'http',
        },
        input: { body: { name: 'Ada' } },
        key: ['POST https://a.test/users', { body: { name: 'Ada' } }],
    },
    {
        title: 'a graphql document is digested',
        config: {
            url: 'https://a.test/graphql',
            document: 'query User($id: ID!) { user(id: $id) { name } }',
            kind: 'graphql',
        },
        input: { variables: { id: '1' } },
        key: [
            'graphql https://a.test/graphql doc:a404e77e6311e33d',
            { variables: { id: '1' } },
        ],
    },
    {
        title: 'a scrubbed URL secret: the raw endpoint is digested',
        config: { url: 'https://a.test/x?api_key=REDACTED', kind: 'http' },
        rawConfig: { url: 'https://a.test/x?api_key=fixture-secret' },
        input: null,
        key: [
            'https://a.test/x?api_key=REDACTED [redacted:2303c8364749563e]',
            null,
        ],
    },
    {
        title: 'a thunk baseUrl: the path shows, the resolved endpoint is digested',
        config: { path: '/me', kind: 'http' },
        rawConfig: { baseUrl: () => 'https://a.test', path: '/me' },
        input: null,
        key: ['/me [redacted:665cfe469e17399e]', null],
    },
    {
        title: 'a thunk url: the resolved endpoint is digested',
        config: { kind: 'http' },
        rawConfig: { url: () => 'https://a.test/me' },
        input: null,
        key: ['[redacted:665cfe469e17399e]', null],
    },
    {
        title: 'a thunk that throws adds nothing',
        config: { path: '/me', kind: 'http' },
        rawConfig: {
            baseUrl: () => {
                throw new Error('missing env var');
            },
            path: '/me',
        },
        input: null,
        key: ['/me', null],
    },
    {
        title: 'a name stands for the whole config, a thunk, headers and auth included',
        config: { name: 'getMe', path: '/me', kind: 'http' },
        rawConfig: {
            name: 'getMe',
            baseUrl: () => 'https://a.test',
            path: '/me',
            headers: { accept: 'text/csv' },
            auth: { name: 'bearer' },
        },
        input: null,
        key: ['getMe', null],
    },
    {
        title: 'static headers are digested, whatever the case and order of their names',
        config: { path: '/me', headers: { 'X-Team': 'a', accept: 'b' } },
        rawConfig: { path: '/me', headers: { Accept: 'b', 'x-team': 'a' } },
        input: null,
        key: ['/me headers:6d1e12b72d321041', null],
    },
    {
        title: 'the auth strategy shows by name',
        config: { path: '/me' },
        rawConfig: { path: '/me', auth: { name: 'bearer' } },
        input: null,
        key: ['/me auth:bearer', null],
    },
    {
        title: 'an unnamed auth strategy',
        config: { path: '/me' },
        rawConfig: { path: '/me', auth: {} },
        input: null,
        key: ['/me auth:custom', null],
    },
    {
        title: 'a principal is digested, after a name',
        config: { name: 'getMe' },
        principal: 'ada@a.test',
        input: null,
        key: ['getMe principal:044efdf4d4def213', null],
    },
    {
        title: 'a principal is digested, after a description',
        config: { path: '/me' },
        principal: 'ada@a.test',
        input: null,
        key: ['/me principal:044efdf4d4def213', null],
    },
    {
        title: 'a bound input is merged under the call, empty slots left out',
        config: { name: 'listUsers' },
        bound: { query: { role: 'admin', page: 1 } },
        input: { query: { page: 2 } },
        key: ['listUsers', { query: { role: 'admin', page: 2 } }],
    },
    {
        title: 'a bound secret header is digested',
        config: { name: 'getMe' },
        bound: { headers: { Authorization: 'Bearer fixture-token' } },
        input: undefined,
        key: [
            'getMe',
            { headers: { Authorization: '[redacted:937971f6b818e39f]' } },
        ],
    },
    {
        title: 'a primitive input passes through',
        config: { name: 'n' },
        input: 'q',
        key: ['n', 'q'],
    },
    {
        title: 'signal and onProgress are dropped',
        config: { name: 'n' },
        input: {
            params: { id: '1' },
            signal: new AbortController().signal,
            onProgress: noop,
        },
        key: ['n', { params: { id: '1' } }],
    },
    {
        title: 'secret headers are digested, benign ones kept',
        config: { name: 'n' },
        input: {
            headers: {
                Authorization: 'Bearer fixture-token',
                'X-RapidAPI-Key': 'fixture-key',
                'Idempotency-Key': 'idem-1',
                'accept-language': 'uk',
            },
        },
        key: [
            'n',
            {
                headers: {
                    Authorization: '[redacted:937971f6b818e39f]',
                    'X-RapidAPI-Key': '[redacted:42c6258fa8b20952]',
                    'Idempotency-Key': 'idem-1',
                    'accept-language': 'uk',
                },
            },
        ],
    },
    {
        title: 'secrets at depth in query, params, body and variables',
        config: { name: 'n' },
        input: {
            query: { access_token: 'q-secret', page: 2 },
            params: { apiKey: 'p-secret' },
            body: {
                user: { password: 'b-secret', name: 'Ada' },
                items: [{ client_secret: 'arr-secret' }],
            },
            variables: { refresh_token: 'v-secret' },
        },
        key: [
            'n',
            {
                query: { access_token: '[redacted:c748cb52e5c13417]', page: 2 },
                params: { apiKey: '[redacted:002e4469b64c00f7]' },
                body: {
                    user: {
                        password: '[redacted:870eaab8dfa60be4]',
                        name: 'Ada',
                    },
                    items: [{ client_secret: '[redacted:382a4485b3fe1e21]' }],
                },
                variables: { refresh_token: '[redacted:d61e94dc68b5d42d]' },
            },
        ],
    },
    {
        title: 'a non-string secret is digested as sorted-key JSON',
        config: { name: 'n' },
        input: { body: { credentials: { user: 'u', pin: 1234 } } },
        key: ['n', { body: { credentials: '[redacted:3fc2873b5c91f250]' } }],
    },
    {
        title: 'a null secret stays null',
        config: { name: 'n' },
        input: { headers: { authorization: null } },
        key: ['n', { headers: { authorization: null } }],
    },
    {
        title: 'a bigint is tagged',
        config: { name: 'n' },
        input: { params: { id: 9007199254740993n } },
        key: ['n', { params: { id: { $bigint: '9007199254740993' } } }],
    },
    {
        title: 'a Date passes through as written',
        config: { name: 'n' },
        input: { query: { since: new Date(0) } },
        key: ['n', { query: { since: new Date(0) } }],
    },
    {
        title: 'an object with a toJSON is what that returns',
        config: { name: 'n' },
        input: {
            query: { next: new URL('https://a.test/x') },
            body: {
                toJSON: () => ({ user: 'Ada', password: 'b-secret' }),
            },
        },
        key: [
            'n',
            {
                query: { next: 'https://a.test/x' },
                body: { user: 'Ada', password: '[redacted:870eaab8dfa60be4]' },
            },
        ],
    },
    {
        title: 'a toJSON that returns its own object is not called again',
        config: { name: 'n' },
        input: {
            body: {
                password: 'b-secret',
                toJSON() {
                    return this;
                },
            },
        },
        key: ['n', { body: { password: '[redacted:870eaab8dfa60be4]' } }],
    },
    {
        title: 'a tagged class instance is walked by its own fields',
        config: { name: 'n' },
        input: {
            body: { [Symbol.toStringTag]: 'Login', password: 'b-secret' },
        },
        key: ['n', { body: { password: '[redacted:870eaab8dfa60be4]' } }],
    },
];
