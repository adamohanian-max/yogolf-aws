import { coursesInBox } from './db';
import { haversineMiles, boundingBox } from './distance';
import { getAdapter } from './adapters';
import { cacheGet, cacheSet } from './cache';
import type { AdapterResult, Course, CourseResult, SearchCriteria, TeeTimeSlot } from './types';
import { Semaphore, courseBase, filterSlots, withTimeout } from './search-core';

// Pure helpers live in ./search-core (no DB/cache deps); re-exported so every
// existing import of these names from './search' keeps working unchanged.
export { filterSlots, listCourse, sortResults } from './search-core';

const ADAPTER_TIMEOUT_MS = 9000;
const CACHE_TTL_MS = 120_000;

/**
 * Cap concurrent provider requests, globally and per provider.
 *
 * The fan-out is 60 courses × up to 7 dates fired in one tick. The catalog is
 * heavily skewed toward a handful of platforms (chronogolf alone is ~73% of
 * courses today), so without a per-provider cap a single dense-metro search
 * aims ~300 simultaneous requests at one origin — which is how you get rate
 * limited or blocked outright.
 */
const MAX_INFLIGHT = 24;
const MAX_INFLIGHT_PER_PROVIDER = 6;

const globalGate = new Semaphore(MAX_INFLIGHT);
const providerGates = new Map<string, Semaphore>();
function providerGate(provider: string): Semaphore {
  let g = providerGates.get(provider);
  if (!g) providerGates.set(provider, (g = new Semaphore(MAX_INFLIGHT_PER_PROVIDER)));
  return g;
}

async function fetchCourseDate(
  course: Course,
  date: string,
  players: number,
  holes: 9 | 18 | 0
): Promise<AdapterResult> {
  const key = `tt:${course.id}:${date}:${players}:${holes}`;
  const hit = cacheGet<AdapterResult>(key);
  if (hit !== undefined) return hit;
  const adapter = getAdapter(course.provider);
  const result = await globalGate.run(() =>
    providerGate(course.provider).run(() =>
      withTimeout(adapter.fetchTeeTimes(course, { date, players, holes }), ADAPTER_TIMEOUT_MS)
    )
  );
  cacheSet(key, result, CACHE_TTL_MS);
  return result;
}

export function coursesForCriteria(c: SearchCriteria): { course: Course; distanceMiles: number }[] {
  const box = boundingBox(c.lat, c.lng, c.radiusMiles);
  return coursesInBox(box.minLat, box.maxLat, box.minLng, box.maxLng)
    .map((course) => ({
      course,
      distanceMiles: haversineMiles(c.lat, c.lng, course.lat, course.lng),
    }))
    .filter((x) => x.distanceMiles <= c.radiusMiles)
    .sort((a, b) => a.distanceMiles - b.distanceMiles);
}

/** Fetch one course across all requested dates, merge + filter slots. */
export async function resolveCourse(
  entry: { course: Course; distanceMiles: number },
  c: SearchCriteria
): Promise<CourseResult> {
  const { course } = entry;
  const base = courseBase(entry);

  if (course.provider === 'fallback') {
    return { ...base, slots: [], unavailable: true };
  }

  try {
    const results = await Promise.all(
      c.dates.map((d) => fetchCourseDate(course, d, c.players, c.holes))
    );
    const slots: TeeTimeSlot[] = [];
    let sawLive = false;
    for (const r of results) {
      if (Array.isArray(r)) {
        sawLive = true;
        slots.push(...r);
      }
    }
    if (!sawLive) return { ...base, slots: [], unavailable: true };
    return { ...base, slots: filterSlots(slots, c), unavailable: false };
  } catch (e) {
    return { ...base, slots: [], unavailable: true, error: String(e) };
  }
}
