import { NextRequest } from 'next/server';
import { coursesForCriteria, resolveCourse, listCourse } from '@/lib/search';
import { driveMinutes } from '@/lib/drivetime';
import { parseCriteriaParams } from '@/lib/criteria';
import type { SearchCriteria } from '@/lib/types';

export const dynamic = 'force-dynamic';

// Live tee-time lookups fan out one provider request per course per date, so we
// only do them for the nearest LIVE_FETCH courses. Every other course in radius
// (up to MAX_LISTED) is still returned as a booking-link listing, so a wider
// radius surfaces more courses instead of silently capping at the same set.
const LIVE_FETCH = 60;
const MAX_LISTED = 300;

function parseCriteria(req: NextRequest): SearchCriteria | { error: string } {
  return parseCriteriaParams(req.nextUrl.searchParams);
}

/**
 * Streams NDJSON: first line is {type:'meta', total}, then one
 * {type:'course', result} line per course as its adapters resolve.
 * The client sorts; streaming keeps first paint fast.
 */
export async function GET(req: NextRequest) {
  const criteria = parseCriteria(req);
  if ('error' in criteria) {
    return new Response(JSON.stringify({ error: criteria.error }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const inRadius = coursesForCriteria(criteria).slice(0, MAX_LISTED);
  const liveEntries = inRadius.slice(0, LIVE_FETCH);
  const listEntries = inRadius.slice(LIVE_FETCH);
  const encoder = new TextEncoder();

  // Road driving times for the live (nearest) set only — the listing-only
  // courses are booking links, so a drive time adds little and OSRM shouldn't be
  // asked for hundreds of points per search.
  const driveMapP = driveMinutes(
    { lat: criteria.lat, lng: criteria.lng },
    liveEntries.map((e) => ({ id: e.course.id, lat: e.course.lat, lng: e.course.lng }))
  );

  const stream = new ReadableStream({
    async start(controller) {
      const write = (obj: unknown) =>
        controller.enqueue(encoder.encode(JSON.stringify(obj) + '\n'));
      write({ type: 'meta', total: inRadius.length, criteria });

      // Listing-only courses need no provider call — emit them right away.
      for (const entry of listEntries) {
        write({ type: 'course', result: listCourse(entry) });
      }

      // Live tee-time courses resolve concurrently, emitted in completion order.
      // Deliberately NOT awaiting the OSRM batch here: doing so held every live
      // card until drive times returned (up to 8s), which defeated streaming for
      // exactly the results users are waiting on. Drive times follow as a patch.
      await Promise.all(
        liveEntries.map(async (entry) => {
          write({ type: 'course', result: await resolveCourse(entry, criteria) });
        })
      );

      const driveMap = await driveMapP;
      if (driveMap.size) {
        write({ type: 'drive', drive: Object.fromEntries(driveMap) });
      }
      write({ type: 'done' });
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}
