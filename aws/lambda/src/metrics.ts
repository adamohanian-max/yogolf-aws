import type { LookupEvent } from './tee-cache';

/**
 * CloudWatch Embedded Metric Format (EMF). Each line is a JSON log record that
 * CloudWatch Logs turns into metrics on ingestion, so the Lambda needs no
 * cloudwatch:PutMetricData permission and makes no extra API calls.
 *
 * Per lookup (course x date):
 *   CacheHit     1 when served fresh from DynamoDB, else 0     (every lookup)
 *   StaleServed  1 when an old copy was served after a failure  (every lookup)
 *   LatencyMs    provider call duration                         (only when called)
 *   Timeout      1 when the provider hit the 6 s timeout        (only when called)
 * Dimension sets: [Provider] for per-provider graphs, [] for the totals the
 * alarm uses. Emitting Timeout only on calls makes its Average a timeout rate.
 */
export const NAMESPACE = 'YoGolf';

export function emfRecord(e: LookupEvent, timestamp = Date.now()): Record<string, unknown> {
  const metrics: { Name: string; Unit: string }[] = [
    { Name: 'CacheHit', Unit: 'Count' },
    { Name: 'StaleServed', Unit: 'Count' },
  ];
  const values: Record<string, number> = {
    CacheHit: e.freshness === 'cached' ? 1 : 0,
    StaleServed: e.freshness === 'stale' ? 1 : 0,
  };
  if (e.called) {
    metrics.push({ Name: 'Timeout', Unit: 'Count' });
    values.Timeout = e.timedOut ? 1 : 0;
    if (e.latencyMs != null) {
      metrics.push({ Name: 'LatencyMs', Unit: 'Milliseconds' });
      values.LatencyMs = e.latencyMs;
    }
  }
  return {
    _aws: {
      Timestamp: timestamp,
      CloudWatchMetrics: [{ Namespace: NAMESPACE, Dimensions: [['Provider'], []], Metrics: metrics }],
    },
    Provider: e.provider,
    Freshness: e.freshness, // extra fields are kept in the log, searchable in Logs Insights
    ...values,
  };
}

export function logLookup(e: LookupEvent): void {
  console.log(JSON.stringify(emfRecord(e)));
}
