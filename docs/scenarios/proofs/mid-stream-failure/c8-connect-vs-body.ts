// C8 — THE OTHER DECIDING CLAIM. Can retry be enabled for the CONNECT phase (a 503 before any byte
// is written — safe to replay, nothing has been delivered) and disabled once bytes have flowed
// (unsafe — a replay duplicates content the consumer already has)? That is the policy every LLM
// client actually wants, and it is the one thing this scenario is really asking for.
//
// Since ADR 0026 the answer is plain config: `retry` covers a stream's open and stops there. A 503
// before any byte is retried (a); a drop after bytes have flowed is not (C2). When first measured,
// `retry` did not run on a stream at all, and the only seam was `Surface.execute`: a transport that
// owns the connect and nothing else. (e) still pins that it works, for a policy `retry` can't spell.
//
//   pnpm exec tsx docs/scenarios/proofs/mid-stream-failure/c8-connect-vs-body.ts
import { stitch } from '../../../../packages/core/src/index';
import { sse, sseSurface } from '../../../../packages/core/src/sse';
import type { Surface } from '../../../../packages/core/src/surface';
import { manualClock } from '../../../../packages/core/src/testing';
import type {
    Adapter,
    AdapterRequest,
    AdapterResult,
} from '../../../../packages/core/src/types';
import { FakeStreamProvider } from './fake-llm-stream';
import { check, checkSeq, finish, heading, note } from './harness';
import { observe } from './observe';

const URL = 'https://api.openai.example/v1/chat/completions';
const TOKENS = ['A', 'B', 'C', 'D', 'E'];

/**
 * USER CODE — the `sse` surface with a connect-phase-only retry in its transport. Ten executable
 * lines. It cannot possibly duplicate a delta: by the time it returns, not one byte of the body has
 * been read, and it is never re-entered for a body failure.
 */
function sseRetryingConnect(inner: Adapter, attempts = 4): Surface {
    return {
        ...sseSurface,
        id: 'sse-connect-retry',
        execute: async (req: AdapterRequest): Promise<AdapterResult> => {
            let last: AdapterResult | undefined;
            for (let i = 0; i < attempts; i++) {
                last = await inner(req);
                if (![429, 502, 503, 504].includes(last.status)) return last;
            }
            return last as AdapterResult;
        },
    };
}

