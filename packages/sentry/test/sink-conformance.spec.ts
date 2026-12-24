import { sentrySink } from '../src';

import { conformance } from 'stitchapi/testing';
import { test } from 'vitest';

test('sentrySink passes the TraceSink conformance kit', async () => {
    conformance.assert(
        await conformance.sink(() =>
            sentrySink({
                addBreadcrumb: () => undefined,
                captureMessage: () => undefined,
            }),
        ),
    );
});
