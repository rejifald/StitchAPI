import { nestLoggerSink } from '../src';

import { conformance } from 'stitchapi/testing';
import { test } from 'vitest';

test('nestLoggerSink passes the TraceSink conformance kit', async () => {
    conformance.assert(
        await conformance.sink(() =>
            nestLoggerSink({
                error: () => undefined,
                warn: () => undefined,
                log: () => undefined,
            }),
        ),
    );
});
