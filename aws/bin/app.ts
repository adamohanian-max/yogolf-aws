#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { YoGolfStack } from '../lib/yogolf-stack';

const app = new App();

// Region is pinned to us-east-2: the personal AWS account is a new-experience
// project whose org policy only allows regional services (Lambda, DynamoDB,
// CloudFormation) in us-east-2.
// No account lookup, so `cdk synth` works in CI without AWS credentials.
new YoGolfStack(app, 'YoGolfAws', {
  env: { region: 'us-east-2' },
  description: 'YoGolf tee-time search: Lambda + DynamoDB cache + S3 site (Cloud Computing final)',
});
