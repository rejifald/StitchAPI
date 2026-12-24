// The fixed event list behind the logger/error-monitoring sinks' output goldens
// (`packages/{pino,nest,fastify,sentry}/test/sink-golden.spec.ts`): every `StitchEvent` type, every
// drift level, the optional fields both present and absent, and the URL shapes the redactor treats
// differently. Adding an event here rewrites all four goldens; review each diff as an output change.
import type { DriftLevel, StitchEvent } from '../src/types';

const URLS = [
    'https://api.example.test/users/1',
    'https://user:pass@api.example.test/users?api_key=k&page=2',
    'https://token@api.example.test',
    '/relative/path?session=s',
    'https://api.example.test/p?',
    'not a url?x=1',
    'https://api.example.test/p#frag',
];

const DRIFT_LEVELS: DriftLevel[] = ['error', 'warn', 'info', 'verbose'];

export const SINK_GOLDEN_EVENTS: StitchEvent[] = [
    ...URLS.map((url): StitchEvent => ({
        type: 'start',
        name: 'getUser',
        method: 'GET',
        url,
        input: {
            headers: { authorization: 'Bearer h' },
            body: { password: 'b' },
        },
        at: 1,
    })),
    { type: 'progress', phase: 'retry', attempt: 2, waited: 250, at: 2 },
    { type: 'progress', phase: 'retry', attempt: 2, waited: 0, at: 2 },
    { type: 'progress', phase: 'circuit', attempt: 1, detail: 'open', at: 2 },
    { type: 'progress', phase: 'throttled', attempt: 1, at: 2 },
    { type: 'progress', phase: 'paginate', attempt: 3, at: 2 },
    { type: 'progress', phase: 'request', attempt: 1, at: 2 },
    { type: 'info', topic: 'auth', detail: 'bearer from TOKEN', at: 3 },
    { type: 'info', topic: 'auth', at: 3 },
    ...DRIFT_LEVELS.flatMap((level): StitchEvent[] => [
        {
            type: 'drift',
            finding: {
                level,
                path: 'items[].id',
                change: 'coerced',
                detail: 'string -> number',
                sample: 'items[3].id',
            },
            at: 4,
        },
        {
            type: 'drift',
            finding: { level, path: 'data.id', change: 'invalid' },
            at: 4,
        },
        {
            type: 'drift',
            finding: { level, path: 'x', change: 'undeclared', detail: '' },
            at: 4,
        },
    ]),
    { type: 'delta', chunk: { token: 'c' }, at: 5 },
    { type: 'result', data: { secret: 'd' }, status: 200, attempts: 1, at: 6 },
    {
        type: 'error',
        name: 'getUser',
        message: 'HTTP 503',
        status: 503,
        attempts: 3,
        errorType: 'StitchError',
        at: 7,
    },
    {
        type: 'error',
        name: 'getUser',
        message: 'fetch failed',
        attempts: 1,
        at: 7,
    },
    { type: 'done', ok: true, elapsed: 12, attempts: 1, at: 8 },
    { type: 'done', ok: false, elapsed: 99, attempts: 3, at: 8 },
];

/** Stable golden bytes: one call per line, an `undefined`-valued key kept visible. */
export function goldenLines(calls: unknown[]): string {
    const lines = calls.map((call) =>
        JSON.stringify(call, (_key, v: unknown) =>
            v === undefined ? '<undefined>' : v,
        ),
    );
    return `${lines.join('\n')}\n`;
}
