#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { YoGolfStack } from '../lib/yogolf-stack';

const app = new App();

// Region is pinned (the brief deploys to us-east-1, where CDK is bootstrapped).
// No account lookup, so `cdk synth` works in CI without AWS credentials.
new YoGolfStack(app, 'YoGolfAws', {
  env: { region: 'us-east-1' },
  description: 'YoGolf tee-time search: Lambda + DynamoDB cache + S3 site (Cloud Computing final)',
});
