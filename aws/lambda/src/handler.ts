import type { LambdaFunctionURLEvent, LambdaFunctionURLResult } from 'aws-lambda';
import { parseCriteriaParams } from '../../../lib/criteria';
import { Semaphore, courseBase, filterSlots, listCourse, sortResults } from '../../../lib/search-core';
import type { CourseResult, SearchCriteria, TeeTimeSlot } from '../../../lib/types';
import { coursesInRadius, type InRadius } from './catalog';
import { DynamoStore } from './dynamo-store';
import { logLookup } from './metrics';
import { parseMockMode } from './mock-adapter';
import { adapterFor, parseLiveProviders } from './registry';
import { MemoryStore, resolveLookups, type CacheStore, type Freshness, type Lookup, type LookupOutcome } from './tee-cache';

// Same limits as app/api/search/route.ts.
const LIVE_FETCH = 60;
const MAX_LISTED = 300;
// Same concurrency caps as lib/search.ts, so one search can't flood a provider.
const globalGate = new Semaphore(24);
const providerGates = new Map<string, Semaphore>();
function providerGate(p: string): Semaphore {
  let g = providerGates.get(p);
  if (!g) providerGates.set(p, (g = new Semaphore(6)));
  return g;
}

// Created once per container and reused by warm invocations. Without
// TABLE_NAME (local runs) the cache lives in memory instead of DynamoDB.
const store: CacheStore = process.env.TABLE_NAME ? new DynamoStore(process.env.TABLE_NAME) : new MemoryStore();
// Providers allowed to make real outbound calls; all others use the mock.
const liveProviders = parseLiveProviders(process.env.LIVE_PROVIDERS);

export type CourseFreshness = Freshness;

export interface AwsCourseResult extends CourseResult {
  source: 'mock' | 'live' | 'none';
  freshness: CourseFreshness;
  /** Age in seconds of the oldest data served for this course (null = nothing served). */
  checkedAgeSeconds: number | null;
}

function json(statusCode: number, body: unknown): LambdaFunctionURLResult {
  return {
    statusCode,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    body: JSON.stringify(body),
  };
}

/** Roll a course's per-date outcomes up into one status for the results list. */
function summarize(outcomes: LookupOutcome[]): { freshness: CourseFreshness; checkedAgeSeconds: number | null } {
  const served = outcomes.filter((o) => o.freshness !== 'unavailable');
  if (!served.length) return { freshness: 'unavailable', checkedAgeSeconds: null };
  const freshness: CourseFreshness = served.some((o) => o.freshness === 'stale')
    ? 'stale'
    : served.some((o) => o.freshness === 'live')
      ? 'live'
      : 'cached';
  return { freshness, checkedAgeSeconds: Math.max(...served.map((o) => o.ageSeconds ?? 0)) };
}

export async function handler(event: LambdaFunctionURLEvent): Promise<LambdaFunctionURLResult> {
  const started = Date.now();
  const q = new URLSearchParams(event.rawQueryString ?? '');
  const parsed = parseCriteriaParams(q);
  if ('error' in parsed) return json(400, { error: parsed.error });
  // No drive-time lookup on AWS, so "drive" sorts by straight-line distance.
  const c: SearchCriteria = { ...parsed, sort: parsed.sort === 'drive' ? 'nearest' : parsed.sort };
  const mockMode = parseMockMode(q.get('mockMode'));

  const inRadius = coursesInRadius(c.lat, c.lng, c.radiusMiles).slice(0, MAX_LISTED);
  const liveEntries = inRadius.slice(0, LIVE_FETCH).filter((e) => e.course.provider !== 'fallback');
  const listedOnly = inRadius.filter((e) => !liveEntries.includes(e));

  // One lookup per course x date, all resolved through the cache policy.
  const plan: { entry: InRadius; source: 'mock' | 'live'; lookups: Lookup[] }[] = liveEntries.map((entry) => {
    const { adapter, source } = adapterFor(entry.course.provider, liveProviders, mockMode);
    const provider = source === 'mock' ? 'mock' : entry.course.provider;
    const lookups = c.dates.map<Lookup>((date) => ({
      key: `tt:${entry.course.id}:${date}:${c.players}:${c.holes}`,
      provider,
      call: () =>
        globalGate.run(() => providerGate(provider).run(() => adapter.fetchTeeTimes(entry.course, { date, players: c.players, holes: c.holes }))),
      // Demo control: a failing/slow mock must actually be called to show the stale path.
      forceRefresh: source === 'mock' && mockMode !== 'ok',
      spendsBudget: source === 'live',
    }));
    return { entry, source, lookups };
  });

  const outcomes = await resolveLookups(
    plan.flatMap((p) => p.lookups),
    {
      store,
      budget: { remaining: Number(process.env.MAX_LIVE_LOOKUPS ?? 20) },
      onEvent: logLookup,
      onWriteError: (key, err) => console.warn(`cache write failed for ${key}: ${String(err)}`),
    }
  );
  const byKey = new Map(outcomes.map((o) => [o.key, o]));

  const resolved: AwsCourseResult[] = plan.map(({ entry, source, lookups }) => {
    const mine = lookups.map((l) => byKey.get(l.key)!);
    const { freshness, checkedAgeSeconds } = summarize(mine);
    const base = courseBase(entry);
    const slots: TeeTimeSlot[] = [];
    let sawSlots = false;
    for (const o of mine) {
      if (Array.isArray(o.payload)) {
        sawSlots = true;
        slots.push(...o.payload);
      }
    }
    const error = mine.find((o) => o.error)?.error;
    return {
      ...base,
      slots: sawSlots ? filterSlots(slots, c) : [],
      unavailable: !sawSlots,
      ...(error ? { error } : {}),
      source,
      freshness: sawSlots ? freshness : 'unavailable',
      checkedAgeSeconds,
    };
  });

  const listed: AwsCourseResult[] = listedOnly.map((e) => ({ ...listCourse(e), source: 'none', freshness: 'unavailable', checkedAgeSeconds: null }));
  const results = sortResults([...resolved, ...listed], c.sort, c.ride) as AwsCourseResult[];

  const counts: Record<string, number> = { live: 0, cached: 0, stale: 0, unavailable: 0 };
  for (const o of outcomes) counts[o.freshness]++;

  return json(200, { criteria: c, mockMode, liveProviders: [...liveProviders], total: inRadius.length, lookups: counts, results, elapsedMs: Date.now() - started });
}
