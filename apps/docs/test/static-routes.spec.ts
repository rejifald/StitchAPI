// A route handler that lists its paths ahead serves only those paths, so a made-up URL
// costs a 404 and not a render that is then kept.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const app = join(__dirname, '../app');
const routes = readdirSync(app, { recursive: true, encoding: 'utf8' })
    .filter((file) => /(^|\/)route\.tsx?$/.test(file))
    .filter((file) =>
        readFileSync(join(app, file), 'utf8').includes('generateStaticParams'),
    );

it('finds the static route handlers', () => {
    expect(routes.length).toBeGreaterThanOrEqual(3);
});

it.each(routes)('%s serves only its static paths', (file) => {
    expect(readFileSync(join(app, file), 'utf8')).toMatch(
        /^export const dynamicParams = false;$/m,
    );
});
