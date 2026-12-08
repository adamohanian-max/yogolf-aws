import path from 'path';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

/**
 * Bundle the handler the way NodejsFunction does and inspect the output, so
 * CI fails if a native module or the credentials reader ever sneaks in.
 */
describe('Lambda bundle', () => {
  it('contains no SQLite, no credentials reader and no drive-time code', async () => {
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
    expect(inputs.some((f) => f.endsWith('lib/drivetime.ts'))).toBe(false);
    expect(code).not.toMatch(/credentials/i);
    expect(inputs.some((f) => f.endsWith('lib/adapters/foreup-core.ts'))).toBe(true);
    expect(out.outputFiles[0].contents.byteLength).toBeLessThan(5 * 1024 * 1024);
  });
});
