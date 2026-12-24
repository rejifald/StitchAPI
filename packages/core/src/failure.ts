// The one mapping from a failed stitch to an HTTP reply, shared by every host: the public
// `stitchapi/http-error` (which the six `@stitchapi/*` hosts write), the error frame of
// `stitchapi/sse-emit`, and `stitch serve`. Edge-safe: no `node:*`, so it carries its own table of
// reason phrases instead of `node:http`'s.
import { type StitchEvent, isStitchError } from './types';

/** The terminal `error` event a stitch stream emits: carries `message`, `status`, `attempts`. */
export type StitchErrorEvent = Extract<StitchEvent, { type: 'error' }>;

/** The error a stitch throws on failure, as a host sees it. */
export type StitchErrorLike = Error & {
    /** The upstream's status, when it answered. */
    status?: number;
    /** How long the upstream asked to wait, in ms (a `RateLimitError`). */
    retryAfter?: number;
};

/**
 * True when `err` is the error a stitch throws on failure: a `StitchError` or any subclass
 * (`RateLimitError` included), from any copy of `stitchapi`, or an `Error` merely named after one.
 *
 * The name fallback is fail-safe. An error from a copy older than core's brand, or a lookalike,
 * would otherwise reach the framework's own handler, which may echo the message. Recognising too
 * much only redacts more. Use core's `isStitchError` where that trade is wrong.
 */
export function isStitchFailure(err: unknown): err is StitchErrorLike {
    return (
        isStitchError(err) ||
        (err instanceof Error &&
            (err.name === 'StitchError' || err.name === 'RateLimitError'))
    );
}

/** What a client is told about a failed stitch. The same three choices on every host. */
export interface StitchErrorOptions {
    /**
     * The HTTP status to answer with. Default `502 Bad Gateway` for **every** upstream failure, so
     * an upstream's own `401` or `404` is never mistaken for yours. Override with a number, or a
     * function: pass the upstream status through with `(e) => e.status ?? 502`, or remap one code
     * (`(e) => (e.status === 429 ? 429 : 502)`). Anything but an integer from 400 to 599 is answered
     * as `502`: a failure can carry a success status (a `200` whose body broke the contract).
     */
    status?: number | ((err: StitchErrorLike) => number);
    /**
     * Send the error's raw message instead of the reason phrase. **Default `false`**: a raw message
     * can name internal hosts (`getaddrinfo ENOTFOUND payments.internal.corp`) or repeat the
     * upstream's own wording. Turn it on when the callers are trusted.
     */
    disclose?: boolean;
    /**
     * Shape the whole body yourself; receives the answered status alongside the error. Default:
     * `{ error: { status, message } }`, where `message` is the reason phrase for `status`.
     */
    body?: (err: StitchErrorLike, status: number) => unknown;
}

/** A reply ready to be written: a host adds nothing to it. */
export interface FailureReply {
    status: number;
    /** `content-type`, and `retry-after` when the failure says how long to wait. */
    headers: Record<string, string>;
    /** The JSON value of the body. */
    body: unknown;
}

// Every registered 4xx and 5xx (RFC 9110 and the IANA registry).
const REASONS: Record<number, string> = {
    400: 'Bad Request',
    401: 'Unauthorized',
    402: 'Payment Required',
    403: 'Forbidden',
    404: 'Not Found',
    405: 'Method Not Allowed',
    406: 'Not Acceptable',
    407: 'Proxy Authentication Required',
    408: 'Request Timeout',
    409: 'Conflict',
    410: 'Gone',
    411: 'Length Required',
    412: 'Precondition Failed',
    413: 'Payload Too Large',
    414: 'URI Too Long',
    415: 'Unsupported Media Type',
    416: 'Range Not Satisfiable',
    417: 'Expectation Failed',
    418: "I'm a Teapot",
    421: 'Misdirected Request',
    422: 'Unprocessable Entity',
    423: 'Locked',
    424: 'Failed Dependency',
    425: 'Too Early',
    426: 'Upgrade Required',
    428: 'Precondition Required',
    429: 'Too Many Requests',
    431: 'Request Header Fields Too Large',
    451: 'Unavailable For Legal Reasons',
    500: 'Internal Server Error',
    501: 'Not Implemented',
    502: 'Bad Gateway',
    503: 'Service Unavailable',
    504: 'Gateway Timeout',
    505: 'HTTP Version Not Supported',
    506: 'Variant Also Negotiates',
    507: 'Insufficient Storage',
    508: 'Loop Detected',
    509: 'Bandwidth Limit Exceeded',
    510: 'Not Extended',
    511: 'Network Authentication Required',
};

/** The reason phrase for `status`, or `Error` for one nobody registered. */
export const reasonPhrase = (status: number): string =>
    REASONS[status] ?? 'Error';

// `Retry-After` in whole seconds, from ms. Dropped when the value is not finite and clamped to a day
// otherwise, so the header is always a valid delta-seconds (a 22-digit upstream value would
// stringify as `1e+21`).
const MAX_RETRY_AFTER_SECONDS = 86_400;
const retryAfterSeconds = (ms: number): string =>
    String(
        Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(0, Math.ceil(ms / 1000))),
    );

/** Spelled as Express and Fastify spell it, so the header is the same on every host. */
export const JSON_HEADERS = {
    'content-type': 'application/json; charset=utf-8',
};

/**
 * A failure reply in the shared shape that is about no stitch in particular: a request the server
 * refuses itself, or an error it did not expect. `message` defaults to the reason phrase.
 */
export function genericReply(
    status: number,
    message: string = reasonPhrase(status),
    retryAfter?: number,
): FailureReply {
    return {
        status,
        headers: {
            ...JSON_HEADERS,
            ...(Number.isFinite(retryAfter) && {
                'retry-after': retryAfterSeconds(retryAfter as number),
            }),
        },
        body: { error: { status, message } },
    };
}

/**
 * Map a failed stitch to the reply to write, or `undefined` when `err` is not a stitch failure, so
 * the host can treat it as it treats any other error.
 *
 * ```ts
 * const reply = failureReply(err);
 * if (!reply) throw err;
 * return new Response(JSON.stringify(reply.body), reply);
 * ```
 */
export function failureReply(
    err: unknown,
    options: StitchErrorOptions = {},
): FailureReply | undefined {
    if (!isStitchFailure(err)) return undefined;
    const { status: pick = 502, disclose, body } = options;
    const picked = typeof pick === 'function' ? pick(err) : pick;
    const status =
        Number.isInteger(picked) && picked >= 400 && picked <= 599
            ? picked
            : 502;
    const reply = genericReply(
        status,
        disclose ? err.message : undefined,
        err.retryAfter,
    );
    return body ? { ...reply, body: body(err, status) } : reply;
}

/**
 * A thrown value as the `error` event the engine would have sent, so an error shaper reads the same
 * fields however the failure arrived. `attempts` is unknown here: 0.
 */
export function toErrorEvent(reason: unknown): StitchErrorEvent {
    const e: StitchErrorLike =
        reason instanceof Error ? reason : new Error(String(reason));
    return {
        type: 'error',
        name: e.name,
        message: e.message,
        ...(e.status !== undefined && { status: e.status }),
        ...(e.retryAfter !== undefined && { retryAfter: e.retryAfter }),
        attempts: 0,
        at: Date.now(),
    };
}
