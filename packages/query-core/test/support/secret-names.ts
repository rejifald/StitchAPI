// Names that a copy of core's secret-name rule has to judge as core does. This package and
// `@stitchapi/swr` each hold such a copy; both specs run it over these names beside core's own rule,
// so a change on either side alone fails. Loaded by relative path, like `key-fixtures.ts`.
import { isSecretHeader } from '../../../core/src/util';

const WORDS = [
    ...['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'auth'],
    ...[
        'api-key',
        'api_key',
        'apikey',
        'accessKey',
        'private_key',
        'functions-key',
    ],
    ...['idempotency-key', 'websocket-key', 'surrogate-key', 'cache-key'],
    ...['session', 'session-id', 'token', 'csrf-token', 'secret', 'signature'],
    ...['pass', 'password', 'passphrase', 'passcode', 'pin', 'otp', 'jwt'],
    ...['jwt-assertion', 'credential', 'code', 'key', 'monkey', 'keyboard'],
    ...[
        'accept',
        'accept-language',
        'request-id',
        'if-none-match',
        'author',
        'page',
    ],
];

const NAMES = WORDS.flatMap((word) => [word, `x-${word}`, `x-acme-${word}`])
    .flatMap((n) => [n, `filter[${n}]`, `${n}[0]`, `a[${n}][b]`, `a[b][${n}]`])
    .flatMap((n) => [n, n.toUpperCase()]);

/** The names `isSecret` calls secret, and those core does. */
export const judgeNames = (
    isSecret: (name: string) => boolean,
): { ours: string[]; core: string[] } => ({
    ours: NAMES.filter(isSecret),
    core: NAMES.filter(isSecretHeader),
});
