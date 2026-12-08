/**
 * The website's five API routes, ported from app/api/* to run in Lambda.
 * Same paths, query parameters, response bodies and status codes, so the real
 * UI (exported to S3) works unchanged. Framework-free: routes write to a small
 * ResponseWriter, which the Lambda entry (handler.ts) maps to a streamed
 * function-URL response and tests map to memory.
 */
import { courseCriteria, parseCourseParams, parseCriteriaParams } from '../../../lib/criteria';
import { driveMinutes } from '../../../lib/drivetime';
import { makeGeo } from '../../../lib/geo-core';
import { makeJsonPlaceStore, type PlaceRow } from '../../../lib/places-core';
import type { SearchCriteria } from '../../../lib/types';
import placeRows from '../data/places.json';
import zipTable from '../data/zips.json';
import { coursesInRadius, getCourseById, searchCatalog } from './catalog';
import { parseMockMode } from './mock-adapter';
import { listedCourse, planCourse, resolvePlannedCourse } from './resolve';
import { prefetch, type CachePolicy, type CacheStore } from './tee-cache';

export interface ResponseWriter {
  /** Must be called once, before any write. */
  start(statusCode: number, headers: Record<string, string>): void;
  write(chunk: string): void;
  end(): void;
}

export interface ApiContext {
  store: CacheStore;
  liveProviders: Set<string>;
  maxLiveLookups: number;
  onEvent?: CachePolicy['onEvent'];
  /** Drive times (OSRM); injectable for tests. */
  driveMinutes?: typeof driveMinutes;
}

// Same limits as app/api/search/route.ts.
const LIVE_FETCH = 60;
const MAX_LISTED = 300;
const DAY = 'public, max-age=86400';
const FIVE_MIN = 'public, max-age=300';

