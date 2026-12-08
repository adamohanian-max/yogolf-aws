#!/usr/bin/env node
import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { App } from 'aws-cdk-lib';
import { YoGolfStack } from '../lib/yogolf-stack';

const repoRoot = path.join(__dirname, '..', '..');

/**
 * Build the real website (Next.js static export -> ../out) so `cdk deploy`
 * stays one command. CI and unit tests set YOGOLF_SKIP_SITE_BUILD=1 and deploy
 * a placeholder page instead (no Next.js toolchain needed to synth).
 */
function siteDir(): string | undefined {
  if (process.env.YOGOLF_SKIP_SITE_BUILD === '1') return undefined;
  execSync('npm run build:static', { cwd: repoRoot, stdio: ['ignore', 'ignore', 'inherit'] });
  const out = path.join(repoRoot, 'out');
  if (!fs.existsSync(path.join(out, 'index.html'))) throw new Error(`static build did not produce ${out}/index.html`);
  return out;
}

const app = new App();

// Region is pinned to us-east-2: the personal AWS account is a new-experience
// project whose org policy only allows regional services (Lambda, DynamoDB,
// CloudFormation) in us-east-2.
// No account lookup, so `cdk synth` works in CI without AWS credentials.
new YoGolfStack(app, 'YoGolfAws', {
  env: { region: 'us-east-2' },
  description: 'YoGolf tee-time search: website on S3 + API Lambda + DynamoDB cache (Cloud Computing final)',
  siteDir: siteDir(),
});
