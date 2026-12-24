import { fastifyLoggerSink } from '../src';

import { conformance } from 'stitchapi/testing';
import { test } from 'vitest';

test('fastifyLoggerSink passes the TraceSink conformance kit', async () => {
    conformance.assert(
        await conformance.sink(() =>
            fastifyLoggerSink({
                error: () => undefined,
                warn: () => undefined,
                info: () => undefined,
                debug: () => undefined,
            }),
        ),
    );
});