function sendJson(w: ResponseWriter, status: number, body: unknown, cache = 'no-store') {
  w.start(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': cache });
  w.write(JSON.stringify(body));
  w.end();
}

// Geocoder over bundled JSON: the same logic as the website (lib/geo-core.ts),
// checked against the SQLite version by scripts/verify_geocode.ts --json.
const places = makeJsonPlaceStore(placeRows as unknown as PlaceRow[]);
const zips = zipTable as unknown as Record<string, [number, number]>;
function zipToLatLng(zip: string) {
  const z = zips[zip.trim().slice(0, 5)];
  return z ? { lat: z[0], lng: z[1] } : null;
}
const geo = makeGeo({ zipToLatLng, lookupPlaces: places.lookupPlaces, prefixPlaces: places.prefixPlaces });

function policy(ctx: ApiContext): CachePolicy {
  return {
    store: ctx.store,
    budget: { remaining: ctx.maxLiveLookups },
    onEvent: ctx.onEvent,
    onWriteError: (key, err) => console.warn(`cache write failed for ${key}: ${String(err)}`),
  };
}

/** GET /api/search — NDJSON stream, same protocol as app/api/search/route.ts. */
async function search(q: URLSearchParams, w: ResponseWriter, ctx: ApiContext) {
  const parsed = parseCriteriaParams(q);
  if ('error' in parsed) return sendJson(w, 400, { error: parsed.error });
  const criteria: SearchCriteria = parsed;
  const mockMode = parseMockMode(q.get('mockMode'));

  const inRadius = coursesInRadius(criteria.lat, criteria.lng, criteria.radiusMiles).slice(0, MAX_LISTED);
  const liveEntries = inRadius.slice(0, LIVE_FETCH);
  const listEntries = inRadius.slice(LIVE_FETCH);

  w.start(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
  const emit = (obj: unknown) => w.write(JSON.stringify(obj) + '\n');

  // Drive times for the live (nearest) set, requested in parallel and sent last.
  const driveP = (ctx.driveMinutes ?? driveMinutes)(
    { lat: criteria.lat, lng: criteria.lng },
    liveEntries.map((e) => ({ id: e.course.id, lat: e.course.lat, lng: e.course.lng }))
  ).catch(() => new Map<string, number | null>());

  emit({ type: 'meta', total: inRadius.length, criteria });
  for (const entry of listEntries) emit({ type: 'course', result: listedCourse(entry) });

  // One batched cache read for the whole search, then each course streams as
  // soon as its dates resolve (completion order, like the website).
  const plans = liveEntries.map((e) => planCourse(e, criteria, ctx.liveProviders, mockMode));
  const stored = await prefetch(ctx.store, plans.flatMap((p) => p.lookups.map((l) => l.key)));
  const pol = policy(ctx);
  await Promise.all(
    plans.map(async (p) => {
      emit({ type: 'course', result: await resolvePlannedCourse(p, criteria, stored, pol) });
    })
  );

  const drive = await driveP;
  if (drive.size) emit({ type: 'drive', drive: Object.fromEntries(drive) });
  emit({ type: 'done' });
  w.end();
}

/** GET /api/course — one course's live tee times, any location. */
async function course(q: URLSearchParams, w: ResponseWriter, ctx: ApiContext) {
  const id = q.get('id');
  if (!id) return sendJson(w, 400, { error: 'id required' });
  const c = getCourseById(id);
  if (!c) return sendJson(w, 404, { error: 'course not found' });
  const p = parseCourseParams(q);
  if ('error' in p) return sendJson(w, 400, { error: p.error });
  const { criteria, distanceMiles } = courseCriteria(p, c);
  const plan = planCourse({ course: c, distanceMiles }, criteria, ctx.liveProviders, parseMockMode(q.get('mockMode')));
  const stored = await prefetch(ctx.store, plan.lookups.map((l) => l.key));
  const result = await resolvePlannedCourse(plan, criteria, stored, policy(ctx));
  sendJson(w, 200, { result });
}

/** GET /api/geocode — same contract as app/api/geocode/route.ts. */
function geocode(q: URLSearchParams, w: ResponseWriter) {
  const zip = q.get('zip');
  if (zip !== null) {
    if (!/^\d{5}(-\d{4})?$/.test(zip.trim())) return sendJson(w, 400, { error: 'Provide a 5-digit zip code' });
    const loc = zipToLatLng(zip);
    if (!loc) return sendJson(w, 404, { error: `Unknown zip code ${zip}` });
    return sendJson(w, 200, loc, DAY);
  }
  const text = (q.get('q') ?? '').trim();
  if (text.length < 2) return sendJson(w, 400, { error: 'Enter a town, address, or zip code' });
  const r = geo.resolveLocation(text);
  if (r.kind === 'resolved') return sendJson(w, 200, { resolved: r.location }, DAY);
  if (r.kind === 'ambiguous') return sendJson(w, 200, { candidates: r.candidates }, DAY);
  return sendJson(w, 404, { error: "We couldn't find that place. Try a town and state, or a zip code." });
}

/** Route one request. Unknown paths 404; anything but GET/HEAD is 405. */
export async function routeRequest(
  method: string,
  path: string,
  rawQuery: string,
  w: ResponseWriter,
  ctx: ApiContext
): Promise<void> {
  if (method !== 'GET' && method !== 'HEAD') return sendJson(w, 405, { error: 'method not allowed' });
  const q = new URLSearchParams(rawQuery);
  switch (path.replace(/\/+$/, '')) {
    case '/api/search':
      return search(q, w, ctx);
    case '/api/course':
      return course(q, w, ctx);
    case '/api/courses':
      return sendJson(w, 200, { courses: searchCatalog(q.get('q') ?? '') }, FIVE_MIN);
    case '/api/places':
      return sendJson(w, 200, { places: geo.suggestLocations(q.get('q') ?? '') }, FIVE_MIN);
    case '/api/geocode':
      return geocode(q, w);
    default:
      return sendJson(w, 404, { error: 'not found' });
  }
}
