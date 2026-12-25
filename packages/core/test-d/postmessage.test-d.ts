// Type-level tests for the `postmessage` surface (ADR 0009): `request` infers its call argument
// from `opts.input` and its result from `opts.output`; `events` infers the collected PAYLOAD array
// from `opts.output`; `emit` resolves to `void`. We assert on the UNWRAPPED result via `output(...)`
// and on the call-ARGUMENT via `CallArg` (the `Stitch<…>`-bound / `expectType<Stitch<…>>` recursive-
// `with` quirk, same as the core inference tests in input-inference.test-d.ts).
import { channel } from '../src/postmessage';
import type {
    ChannelOptions,
    MessageTransport,
    OriginOptions,
    WindowChannelOptions,
} from '../src/postmessage';
import { type CallArg, output } from './_util';

import { expectAssignable, expectError, expectType } from 'tsd';
import { z } from 'zod';

// The awaited result of a stitch call, asserted directly off `ReturnType` — `output(...)` from
// `_util` carries an `S extends Stitch<unknown>` bound that (per its own note) rejects a stitch with
// a REQUIRED first arg (the recursive-`with` contravariance), so a required-`body` request/emit
// can't use it. `Awaited<ReturnType<S>>` unwraps `StitchResult<T>` to `T` with no such bound.
type Result<S extends (...args: never[]) => { then: unknown }> = Awaited<
    ReturnType<S>
>;

// A throwaway transport just to mint a channel for the type assertions (never executed).
const transport = null as unknown as MessageTransport;
const ch = channel.over(transport, { from: ['https://x.test'] });

// 1) request: result inferred from `opts.output`, call argument from `opts.input`.
const sum = ch.request('sum', {
    input: { body: z.object({ a: z.number(), b: z.number() }) },
    output: z.object({ total: z.number() }),
});
expectType<{ total: number }>(null as unknown as Result<typeof sum>); // result tracks opts.output
expectType<{ a: number; b: number }>(
    null as unknown as CallArg<typeof sum>['body'], // call arg tracks opts.input.body
);
expectError(sum({ body: { a: 1 } })); // missing `b`
expectError(sum({ body: { a: 1, b: 'two' } })); // `b` must be a number

// 2) request with NO output schema → result is unknown (no contract pinned); arg stays optional.
const bare = ch.request('ping');
expectType<unknown>(output(bare));

// 3) emit: result is void; call argument inferred from `opts.input`.
const log = ch.emit('log', {
    input: { body: z.object({ msg: z.string() }) },
});
expectType<void>(null as unknown as Result<typeof log>);
expectType<{ msg: string }>(null as unknown as CallArg<typeof log>['body']);
expectError(log({ body: { msg: 123 } })); // msg must be a string

// 4) events: result is the COLLECTED PAYLOAD ARRAY, typed from `opts.output`.
const ticks = ch.events('tick', {
    output: z.object({ n: z.number() }),
});
expectType<{ n: number }[]>(output(ticks)); // await ⇒ payload[] (no required arg → output() is fine)

// 5) events with NO output schema → unknown[] (the loose collected array).
const loose = ch.events('evt');
expectType<unknown[]>(output(loose));

// 6) a no-input request keeps a fully-OPTIONAL call argument (backward-compatible with StitchInput).
const noInput = ch.request('noop');
expectAssignable<CallArg<typeof noInput>>(undefined);

// 7) the origin policy is ONE envelope with a P12 scalar shorthand, and the shorthand is the
//    ordinary case — `origins: X` ≡ `origins: { to: X, from: [X] }`.
expectAssignable<WindowChannelOptions['origins']>('https://app.example.com');
expectAssignable<WindowChannelOptions['origins']>({
    to: 'https://app.example.com',
});
expectAssignable<WindowChannelOptions['origins']>({
    to: 'https://app.example.com',
    from: ['https://app.example.com', 'https://widget.example.com'],
});

// 8) `'*'` is unspellable on EITHER half — the trap `allowedOrigins: string | string[]` used to
//    let through, where the gate's literal `includes` silently dropped every inbound message.
expectError<WindowChannelOptions['origins']>('*');
expectError<WindowChannelOptions['origins']>({ to: '*' });
expectError<WindowChannelOptions['origins']>({
    to: 'https://app.example.com',
    from: '*',
});
expectError<ChannelOptions['from']>('*');
expectError<ChannelOptions['from']>(['https://a.test', '*']);

