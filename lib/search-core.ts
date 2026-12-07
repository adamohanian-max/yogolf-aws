/**
 * Pure search helpers with no database or cache dependency, so they can run
 * anywhere (the Next.js route via lib/search.ts, and the AWS Lambda in aws/).
 * Moved verbatim from lib/search.ts, which re-exports the public ones.
 */
import type { Course, CourseResult, SearchCriteria, TeeTimeSlot } from './types';
import { effectivePrice, representativePrice } from './types';

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  // The timer must be cleared when the adapter wins the race. Left pending it
  // keeps the event loop alive for the full timeout — with a 60-course × 7-date
  // fan-out that is ~420 stray timers per search.
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error('adapter timeout')), ms);
    }),
  ]).finally(() => clearTimeout(timer)) as Promise<T>;
}

export class Semaphore {
  private active = 0;
  private queue: (() => void)[] = [];
  constructor(private readonly limit: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((r) => this.queue.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

function inTimeRange(iso: string, start: string, end: string): boolean {
  const hm = iso.slice(11, 16);
  return hm >= start && hm <= end;
}

export function filterSlots(slots: TeeTimeSlot[], c: SearchCriteria): TeeTimeSlot[] {
  return slots
    .filter((s) => s.spots >= c.players)
    .filter((s) => c.holes === 0 || s.holes === c.holes || s.holes === 0)
    .filter((s) => inTimeRange(s.time, c.timeStart, c.timeEnd))
    .filter((s) => {
      if (c.maxPrice == null) return true;
      const p = effectivePrice(s, c.ride);
      return p == null || p <= c.maxPrice; // price for the selected ride mode
    })
    .sort((a, b) => a.time.localeCompare(b.time));
}

export function courseBase(entry: { course: Course; distanceMiles: number }) {
  const { course, distanceMiles } = entry;
  return {
    course: {
      id: course.id,
      name: course.name,
      town: course.town,
      state: course.state,
      lat: course.lat,
      lng: course.lng,
      website: course.website,
      booking_url: course.booking_url,
      google_rating: course.google_rating,
      google_reviews: course.google_reviews,
      score: course.score,
      holes_total: course.holes_total,
      provider: course.provider,
    },
    distanceMiles: Math.round(distanceMiles * 10) / 10,
    driveMinutes: null as number | null, // filled in by the API route from the OSRM batch
  };
}

/**
 * A course listed without a live tee-time lookup — same shape as a fallback
 * (booking link, no slots). Used for courses beyond the live-fetch budget so a
 * wide-radius search still surfaces every course in range, not just the nearest
 * batch we can afford to hit providers for.
 */
export function listCourse(entry: { course: Course; distanceMiles: number }): CourseResult {
  return { ...courseBase(entry), slots: [], unavailable: true };
}

export function sortResults(
  results: CourseResult[],
  sort: SearchCriteria['sort'],
  ride: SearchCriteria['ride'] = 'any'
): CourseResult[] {
  // Representative (median 18-hole) price, not the absolute cheapest slot — see
  // representativePrice in lib/types (mirrors the client sort in app/page.tsx).
  const cheapest = (r: CourseResult) => representativePrice(r.slots, ride);
  const copy = [...results];
  switch (sort) {
    case 'nearest':
      return copy.sort((a, b) => a.distanceMiles - b.distanceMiles);
    case 'drive':
      return copy.sort((a, b) => (a.driveMinutes ?? Infinity) - (b.driveMinutes ?? Infinity));
    case 'price_asc':
      return copy.sort((a, b) => cheapest(a) - cheapest(b));
    case 'price_desc':
      return copy.sort((a, b) => {
        const pa = cheapest(a);
        const pb = cheapest(b);
        if (pa === Infinity && pb === Infinity) return 0;
        if (pa === Infinity) return 1;
        if (pb === Infinity) return -1;
        return pb - pa;
      });
  }
}
