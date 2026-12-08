import { describe, expect, it } from 'vitest';
import { routeRequest, type ApiContext, type ResponseWriter } from '../lambda/src/api';
import { MemoryStore } from '../lambda/src/tee-cache';

/** Capture a routed response in memory. */
async function call(path: string, query = '', ctx: ApiContext = testCtx(), method = 'GET') {
  let status = 0;
  let headers: Record<string, string> = {};
  let body = '';
  let ended = false;
  const w: ResponseWriter = {
    start: (s, h) => {
      status = s;
      headers = h;
    },
    write: (c) => {
      body += c;
    },
    end: () => {
      ended = true;
    },
  };
  await routeRequest(method, path, query, w, ctx);
  return { status, headers, body, ended, json: () => JSON.parse(body) };
}

/** Mock providers only (no network), in-memory cache, no OSRM. */
function testCtx(over: Partial<ApiContext> = {}): ApiContext {
  return {
    store: new MemoryStore(),
    liveProviders: new Set(),
    maxLiveLookups: 420,
    driveMinutes: async (_o, courses) => new Map(courses.map((c, i) => [c.id, 10 + i])),
    ...over,
  };
}

const BOSTON = 'lat=42.36&lng=-71.06&radius=10&players=2&dateFrom=2026-12-12';

describe('router', () => {
  it('404 for unknown paths, 405 for non-GET', async () => {
    expect((await call('/api/nope')).status).toBe(404);
    expect((await call('/api/search', BOSTON, testCtx(), 'POST')).status).toBe(405);
  });

  it('every response is ended', async () => {
    for (const p of ['/api/nope', '/api/places', '/api/courses', '/api/geocode']) expect((await call(p)).ended).toBe(true);
  });
});

describe('/api/search (NDJSON stream, same protocol as the website route)', () => {
  it('400 without lat/lng', async () => {
    const r = await call('/api/search', 'lng=1');
    expect(r.status).toBe(400);
    expect(r.json()).toEqual({ error: 'lat/lng required' });
  });

  it('streams meta, one line per course, drive times, then done', async () => {
    const r = await call('/api/search', BOSTON);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/ndjson/);
    const lines = r.body.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines[0]).toMatchObject({ type: 'meta' });
    expect(lines.at(-1)).toEqual({ type: 'done' });
    const courses = lines.filter((l) => l.type === 'course');
    expect(courses.length).toBe(lines[0].total);
    expect(lines.at(-2)).toMatchObject({ type: 'drive' });
    const live = courses.map((l) => l.result).filter((r) => r.slots.length);
    expect(live.length).toBeGreaterThan(0);
    expect(live[0]).toMatchObject({ freshness: 'live', source: 'mock', checkedAgeSeconds: 0 });
  });

  it('second search is served from cache; mockMode=fail then serves stale copies', async () => {
    const ctx = testCtx();
    await call('/api/search', BOSTON, ctx);
    const again = (await call('/api/search', BOSTON, ctx)).body.trim().split('\n').map((l) => JSON.parse(l));
    const cachedLive = again.filter((l) => l.type === 'course' && l.result.slots.length);
    expect(cachedLive.every((l) => l.result.freshness === 'cached')).toBe(true);

    const outage = (await call('/api/search', BOSTON + '&mockMode=fail', ctx)).body.trim().split('\n').map((l) => JSON.parse(l));
    const served = outage.filter((l) => l.type === 'course' && l.result.slots.length);
    expect(served.length).toBe(cachedLive.length);
    expect(served.every((l) => l.result.freshness === 'stale')).toBe(true);
  });
});

describe('/api/course', () => {
  it('validates id and dates', async () => {
    expect((await call('/api/course')).status).toBe(400);
    expect((await call('/api/course', 'id=no-such-course')).status).toBe(404);
    expect((await call('/api/course', 'id=ma-mount-hood-golf-course&dateFrom=bad')).status).toBe(400);
  });

  it('returns one resolved course', async () => {
    const r = await call('/api/course', 'id=ma-mount-hood-golf-course&dateFrom=2026-12-12&players=2&lat=42.36&lng=-71.06');
    expect(r.status).toBe(200);
    const { result } = r.json();
    expect(result.course.id).toBe('ma-mount-hood-golf-course');
    expect(result.distanceMiles).toBeGreaterThan(0);
    expect(result.freshness).toBe('live');
  });
});

describe('/api/courses (course-name search)', () => {
  it('needs 2+ characters; ranks by score; max 20', async () => {
    expect((await call('/api/courses', 'q=a')).json()).toEqual({ courses: [] });
    const { courses } = (await call('/api/courses', 'q=golf')).json();
    expect(courses.length).toBe(20);
    for (let i = 1; i < courses.length; i++) expect(courses[i - 1].score).toBeGreaterThanOrEqual(courses[i].score);
    expect(Object.keys(courses[0]).sort()).toEqual(
      ['booking_url', 'google_rating', 'google_reviews', 'id', 'lat', 'lng', 'name', 'score', 'state', 'town', 'website'].sort()
    );
  });
});

describe('/api/geocode and /api/places (same contract as the website)', () => {
  it('zip contract', async () => {
    const ok = await call('/api/geocode', 'zip=02134');
    expect(ok.status).toBe(200);
    expect(ok.json()).toEqual({ lat: expect.any(Number), lng: expect.any(Number) });
    expect(ok.headers['cache-control']).toBe('public, max-age=86400');
    expect((await call('/api/geocode', 'zip=abc')).status).toBe(400);
    expect((await call('/api/geocode', 'zip=00000')).status).toBe(404);
  });

  it('free text: resolved, ambiguous, not found', async () => {
    expect((await call('/api/geocode', 'q=' + encodeURIComponent('Natick, MA'))).json().resolved).toMatchObject({ label: 'Natick, MA', precision: 'place' });
    expect((await call('/api/geocode', 'q=Springfield')).json().candidates.length).toBeGreaterThan(1);
    expect((await call('/api/geocode', 'q=zzzzqqqq')).status).toBe(404);
    expect((await call('/api/geocode', 'q=a')).status).toBe(400);
  });

  it('typeahead', async () => {
    const { places } = (await call('/api/places', 'q=bost')).json();
    expect(places[0]).toMatchObject({ label: 'Boston, MA' });
  });
});