// 9) the envelope is not `{}`-constructible (P20/P15): `to` has no correct default.
expectError<WindowChannelOptions['origins']>({});
expectError<WindowChannelOptions['origins']>({ from: 'https://a.test' });

// 10) a dynamic origin must assert itself at the boundary — `location.origin` is `string`, and
//     that is the point: an unvalidated string is exactly what used to typecheck.
expectError<ChannelOptions['from']>(null as unknown as string);
expectAssignable<ChannelOptions['from']>(
    null as unknown as `https://${string}`,
);

// 11) `from` means ONE thing across the surface: `ChannelOptions.from` and the envelope's inbound
//     half are the same type, so a value authored for one builder is authored for the other. This
//     is what `origins` on both could not give — the two unions were INCOMPARABLE (an array is
//     legal on `channel.over`, a compile error on `channel.window`), so one token named two
//     value-spaces.
type ChannelFrom = ChannelOptions['from'];
type EnvelopeFrom = NonNullable<OriginOptions['from']>;
expectType<EnvelopeFrom>(null as unknown as ChannelFrom);
expectType<ChannelFrom>(null as unknown as EnvelopeFrom);

// …and `origins` is simply absent from `ChannelOptions`: the token appears only on the builder
// where a second dimension (`to`) exists, so there is no cross-surface spelling to get wrong.
expectError<ChannelOptions>({ origins: ['https://a.test'] });
expectAssignable<ChannelOptions>({ from: ['https://a.test'] });

// 12) the namespace is three PEERS and is NOT itself callable. P12 reserves a bare call for the
//     DOMINANT case, and the generic transport builder is the rare one (the README and every doc
//     reach for `channel.window`), so making it bare would invert the hierarchy.
expectType<typeof channel.over>(channel.over);
expectType<typeof channel.window>(channel.window);
expectType<typeof channel.port>(channel.port);
expectType<typeof channel.private>(channel.private);
// @ts-expect-error — `channel` is a namespace object, not a function: there is no bare call.
channel(transport, { from: ['https://x.test'] });

// 13) the ORIGIN-LESS builders take NO origin policy — the structural absence that discharges
//     CONTRACT.md P24 carve-out (b). An allow-list on a transport with no origin dimension could
//     never change one decision, and an inert option shaped like a security control is worse than
//     an asymmetry. `channel.over` is the GATED seam and keeps `from`; `channel.private` is the
//     ungated one and has no second parameter to get wrong.
expectError(channel.private(transport, { from: ['https://x.test'] }));
expectError(channel.over(transport));

// 14) the transport seam's `origin` is `string | null` — `null` is the OUT-OF-BAND claim "this
//     transport does not attribute origins", which only code can make. The non-breaking half of
//     that widening, pinned rather than asserted in a PR body: an implementor written against the
//     old `(data, origin: string) => void` handler still satisfies `MessageTransport`, because
//     `subscribe` is declared in method position (bivariant parameters) and the inner handler is
//     checked contravariantly.
expectAssignable<MessageTransport>({
    post: () => undefined,
    subscribe: (handler: (data: unknown, origin: string) => void) => {
        handler({}, 'https://x.test');
        return () => undefined;
    },
});
// The idiom that actually broke at runtime rather than at the type level: a transport that hands
// the demux `''` to mean "no origin dimension" — what the OLD JSDoc taught — still COMPILES. It
// now fails closed on a gated channel instead of being waved through, which is the migration
// hazard the CHANGELOG calls out.
expectAssignable<MessageTransport>({
    post: () => undefined,
    subscribe: (handler) => {
        handler({}, '');
        return () => undefined;
    },
});
// And the honest spelling type-checks too.
expectAssignable<MessageTransport>({
    post: () => undefined,
    subscribe: (handler) => {
        handler({}, null);
        return () => undefined;
    },
});

// `target`'s thunk may resolve to nothing, so a frame that is not mounted yet needs no cast.
const frame = null as unknown as { contentWindow: Window | null };
const origins = 'https://x.test';
channel.window({ target: () => frame.contentWindow, origins });
channel.window({ target: () => undefined as Window | undefined, origins });
// A bare `null` value would never get a peer, so only the thunk may be empty.
expectError(channel.window({ target: frame.contentWindow, origins }));
