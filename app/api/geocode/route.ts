import { NextRequest, NextResponse } from 'next/server';
import { resolveLocation, zipToLatLng } from '@/lib/geo';

export const dynamic = 'force-dynamic';

/**
 * Turn what someone typed in the Location box into a coordinate.
 *
 *   ?zip=02134   the original contract, unchanged: {lat, lng} | 400 | 404
 *   ?q=<text>    a town, "City, ST", a street address, or a zip:
 *                  200 {resolved: {lat, lng, label, precision}}
 *                  200 {candidates: [...]}  — the name is genuinely ambiguous
 *                  404 {error}
 *
 * Resolution is entirely offline (data/zips.csv plus the places table), so the
 * answer is stable for the life of a deploy and can be cached hard.
 */
const DAY = 'public, max-age=86400';

export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const zip = params.get('zip');

  if (zip !== null) {
    if (!/^\d{5}(-\d{4})?$/.test(zip.trim())) {
      return NextResponse.json({ error: 'Provide a 5-digit zip code' }, { status: 400 });
    }
    const loc = zipToLatLng(zip);
    if (!loc) {
      return NextResponse.json({ error: `Unknown zip code ${zip}` }, { status: 404 });
    }
    return NextResponse.json(loc, { headers: { 'Cache-Control': DAY } });
  }

  const q = (params.get('q') ?? '').trim();
  if (q.length < 2) {
    return NextResponse.json({ error: 'Enter a town, address, or zip code' }, { status: 400 });
  }

  const r = resolveLocation(q);
  if (r.kind === 'resolved') {
    return NextResponse.json({ resolved: r.location }, { headers: { 'Cache-Control': DAY } });
  }
  if (r.kind === 'ambiguous') {
    return NextResponse.json({ candidates: r.candidates }, { headers: { 'Cache-Control': DAY } });
  }
  return NextResponse.json(
    { error: "We couldn't find that place. Try a town and state, or a zip code." },
    { status: 404 }
  );
}
