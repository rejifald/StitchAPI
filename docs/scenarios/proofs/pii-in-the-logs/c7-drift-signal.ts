// C7 — the drift angle. When a vendor ADDS a PII field, does `drift()`'s `undeclared` finding give
// a usable "new field appeared" signal? And — the question that matters more — does the FINDING
// itself contain the PII value?
//
// The answer to the first is yes, with one hard precondition and one hard limit. The answer to the
// second is no, for SOFT drift (paths and kinds only, as ADR 0018 §4 claims) and for hard validation
// alike: `validationErrors` writes the rule that failed into `detail`, not the validator's message,
// so the wording of a message decides nothing. (g) measures it with a stock Zod 4 enum, whose message
// does not quote the value, and (h) with a custom message that does.
//
//   pnpm exec tsx docs/scenarios/proofs/pii-in-the-logs/c7-drift-signal.ts
import { drift, stitch } from '../../../../packages/core/src/index';
import { otlp } from '../../../../packages/core/src/otlp';
import type { OtelSpan } from '../../../../packages/core/src/otlp';
import { consoleSink, loggerSink } from '../../../../packages/core/src/trace';
import type {
    DriftFinding,
    DriftOptions,
    StitchConfig,
} from '../../../../packages/core/src/types';
import {
    BASE,
    SENTINELS,
    SSN,
    bytesOf,
    canary,
    captureLogger,
    captureStderr,
    collectingSink,
    fakeVendor,
    tempFileSink,
} from './canary';
import type { Sentinel } from './harness';
import {
    check,
    checkSeq,
    checkStr,
    finish,
    heading,
    leakRow,
    note,
    printLeakTable,
    resetLeakTable,
    scan,
} from './harness';
import { z } from './zod';

// The consumer contract: four fields, positively declared (C6's allowlist).
const SAFE = z.object({
    id: z.string(),
    plan: z.string(),
    profile: z.object({ locale: z.string() }),
    contacts: z.array(z.object({ label: z.string() })),
});

// The new field the vendor ships in a minor release. A distinct sentinel so its appearance in any
// destination is unambiguous.
const TAX_ID = 'taxid-canary-GB-4471';
const NEW_FIELD: readonly Sentinel[] = [
    { code: 'tax', value: TAX_ID, at: 'taxId (added by the vendor)' },
];

/** The vendor's response, one release later: the same record plus a tax identifier. */
function afterTheRelease(): Record<string, unknown> {
    const body = canary();
    return {
        ...body,
        taxId: TAX_ID,
        profile: { ...(body['profile'] as object), taxId: TAX_ID },
        contacts: (body['contacts'] as Record<string, unknown>[]).map((c) => ({
            ...c,
            taxId: TAX_ID,
        })),
    };
}

async function findingsFor(
    body: unknown,
    opts?: DriftOptions,
): Promise<DriftFinding[]> {
    const call = stitch({
        name: 'getCustomer',
        baseUrl: BASE,
        path: '/v1/customers/1',
        adapter: fakeVendor({ body }),
        output: drift(SAFE, opts ?? {}),
    });
    return (await call.inspect()).findings;
}

