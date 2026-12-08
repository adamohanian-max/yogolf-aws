import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { beforeAll, describe, expect, it } from 'vitest';
import { YoGolfStack } from '../lib/yogolf-stack';

let t: Template;
beforeAll(() => {
  const app = new App();
  t = Template.fromStack(new YoGolfStack(app, 'YoGolfAws', { env: { region: 'us-east-2' } }));
}, 120_000);

const STATEFUL = ['AWS::DynamoDB::Table', 'AWS::Logs::LogGroup', 'AWS::S3::Bucket'];

describe('stack: clean destroy', () => {
  it.each(STATEFUL)('every %s is deleted with the stack', (type) => {
    const res = t.findResources(type);
    expect(Object.keys(res).length).toBeGreaterThan(0);
    for (const r of Object.values(res)) {
      expect(r.DeletionPolicy).toBe('Delete');
      expect(r.UpdateReplacePolicy).toBe('Delete');
    }
  });

  it('site bucket is emptied on destroy (autoDeleteObjects)', () => {
    t.resourceCountIs('Custom::S3AutoDeleteObjects', 1);
  });

  it('every Lambda logs to a log group owned by the stack', () => {
    const groups = t.findResources('AWS::Logs::LogGroup');
    const namedFor = (fnId: string) =>
      Object.values(groups).some((g) => JSON.stringify(g.Properties.LogGroupName ?? '').includes(`"Ref":"${fnId}"`));
    for (const [id, fn] of Object.entries(t.findResources('AWS::Lambda::Function'))) {
      const explicit = fn.Properties.LoggingConfig?.LogGroup;
      expect(explicit !== undefined || namedFor(id), `Lambda ${id} has no stack-owned log group`).toBe(true);
    }
  });

  it('auto-delete runs before its log group is deleted', () => {
    const cr = Object.values(t.findResources('Custom::S3AutoDeleteObjects'))[0];
    const lgIds = Object.keys(t.findResources('AWS::Logs::LogGroup'));
    expect((cr.DependsOn as string[]).some((d) => lgIds.includes(d))).toBe(true);
  });

  it('no Lambda role can recreate a deleted log group (late log delivery)', () => {
    // Search role: never granted logs:CreateLogGroup. CDK helper roles: explicit Deny.
    const all = JSON.stringify(t.toJSON().Resources);
    const denies = (all.match(/"Effect":"Deny","Action":"logs:CreateLogGroup"|"Action":"logs:CreateLogGroup","Effect":"Deny"/g) ?? []).length;
    expect(denies).toBe(2); // auto-delete helper + BucketDeployment helper
    const searchPolicy = Object.values(t.findResources('AWS::IAM::Policy')).find((p) =>
      JSON.stringify(p).includes('TeeTimeCacheAccess')
    );
    expect(JSON.stringify(searchPolicy)).not.toContain('logs:CreateLogGroup');
  });
});

describe('stack: configuration', () => {
  it('cache table is on-demand with expiresAt TTL', () => {
    t.hasResourceProperties('AWS::DynamoDB::Table', {
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
      TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
    });
  });

  it('search log group keeps logs for one week', () => {
    t.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 7 });
  });

  it('API Lambda: Node 22, 1024 MB, 60 s, all real providers by default', () => {
    t.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs22.x',
      MemorySize: 1024,
      Timeout: 60,
      Environment: { Variables: Match.objectLike({ LIVE_PROVIDERS: '*', MAX_LIVE_LOOKUPS: '420' }) },
    });
  });

  it('function URL streams, is public, but CORS is limited to the site, GET only', () => {
    t.hasResourceProperties('AWS::Lambda::Url', {
      AuthType: 'NONE',
      InvokeMode: 'RESPONSE_STREAM',
      Cors: { AllowMethods: ['GET'], AllowOrigins: [{ 'Fn::GetAtt': [Match.stringLikeRegexp('SiteBucket'), 'WebsiteURL'] }] },
    });
  });

  it('has the timeout-rate alarm and a dashboard', () => {
    t.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Threshold: 0.5,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      EvaluationPeriods: 3,
      DatapointsToAlarm: 2,
      TreatMissingData: 'notBreaching',
      Metrics: [Match.objectLike({ MetricStat: { Metric: { MetricName: 'Timeout', Namespace: 'YoGolf' }, Period: 60, Stat: 'Average' } })],
    });
    t.resourceCountIs('AWS::CloudWatch::Dashboard', 1);
    for (const o of ['SiteUrl', 'ApiUrl', 'DashboardUrl']) t.hasOutput(o, {});
  });
});

describe('stack: least-privilege search role', () => {
  const searchPolicy = () => {
    const policies = Object.values(t.findResources('AWS::IAM::Policy')).filter((p) =>
      (p.Properties.PolicyDocument.Statement as { Sid?: string }[]).some((s) => s.Sid === 'TeeTimeCacheAccess')
    );
    expect(policies).toHaveLength(1);
    return policies[0].Properties.PolicyDocument.Statement as { Sid: string; Action: string[]; Resource: unknown }[];
  };

  it('allows exactly GetItem/BatchGetItem/PutItem on the table, and log writes to its own group', () => {
    const st = searchPolicy();
    expect(st.map((s) => s.Sid).sort()).toEqual(['OwnLogGroupWrites', 'TeeTimeCacheAccess']);
    expect(st.find((s) => s.Sid === 'TeeTimeCacheAccess')!.Action).toEqual(['dynamodb:GetItem', 'dynamodb:BatchGetItem', 'dynamodb:PutItem']);
    expect(st.find((s) => s.Sid === 'OwnLogGroupWrites')!.Action).toEqual(['logs:CreateLogStream', 'logs:PutLogEvents']);
  });

  it('never uses a bare "*" resource', () => {
    for (const s of searchPolicy()) {
      const resources = Array.isArray(s.Resource) ? s.Resource : [s.Resource];
      for (const r of resources) expect(r).not.toBe('*');
      expect(JSON.stringify(s.Resource)).not.toMatch(/"\*"/);
    }
  });

  it('has no managed policies (e.g. AWSLambdaBasicExecutionRole)', () => {
    const roles = Object.values(t.findResources('AWS::IAM::Role')).filter((r) => (r.Properties.Description ?? '').startsWith('YoGolf search'));
    expect(roles).toHaveLength(1);
    expect(roles[0].Properties.ManagedPolicyArns).toBeUndefined();
  });
});
