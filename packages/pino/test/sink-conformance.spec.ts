import { pinoSink } from '../src';

import { conformance } from 'stitchapi/testing';
import { test } from 'vitest';

test('pinoSink passes the TraceSink conformance kit', async () => {
    conformance.assert(
        await conformance.sink(() =>
            pinoSink({
                error: () => undefined,
                warn: () => undefined,
                info: () => undefined,
                debug: () => undefined,
                trace: () => undefined,
            }),
        ),
    );
});
