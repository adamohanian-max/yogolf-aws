import { Semaphore, courseBase, filterSlots, listCourse } from '../../../lib/search-core';
import type { CourseResult, SearchCriteria, TeeTimeSlot } from '../../../lib/types';
import type { InRadius } from './catalog';
import type { MockMode } from './mock-adapter';
import { adapterFor } from './registry';
import { resolveLookup, type CacheItem, type CachePolicy, type Freshness, type Lookup, type LookupOutcome } from './tee-cache';

/** A course result as the website's UI expects it, plus cache freshness. */
export interface AwsCourseResult extends CourseResult {
  source: 'mock' | 'live' | 'none';
  freshness: Freshness;
  /** Age in seconds of the oldest data served for this course (null = nothing served). */
  checkedAgeSeconds: number | null;
}

// Same concurrency caps as lib/search.ts, so one search can't flood a provider.
const globalGate = new Semaphore(24);
const providerGates = new Map<string, Semaphore>();
function providerGate(p: string): Semaphore {
  let g = providerGates.get(p);
  if (!g) providerGates.set(p, (g = new Semaphore(6)));
  return g;
}

export interface CoursePlan {
  entry: InRadius;
  source: 'mock' | 'live';
  lookups: Lookup[];
}

/** One cache lookup per date for a course (none for booking-link-only courses). */
export function planCourse(entry: InRadius, c: SearchCriteria, live: Set<string>, mockMode: MockMode): CoursePlan {
  if (entry.course.provider === 'fallback') return { entry, source: 'live', lookups: [] };
  const { adapter, source } = adapterFor(entry.course.provider, live, mockMode);
  const provider = source === 'mock' ? 'mock' : entry.course.provider;
  const lookups = c.dates.map<Lookup>((date) => ({
    key: `tt:${entry.course.id}:${date}:${c.players}:${c.holes}`,
    provider,
    call: () =>
      globalGate.run(() => providerGate(provider).run(() => adapter.fetchTeeTimes(entry.course, { date, players: c.players, holes: c.holes }))),
    // Demo outage: the failing/slow mock must actually be called to show the stale path.
    forceRefresh: source === 'mock' && mockMode !== 'ok',
    spendsBudget: source === 'live',
  }));
  return { entry, source, lookups };
}

/** Roll a course's per-date outcomes up into one status. */
function summarize(outcomes: LookupOutcome[]): { freshness: Freshness; checkedAgeSeconds: number | null } {
  const served = outcomes.filter((o) => o.freshness !== 'unavailable');
  if (!served.length) return { freshness: 'unavailable', checkedAgeSeconds: null };
  const freshness: Freshness = served.some((o) => o.freshness === 'stale')
    ? 'stale'
    : served.some((o) => o.freshness === 'live')
      ? 'live'
      : 'cached';
  return { freshness, checkedAgeSeconds: Math.max(...served.map((o) => o.ageSeconds ?? 0)) };
}

/**
 * Same result as lib/search.ts resolveCourse, but every date goes through the
 * DynamoDB cache policy. `stored` is the search-wide prefetch.
 */
export async function resolvePlannedCourse(
  plan: CoursePlan,
  c: SearchCriteria,
  stored: Map<string, CacheItem>,
  policy: CachePolicy
): Promise<AwsCourseResult> {
  const base = courseBase(plan.entry);
  if (!plan.lookups.length) {
    return { ...base, slots: [], unavailable: true, source: 'none', freshness: 'unavailable', checkedAgeSeconds: null };
  }
  const outcomes = await Promise.all(plan.lookups.map((l) => resolveLookup(l, stored.get(l.key), policy)));
  const slots: TeeTimeSlot[] = [];
  let sawSlots = false;
  for (const o of outcomes) {
    if (Array.isArray(o.payload)) {
      sawSlots = true;
      slots.push(...o.payload);
    }
  }
  const { freshness, checkedAgeSeconds } = summarize(outcomes);
  const error = sawSlots ? undefined : outcomes.find((o) => o.error)?.error;
  return {
    ...base,
    slots: sawSlots ? filterSlots(slots, c) : [],
    unavailable: !sawSlots,
    ...(error ? { error } : {}),
    source: plan.source,
    freshness: sawSlots ? freshness : 'unavailable',
    checkedAgeSeconds,
  };
}

/** A course listed without a lookup (beyond the live-fetch budget). */
export function listedCourse(entry: InRadius): AwsCourseResult {
  return { ...listCourse(entry), source: 'none', freshness: 'unavailable', checkedAgeSeconds: null };
}