async function main(): Promise<void> {
    heading('C7 (a) — the baseline, before the vendor changed anything');
    const before = await findingsFor(canary());
    {
        checkSeq(
            'undeclared paths in the original response',
            before
                .filter((f) => f.change === 'undeclared')
                .map((f) => f.path)
                .sort(),
            [
                'contacts[].email',
                'email',
                'name',
                'note',
                'primaryContactMail',
                'profile.contact',
                'ssn',
            ],
        );
        note(
            'so the signal is NOISY at rest: seven findings on a response nobody changed. The "new field appeared" event has to be read as a DIFF against this, not as an alert',
        );
    }

    heading('C7 (b) — the vendor ships `taxId`: does anything notice?');
    const after = await findingsFor(afterTheRelease());
    {
        const beforePaths = new Set(before.map((f) => f.path));
        const added = after
            .filter((f) => !beforePaths.has(f.path))
            .map((f) => f.path)
            .sort();
        checkSeq('paths that are NEW this release', added, [
            'contacts[].taxId',
            'profile.taxId',
            'taxId',
        ]);
        check(
            'all three are `undeclared`',
            after
                .filter((f) => added.includes(f.path))
                .every((f) => f.change === 'undeclared'),
            true,
        );
        check(
            'at level `info` by default',
            after
                .filter((f) => added.includes(f.path))
                .every((f) => f.level === 'info'),
            true,
        );
        note(
            'the top-level finding',
            after.find((f) => f.path === 'taxId'),
        );
        note(
            'the array finding — summarised across elements (ADR 0017)',
            after.find((f) => f.path === 'contacts[].taxId'),
        );
        note(
            '→ YES, and it is precise: a top-level addition, an addition nested one level down, and an addition inside every array element are all reported separately, each with a path you can act on',
        );
    }

    heading('C7 (c) — does the FINDING carry the value? (the leak question)');
    {
        const row = leakRow(
            'the findings array',
            bytesOf(after),
            NEW_FIELD,
            'JSON of every DriftFinding',
        );
        check(
            '0 occurrences of the new value in any finding',
            row.hits.size,
            0,
        );
        checkSeq(
            'every `undeclared` detail is a KIND, never a value',
            [
                ...new Set(
                    after
                        .filter((f) => f.change === 'undeclared')
                        .map((f) => f.detail),
                ),
            ].sort(),
            [
                'all 2 elements: undeclared field (string)',
                'undeclared field (object)',
                'undeclared field (string)',
            ],
        );
        check(
            'and no PII sentinel either',
            scan(bytesOf(after), SENTINELS).size,
            0,
        );
    }

    heading('C7 (d) — and through every sink the finding reaches');
    {
        const cfg = {
            name: 'getCustomer',
            baseUrl: BASE,
            path: '/v1/customers/1',
            output: drift(SAFE, {}),
        } as StitchConfig;
        const sink = collectingSink();
        const a = stitch({
            ...cfg,
            adapter: fakeVendor({ body: afterTheRelease() }),
            trace: sink,
        });
        await a();
        const drifts = sink.events().filter((e) => e.type === 'drift');
        check('drift events on the spine', drifts.length, 10);
        leakRow('drift events (raw)', bytesOf(drifts), NEW_FIELD, '');

        const t = tempFileSink();
        const b = stitch({
            ...cfg,
            adapter: fakeVendor({ body: afterTheRelease() }),
            trace: t.sink,
        });
        await b();
        leakRow('fileSink', t.text(), NEW_FIELD, 'JSONL on disk');
        check(
            'the JSONL names the new path',
            t.text().includes('"path":"taxId"'),
            true,
        );
        t.cleanup();

        const cap = captureStderr();
        try {
            const c = stitch({
                ...cfg,
                adapter: fakeVendor({ body: afterTheRelease() }),
                trace: consoleSink(),
            });
            await c();
        } finally {
            cap.restore();
        }
        leakRow('consoleSink', cap.text(), NEW_FIELD, 'stderr');
        note(
            'the console line for the new field',
            cap
                .text()
                .replace(/\x1b\[\d+m/g, '')
                .split('\n')
                .find((l) => l.includes('taxId')),
        );

        const logger = captureLogger();
        const d = stitch({
            ...cfg,
            adapter: fakeVendor({ body: afterTheRelease() }),
            trace: loggerSink(logger),
        });
        await d();
        leakRow('loggerSink', logger.text(), NEW_FIELD, '');
        check(
            'the drift lines log at the finding level (`info`)',
            logger
                .lines()
                .filter(
                    (l) => l.level === 'info' && l.message.includes('drift'),
                ).length,
            10,
        );

        const spans: OtelSpan[] = [];
        const e = stitch({
            ...cfg,
            adapter: fakeVendor({ body: afterTheRelease() }),
            trace: otlp.sink({
                exporter: { export: (s) => void spans.push(...s) },
            }),
        });
        await e();
        leakRow('otlp.sink', bytesOf(spans), NEW_FIELD, '');
        check(
            'OTLP carries level/path/change but NOT the detail',
            bytesOf(spans).includes('stitch.drift.path'),
            true,
        );
        check(
            'the exported spans contain the string "drift.detail"',
            bytesOf(spans).includes('drift.detail'),
            false,
        );

        const tally = printLeakTable(NEW_FIELD);
        console.log(
            `\n  the new field's VALUE reaches ${tally.leaking} of ${tally.leaking + tally.clean} destinations. Its NAME reaches all of them.`,
        );
        check("no destination carries the new field's value", tally.leaking, 0);
        resetLeakTable();
    }

    heading('C7 (e) — the precondition: no `output`, no signal');
    {
        const call = stitch({
            name: 'getCustomer',
            baseUrl: BASE,
            path: '/v1/customers/1',
            adapter: fakeVendor({ body: afterTheRelease() }),
        });
        const w = await call.inspect();
        check(
            'with no `output` schema, findings on the SAME changed response',
            w.findings.length,
            0,
        );
        const bare = stitch({
            name: 'getCustomer',
            baseUrl: BASE,
            path: '/v1/customers/1',
            adapter: fakeVendor({ body: afterTheRelease() }),
            output: SAFE,
        });
        const w2 = await bare.inspect();
        check(
            'with a plain `output` schema but no `drift()` wrapper',
            w2.findings.length,
            0,
        );
        note(
            '→ drift is schema-ANCHORED (ADR 0015): the diff is `raw` vs the VALIDATED value, so with nothing declared there is nothing to diff and the addition is invisible. The "vendor added a PII field" alarm is available only to a project that already wrote the allowlist — which means C7 does not stand alone, it is a property of C6',
        );
    }

    heading('C7 (f) — the limit: `undeclared` cannot be made fatal');
    {
        // `DriftOptions.level` is 'warn' | 'info' | 'verbose' — 'error' is deliberately not in it,
        // and
        // the JSDoc says so: "Soft drift is always non-fatal; to fail on a change, make the field
        // required/strict in the schema". Measured through a cast, so the runtime behaviour is on
        // the record rather than inferred from the type.
        const findings = await findingsFor(afterTheRelease(), {
            level: { undeclared: 'error' },
        } as unknown as DriftOptions);
        check(
            'a re-level to `error` IS honoured at runtime …',
            findings.filter((f) => f.path === 'taxId' && f.level === 'error')
                .length,
            1,
        );
        const call = stitch({
            name: 'getCustomer',
            baseUrl: BASE,
            path: '/v1/customers/1',
            adapter: fakeVendor({ body: afterTheRelease() }),
            output: drift(SAFE, {
                level: { undeclared: 'error' },
            } as unknown as DriftOptions),
        });
        const out = await call.safe();
        check('… and it DOES fail the call', out.ok, false);
        check(
            'with the contract-violation message',
            out.error?.message,
            'contract violation (drift)',
        );
        note(
            '→ NOT IN THE CLAIMS, and it cuts against the documentation. `Exclude<DriftLevel, \'error\'>` excludes `error` and the JSDoc states "soft drift is always non-fatal", but the runtime path (`resolveLevel` → `levelOf` → `if (finding.level === \'error\') fatal = true`) has no guard: a `level` map that names `error` is a TYPE error and a working kill-switch. Either the type should admit it as a documented "fail on any new field" hatch, or the runtime should reject it — right now it is a fail-closed behaviour reachable only by a cast',
        );
    }

    heading(
        "C7 (g) — a HARD finding's `detail` is the rule that failed, measured with a stock Zod 4 enum",
    );
    {
        // ADR 0018 §4: "`detailFor` emits kinds only, never values … so `findings` never leak a
        // secret even when `redact` is off." `detailFor` produces the three SOFT kinds. Hard failures
        // go through `validationErrors` (drift.ts), which writes the rule the validator names beside
        // its text (Zod's `code` and `expected`), so §4 holds for both halves. Here the validator's
        // message is value-free anyway; (h) is the same measurement with one that is not.
        const ENUMED = z.object({
            id: z.string(),
            plan: z.enum(['enterprise', 'free']),
        });
        const vendorSentBadPlan = { id: 'cus_7Q2', plan: SSN };
        const probe = stitch({
            name: 'getCustomer',
            baseUrl: BASE,
            path: '/v1/customers/1',
            adapter: fakeVendor({ body: vendorSentBadPlan }),
            output: ENUMED,
        });
        const w = await probe.inspect();
        const invalid = w.findings.find((f) => f.change === 'invalid');
        check('there is a hard `invalid` finding', invalid !== undefined, true);
        checkStr(
            'its `detail` is the rule, not the message',
            invalid?.detail ?? '',
            'invalid_value: received string',
        );
        check(
            'and it does NOT contain the received value',
            (invalid?.detail ?? '').includes(SSN),
            false,
        );

        const t = tempFileSink();
        const a = stitch({
            name: 'getCustomer',
            baseUrl: BASE,
            path: '/v1/customers/1',
            adapter: fakeVendor({ body: vendorSentBadPlan }),
            output: ENUMED,
            trace: t.sink,
        });
        await a.safe();
        const fileRow = leakRow(
            'fileSink — stock Zod 4 enum',
            t.text(),
            SENTINELS,
            'JSONL on disk',
        );
        check('the JSONL stays clean', fileRow.hits.size, 0);
        t.cleanup();

        const cap = captureStderr();
        try {
            const b = stitch({
                name: 'getCustomer',
                baseUrl: BASE,
                path: '/v1/customers/1',
                adapter: fakeVendor({ body: vendorSentBadPlan }),
                output: ENUMED,
                trace: consoleSink(),
            });
            await b.safe();
        } finally {
            cap.restore();
        }
        const consoleRow = leakRow(
            'consoleSink — stock Zod 4 enum',
            cap.text(),
            SENTINELS,
            'stderr — the sink C1 measured at 0/7',
        );
        check('consoleSink stays clean too', consoleRow.hits.size, 0);
        note(
            'the stderr line',
            cap
                .text()
                .replace(/\x1b\[\d+m/g, '')
                .split('\n')
                .find((l) => l.includes('drift')),
        );

        const logger = captureLogger();
        const c = stitch({
            name: 'getCustomer',
            baseUrl: BASE,
            path: '/v1/customers/1',
            adapter: fakeVendor({ body: vendorSentBadPlan }),
            output: ENUMED,
            trace: loggerSink(logger),
        });
        await c.safe();
        const loggerRow = leakRow(
            'loggerSink — stock Zod 4 enum',
            logger.text(),
            SENTINELS,
            'the messages handed to pino/winston',
        );
        check('and loggerSink', loggerRow.hits.size, 0);

        const spans: OtelSpan[] = [];
        const d = stitch({
            name: 'getCustomer',
            baseUrl: BASE,
            path: '/v1/customers/1',
            adapter: fakeVendor({ body: vendorSentBadPlan }),
            output: ENUMED,
            trace: otlp.sink({
                exporter: { export: (s) => void spans.push(...s) },
            }),
        });
        await d.safe();
        const otlpRow = leakRow(
            'otlp.sink — stock Zod 4 enum',
            bytesOf(spans),
            SENTINELS,
            'OTLP exports level/path/change only',
        );
        check('OTLP too — it drops `detail` regardless', otlpRow.hits.size, 0);
        note(
            '→ all four sinks measure 0 of 7, and `detail` reads `invalid_value: received string`. The text of the message (`Invalid option: expected one of …`) is not in a finding; `validate(schema, value)` returns it to a caller that wants it',
        );
    }

    heading(
        'C7 (h) — the wording of a message decides nothing: a validator that echoes the value',
    );
    {
        // Same body, same failing slot, but the schema's message embeds the received value, as any
        // custom refine/check message can. A finding holds no text of the validator's, so no sink
        // may see the value.
        const ECHOING = z.object({
            id: z.string(),
            plan: z.string().refine((v) => v === 'enterprise' || v === 'free', {
                error: (iss) =>
                    `unexpected plan, received ${String(iss.input)}`,
            }),
        });
        const vendorSentBadPlan = { id: 'cus_7Q2', plan: SSN };
        const probe = stitch({
            name: 'getCustomer',
            baseUrl: BASE,
            path: '/v1/customers/1',
            adapter: fakeVendor({ body: vendorSentBadPlan }),
            output: ECHOING,
        });
        const w = await probe.inspect();
        const invalid = w.findings.find((f) => f.change === 'invalid');
        check('there is a hard `invalid` finding', invalid !== undefined, true);
        check(
            'and its `detail` does NOT contain the received value',
            (invalid?.detail ?? '').includes(SSN),
            false,
        );
        note('the finding detail', invalid?.detail);

        const t = tempFileSink();
        const a = stitch({
            name: 'getCustomer',
            baseUrl: BASE,
            path: '/v1/customers/1',
            adapter: fakeVendor({ body: vendorSentBadPlan }),
            output: ECHOING,
            trace: t.sink,
        });
        await a.safe();
        const fileRow = leakRow(
            'fileSink — echoing validator',
            t.text(),
            SENTINELS,
            'JSONL on disk',
        );
        check('the JSONL stays clean', fileRow.hits.size, 0);
        t.cleanup();

        const cap = captureStderr();
        try {
            const b = stitch({
                name: 'getCustomer',
                baseUrl: BASE,
                path: '/v1/customers/1',
                adapter: fakeVendor({ body: vendorSentBadPlan }),
                output: ECHOING,
                trace: consoleSink(),
            });
            await b.safe();
        } finally {
            cap.restore();
        }
        const consoleRow = leakRow(
            'consoleSink — echoing validator',
            cap.text(),
            SENTINELS,
            'stderr — the sink C1 measured at 0/7',
        );
        check('consoleSink stays clean too', consoleRow.hits.size, 0);
        note(
            'the stderr line',
            cap
                .text()
                .replace(/\x1b\[\d+m/g, '')
                .split('\n')
                .find((l) => l.includes('drift')),
        );

        const logger = captureLogger();
        const c = stitch({
            name: 'getCustomer',
            baseUrl: BASE,
            path: '/v1/customers/1',
            adapter: fakeVendor({ body: vendorSentBadPlan }),
            output: ECHOING,
            trace: loggerSink(logger),
        });
        await c.safe();
        const loggerRow = leakRow(
            'loggerSink — echoing validator',
            logger.text(),
            SENTINELS,
            'the messages handed to pino/winston',
        );
        check('and loggerSink', loggerRow.hits.size, 0);

        const spans: OtelSpan[] = [];
        const d = stitch({
            name: 'getCustomer',
            baseUrl: BASE,
            path: '/v1/customers/1',
            adapter: fakeVendor({ body: vendorSentBadPlan }),
            output: ECHOING,
            trace: otlp.sink({
                exporter: { export: (s) => void spans.push(...s) },
            }),
        });
        await d.safe();
        const otlpRow = leakRow(
            'otlp.sink — echoing validator',
            bytesOf(spans),
            SENTINELS,
            'OTLP exports level/path/change only',
        );
        check('OTLP too — it drops `detail` regardless', otlpRow.hits.size, 0);
        note(
            "→ ADR 0018 §4 holds without a condition: `findings` never carry a value, for the three SOFT kinds (`detailFor`) and for the HARD kind (`validationErrors`, which writes `iss.rule`). A finding is metadata by classification, and the schema library's wording cannot change that. The message itself stays available to a caller that asks: `validate(schema, value)` for a response, `err.cause.issues` for a rejected input",
        );
    }

    const hard = printLeakTable(SENTINELS);
    console.log(
        `\n  hard-validation finding detail: ${hard.leaking} of ${hard.leaking + hard.clean} destinations carry the received VALUE.`,
    );
    check(
        'no destination carries the received value, behind either validator',
        hard.leaking,
        0,
    );

    finish(
        'C7',
        "CONFIRMED for the soft signal, with two qualifications, and the hard path carries no value either. The signal works and is precise: when the vendor adds `taxId` at the top level, one level down, and inside every array element, `drift()` emits exactly three NEW `undeclared` findings — `taxId`, `profile.taxId`, `contacts[].taxId` — at level `info`, and the finding contains NO value (0 of 1 new-field sentinel and 0 of 7 PII sentinels across the findings array, the raw drift events, the JSONL, stderr, the logger and OTLP). Qualification one: the signal is noisy at rest — the same schema produces 7 `undeclared` findings on the UNCHANGED response, so \"a new field appeared\" is a diff against a baseline, not an alert. Qualification two: it is schema-anchored, so with no `output` (or with `output` but no `drift()` wrapper) the same changed response yields 0 findings — C7 is a property of C6, not an independent safety net. A limit worth recording: `level: { undeclared: 'error' }` is a TYPE error (`Exclude<DriftLevel, 'error'>` excludes `error`, and the JSDoc says soft drift is always non-fatal) but a WORKING kill-switch at runtime — through a cast it re-levels the finding and fails the call. And the hard path: ADR 0018 §4 claims `findings` never leak a secret, and it holds for both halves. A soft finding's `detail` is kinds only; a hard one's is the rule that failed and the type that arrived (`invalid_value: received string`), because `validationErrors` does not copy the validator's message. Measured twice, with a stock Zod 4 enum and with a custom message that quotes the received value: the JSONL file, `consoleSink`, `loggerSink` and OTLP carry 0 of 7 in both",
    );
}

void main();
