import path from 'path';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

/**
 * Bundle the handler the way NodejsFunction does and inspect the output, so
 * CI fails if a native module or the credentials reader ever sneaks in.
 */
describe('Lambda bundle', () => {
  it('contains no SQLite and no credentials reader', async () => {
    const out = await build({
      entryPoints: [path.join(__dirname, '..', 'lambda', 'src', 'handler.ts')],
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'cjs',
      minify: true,
      external: ['@aws-sdk/*'],
      write: false,
      metafile: true,
    });
    const inputs = Object.keys(out.metafile!.inputs);
    const code = out.outputFiles[0].text;

    expect(inputs.some((f) => f.includes('better-sqlite3'))).toBe(false);
    expect(inputs.some((f) => f.endsWith('lib/db.ts'))).toBe(false);
    expect(inputs.some((f) => f.endsWith('lib/credentials.ts'))).toBe(false);
    // Drive times (OSRM) are part of the API now, like on the website.
    expect(inputs.some((f) => f.endsWith('lib/drivetime.ts'))).toBe(true);
    expect(code).not.toMatch(/credentials/i);
    expect(inputs.some((f) => f.endsWith('lib/adapters/foreup-core.ts'))).toBe(true);
    // Code + catalog + places + zips tables; Lambda allows 50 MB zipped / 250 MB unzipped.
    expect(out.outputFiles[0].contents.byteLength).toBeLessThan(10 * 1024 * 1024);
  });
});
