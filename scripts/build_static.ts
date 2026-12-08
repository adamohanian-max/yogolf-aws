/**
 * Build the real YoGolf UI as static files for the AWS S3 site:
 *   npm run build:static   ->  out/
 *
 * A static export cannot contain request-reading Route Handlers, and on AWS
 * those routes run in Lambda anyway (aws/lambda/src/handler.ts). So app/api is
 * moved aside for the build and always restored afterwards.
 */
import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const root = path.join(__dirname, '..');
const api = path.join(root, 'app', 'api');
const parked = path.join(root, '.api-parked-for-static-build');

if (fs.existsSync(parked)) {
  // A previous build was killed mid-way: put the routes back first.
  if (fs.existsSync(api)) throw new Error(`Both app/api and ${parked} exist; resolve manually.`);
  fs.renameSync(parked, api);
}

fs.renameSync(api, parked);
try {
  execSync('npx next build', {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, STATIC_EXPORT: '1', NEXT_TELEMETRY_DISABLED: '1' },
  });
} finally {
  fs.renameSync(parked, api);
}
console.log(`static site -> ${path.join(root, 'out')}`);
