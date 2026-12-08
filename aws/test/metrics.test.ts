import { describe, expect, it } from 'vitest';
import { emfRecord } from '../lambda/src/metrics';

describe('EMF metric records', () => {
  it('cache hit: CacheHit=1, no provider-call metrics', () => {
    const r = emfRecord({ provider: 'mock', freshness: 'cached', called: false, latencyMs: null, timedOut: false }, 1);
    expect(r).toMatchObject({ Provider: 'mock', CacheHit: 1, StaleServed: 0 });
    expect(r).not.toHaveProperty('Timeout');
    expect(r).not.toHaveProperty('LatencyMs');
    const meta = (r._aws as { CloudWatchMetrics: { Namespace: string; Dimensions: string[][]; Metrics: { Name: string }[] }[] }).CloudWatchMetrics[0];
    expect(meta.Namespace).toBe('YoGolf');
    expect(meta.Dimensions).toEqual([['Provider'], []]);
    expect(meta.Metrics.map((m) => m.Name)).toEqual(['CacheHit', 'StaleServed']);
  });

  it('timeout served stale: Timeout=1, StaleServed=1, latency recorded', () => {
    const r = emfRecord({ provider: 'chronogolf', freshness: 'stale', called: true, latencyMs: 6001, timedOut: true }, 1);
    expect(r).toMatchObject({ Provider: 'chronogolf', CacheHit: 0, StaleServed: 1, Timeout: 1, LatencyMs: 6001 });
  });

  it('every metric named in the directive has a value (EMF validity)', () => {
    for (const called of [true, false]) {
      const r = emfRecord({ provider: 'p', freshness: 'live', called, latencyMs: called ? 200 : null, timedOut: false }, 1);
      const names = (r._aws as { CloudWatchMetrics: { Metrics: { Name: string }[] }[] }).CloudWatchMetrics[0].Metrics.map((m) => m.Name);
      for (const n of names) expect(typeof r[n]).toBe('number');
    }
  });
});
