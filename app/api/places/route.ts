import { suggestLocations } from '@/lib/geo';

export const dynamic = 'force-dynamic';

/**
 * Typeahead for the Location box: a prefix in, up to six places out.
 *
 * Deliberately separate from /api/geocode. This one fires per keystroke and
 * only ever reads the bundled gazetteer, while /api/geocode answers a committed
 * search — different cache lifetimes, and the seam that keeps any future
 * network geocoder off the per-keystroke path. Same split as /api/courses
 * (typeahead) versus /api/search (commit).
 */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams.get('q') ?? '';
  const places = suggestLocations(q);
  return new Response(JSON.stringify({ places }), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
    },
  });
}