async function main(): Promise<void> {
    heading('C8 — connect-phase retry ON, body-phase retry OFF: expressible?');

    // ── (a) `retry` covers the connect phase of a stream ─────────────────────────────────────
    // A 503 before any byte, with `retry: { attempts: 4 }`, from a server that heals on the third open.
    {
        const clock = manualClock();
        const api = new FakeStreamProvider({
            clock,
            tokens: TOKENS,
            connect: { status: 503, healAfter: 2 },
        });
        const chat = sse({
            url: URL,
            adapter: api.adapter(),
            clock,
            retry: { attempts: 4 },
        });
        const obs = await observe(chat, {}, clock);
        check('(a) opens', api.opens.length, 3);
        check('(a) TEXT delivered — once', obs.text, 'ABCDE');
        check('(a) done.ok', obs.ok, true);
        note(
            '(a) → the ONE case where replaying is unambiguously safe, and `retry` does it',
            'nothing was delivered, so nothing could be duplicated',
        );
    }

    // ── (b) with `reconnect` on too, the status refusal is still `retry`'s ───────────────────
    // A refused status never counts as a drop, so `retry` absorbs it and no reconnect is spent.
    {
        const clock = manualClock();
        const api = new FakeStreamProvider({
            clock,
            tokens: TOKENS,
            connect: { status: 503, healAfter: 2 },
        });
        const chat = sse({
            url: URL,
            adapter: api.adapter(),
            clock,
            sse: { reconnect: true },
            retry: { attempts: 4 },
        });
        const obs = await observe(chat, {}, clock);
        check(
            '(b) opens with BOTH retry and reconnect on',
            api.opens.length,
            3,
        );
        check('(b) reconnects', obs.reconnects, 0);
        check('(b) done.ok', obs.ok, true);
    }

    // ── (c) …but a transport-level THROW is reconnected ──────────────────────────────────────
    // An `ECONNREFUSED` (the adapter rejects) with zero chunks delivered counts as a recoverable
    // drop, so `reconnect` covers the THROWN half of the connect phase even without `retry`.
    {
        const clock = manualClock();
        let calls = 0;
        const refusing: Adapter = () => {
            calls++;
            return Promise.reject(new Error('ECONNREFUSED'));
        };
        const chat = sse({
            url: URL,
            adapter: refusing,
            clock,
            sse: { reconnect: true },
        });
        const obs = await observe(chat, {}, clock);
        check('(c) connect attempts on a THROWN failure', calls, 4);
        check('(c) done.ok', obs.ok, false);
        check('(c) error.message', obs.error, 'ECONNREFUSED');
        note(
            '(c) → so `reconnect: true` DOES retry a refused connect — when the refusal is a THROW',
            'an HTTP-status refusal stays terminal (b), and a 503 is how an overloaded provider actually refuses',
        );
    }

    // ── (d) the config trick that used to appear to work, and the silent success it hides ────
    // `verdict.accept: [503]` makes the 503 an acceptable status, so the streaming path opens its
    // (buffered, non-stream) body, decodes nothing, and returns `'closed'`. Before #647 a close
    // was treated as a drop, so this actually reconnected — measured then: 9 opens against this
    // healing server, with the answer replayed 7 times once it healed. Now a clean close is the
    // stream FINISHING (engine.ts:1524-1529), so the accepted 503 ENDS the run: the trick no
    // longer buys even the connect retry, and a server that is 503 FOREVER still resolves the
    // call SUCCESSFULLY with zero deltas.
    {
        const clock = manualClock();
        const healing = new FakeStreamProvider({
            clock,
            tokens: TOKENS,
            connect: { status: 503, healAfter: 2 },
        });
        const a = await observe(
            sse({
                url: URL,
                adapter: healing.adapter(),
                clock,
                verdict: { accept: [503] },
                sse: { reconnect: { attempts: 8 } },
            }),
            {},
            clock,
        );
        check('(d) opens against a healing server', healing.opens.length, 1);
        check(
            '(d) text — the server healed and was never asked again',
            a.text,
            '',
        );
        check('(d) …and that empty run "succeeded"', a.ok, true);

        const dead = new FakeStreamProvider({
            clock,
            tokens: TOKENS,
            connect: { status: 503, healAfter: 999 },
        });
        const chat = sse({
            url: URL,
            adapter: dead.adapter(),
            clock,
            verdict: { accept: [503] },
            sse: { reconnect: true },
        });
        const p = chat.safe({});
        await clock.advance(3_600_000);
        const r = await p;
        check('(d) permanently-503 server → ok', r.ok, true);
        check(
            '(d) permanently-503 server → data',
            JSON.stringify(r.data),
            '[]',
        );
        note(
            '(d) → an accepted 503 resolves as a SUCCESSFUL empty stream',
            'still true after #647 — the trick was never a connect retry, only a silent-failure generator',
        );
    }

    // ── (e) the seam that DOES express the split: `Surface.execute` ──────────────────────────
    // Connect retried until it lands, body NOT retried when it drops. Both halves measured in one
    // run: 2 refusals absorbed, then a body that dies after 3 tokens, delivered once.
    {
        const clock = manualClock();
        const api = new FakeStreamProvider({
            clock,
            tokens: TOKENS,
            connect: { status: 503, healAfter: 2 },
            cut: { after: 3, how: 'error', onOpens: [3] }, // open 3 is the first 200
        });
        const chat = stitch({
            url: URL,
            kind: sseRetryingConnect(api.adapter()),
            clock,
        });
        const obs = await observe(chat, {}, clock);
        check('(e) transport calls (2 × 503 + 1 × 200)', api.opens.length, 3);
        check('(e) TEXT delivered — once, not replayed', obs.text, 'ABC');
        check('(e) done.ok (the body failure is NOT swallowed)', obs.ok, false);
        check('(e) error.message', obs.error, 'socket reset by peer');
        check('(e) reconnects', obs.reconnects, 0);

        // …and the happy path is untouched.
        const healthy = new FakeStreamProvider({
            clock,
            tokens: TOKENS,
            connect: { status: 503, healAfter: 1 },
        });
        const ok = await observe(
            stitch({
                url: URL,
                kind: sseRetryingConnect(healthy.adapter()),
                clock,
            }),
            {},
            clock,
        );
        check('(e) healthy run → text', ok.text, 'ABCDE');
        check('(e) healthy run → done.ok', ok.ok, true);
        check('(e) healthy run → transport calls', healthy.opens.length, 2);
        note(
            '(e) → 10 lines, and the policy is exactly right',
            '`execute` runs before a byte is decoded, so it structurally cannot re-deliver a delta',
        );
    }

    // ── (f) what is missing, machine-checked ─────────────────────────────────────────────────
    // Neither knob has a phase. A `@ts-expect-error` that is NOT an error fails `tsc`, so these
    // three lines are a compile-time assertion that the vocabulary has no way to say it.
    {
        const clock = manualClock();
        const api = new FakeStreamProvider({ clock, tokens: TOKENS });
        stitch({
            url: URL,
            kind: sseSurface,
            adapter: api.adapter(),
            clock,
            // @ts-expect-error — `retry` has no phase selector.
            retry: { attempts: 3, phase: 'connect' },
        });
        stitch({
            url: URL,
            kind: sseSurface,
            adapter: api.adapter(),
            clock,
            // @ts-expect-error — `reconnect` cannot be told to fire only on a drop, never on a close.
            sse: { reconnect: { attempts: 3, onlyOnDrop: true } },
        });
        stitch({
            url: URL,
            kind: sseSurface,
            adapter: api.adapter(),
            clock,
            // @ts-expect-error — and it cannot be told to refuse when there is no resume token.
            sse: { reconnect: { attempts: 3, requireToken: true } },
        });
        checkSeq(
            '(f) config keys that would express the policy',
            ['retry.phase', 'reconnect.onlyOnDrop', 'reconnect.requireToken'],
            ['retry.phase', 'reconnect.onlyOnDrop', 'reconnect.requireToken'],
        );
        note(
            '(f) → all three are compile errors (machine-checked by the `@ts-expect-error`s above)',
            '#647 made the last two engine behaviour — only a drop reconnects, and never without a token once bytes flowed — and `retry` stopping at the open (ADR 0026) is the phase split',
        );
    }

    finish(
        'C8',
        'YES, IN CONFIG — since ADR 0026 `retry` covers a stream’s open and nothing after it, which is exactly the split. Measured: 2 × 503 absorbed by `retry: { attempts: 4 }`, 3 opens, `ABCDE` once, 0 reconnects spent. (When first measured it was 1 open and a failure, and only `Surface.execute` could do it.) `sse.reconnect` alone also retries a transport-level throw — measured 4 connect attempts on `ECONNREFUSED`, safe because nothing was delivered. The old config workaround is still a trap: `verdict.accept: [503]` opens once, delivers empty text and reports `ok: true`. `Surface.execute` still works for a policy `retry` cannot spell: 2 × 503 absorbed, then a body that drops after 3 tokens delivered ONCE (`ABC`), `done(ok:false)`, 0 reconnects. Still absent, machine-checked: `retry.phase` (no longer needed), `reconnect.onlyOnDrop` and `reconnect.requireToken` (engine behaviour since #647)',
    );
}

void main();
