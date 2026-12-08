import type { SearchCriteria } from './types';
import { haversineMiles } from './distance';

const MAX_DATES = 7;

/**
 * Parse /api/search query parameters into SearchCriteria. Framework-free (takes
 * plain URLSearchParams) so the Next.js route and the AWS Lambda share it.
 * Moved verbatim from app/api/search/route.ts.
 */
export function parseCriteriaParams(q: URLSearchParams): SearchCriteria | { error: string } {
  const lat = parseFloat(q.get('lat') ?? '');
  const lng = parseFloat(q.get('lng') ?? '');
  if (!isFinite(lat) || !isFinite(lng)) return { error: 'lat/lng required' };

  const radiusMiles = Math.min(100, Math.max(1, parseFloat(q.get('radius') ?? '25')));
  const players = Math.min(4, Math.max(1, parseInt(q.get('players') ?? '2', 10)));
  const holesRaw = q.get('holes') ?? 'both';
  const holes = holesRaw === '9' ? 9 : holesRaw === '18' ? 18 : 0;

  const dateFrom = q.get('dateFrom') ?? new Date().toISOString().slice(0, 10);
  const dateTo = q.get('dateTo') ?? dateFrom;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateFrom) || !/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) {
    return { error: 'dates must be YYYY-MM-DD' };
  }
  const dates: string[] = [];
  const d = new Date(dateFrom + 'T12:00:00');
  const end = new Date(dateTo + 'T12:00:00');
  while (d <= end && dates.length < MAX_DATES) {
    dates.push(d.toISOString().slice(0, 10));
    d.setDate(d.getDate() + 1);
  }
  if (dates.length === 0) return { error: 'dateTo must be on/after dateFrom' };

  const timeStart = q.get('timeStart') ?? '05:00';
  const timeEnd = q.get('timeEnd') ?? '20:00';
  const maxPriceRaw = q.get('maxPrice');
  const maxPrice = maxPriceRaw ? parseFloat(maxPriceRaw) : null;

  const sortRaw = q.get('sort') ?? 'nearest';
  const sort = (['nearest', 'drive', 'price_asc', 'price_desc'] as const).includes(
    sortRaw as never
  )
    ? (sortRaw as SearchCriteria['sort'])
    : 'nearest';

  const rideRaw = q.get('ride') ?? 'any';
  const ride = (['any', 'walking', 'cart'] as const).includes(rideRaw as never)
    ? (rideRaw as SearchCriteria['ride'])
    : 'any';

  return { lat, lng, radiusMiles, players, dates, timeStart, timeEnd, maxPrice, holes, ride, sort };
}

/** Query parameters for /api/course (one course, any location). */
export interface CourseParams {
  players: number;
  holes: 9 | 18 | 0;
  dates: string[];
  timeStart: string;
  timeEnd: string;
  maxPrice: number | null;
  ride: SearchCriteria['ride'];
  /** Searcher's location, if given — only used to report distance. */
  origin: { lat: number; lng: number } | null;
}

/** Moved verbatim from app/api/course/route.ts (shared with the AWS Lambda). */
export function parseCourseParams(q: URLSearchParams): CourseParams | { error: string } {
  const players = Math.min(4, Math.max(1, parseInt(q.get('players') ?? '2', 10)));
  const holesRaw = q.get('holes') ?? 'both';
  const holes = holesRaw === '9' ? 9 : holesRaw === '18' ? 18 : 0;

  const dateFrom = q.get('dateFrom') ?? new Date().toISOString().slice(0, 10);
  const dateTo = q.get('dateTo') ?? dateFrom;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateFrom) || !/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) {
    return { error: 'dates must be YYYY-MM-DD' };
  }
  const dates: string[] = [];
  const d = new Date(dateFrom + 'T12:00:00');
  const end = new Date(dateTo + 'T12:00:00');
  while (d <= end && dates.length < MAX_DATES) {
    dates.push(d.toISOString().slice(0, 10));
    d.setDate(d.getDate() + 1);
  }
  if (dates.length === 0) return { error: 'dateTo must be on/after dateFrom' };

  const timeStart = q.get('timeStart') ?? '05:00';
  const timeEnd = q.get('timeEnd') ?? '20:00';
  const maxPriceRaw = q.get('maxPrice');
  const maxPrice = maxPriceRaw ? parseFloat(maxPriceRaw) : null;
  const rideRaw = q.get('ride') ?? 'any';
  const ride = (['any', 'walking', 'cart'] as const).includes(rideRaw as never)
    ? (rideRaw as SearchCriteria['ride'])
    : 'any';

  const lat = parseFloat(q.get('lat') ?? '');
  const lng = parseFloat(q.get('lng') ?? '');
  const origin = isFinite(lat) && isFinite(lng) ? { lat, lng } : null;

  return { players, holes, dates, timeStart, timeEnd, maxPrice, ride, origin };
}

/** Criteria + distance for resolving one course (same as the route did inline). */
export function courseCriteria(
  p: CourseParams,
  course: { lat: number; lng: number }
): { criteria: SearchCriteria; distanceMiles: number } {
  const distanceMiles = p.origin ? haversineMiles(p.origin.lat, p.origin.lng, course.lat, course.lng) : -1;
  return {
    distanceMiles,
    criteria: {
      lat: p.origin ? p.origin.lat : course.lat,
      lng: p.origin ? p.origin.lng : course.lng,
      radiusMiles: 1,
      players: p.players,
      dates: p.dates,
      timeStart: p.timeStart,
      timeEnd: p.timeEnd,
      maxPrice: p.maxPrice,
      holes: p.holes,
      ride: p.ride,
      sort: 'nearest',
    },
  };
}
