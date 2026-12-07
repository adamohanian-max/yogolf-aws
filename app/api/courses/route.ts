import { searchCatalog } from '@/lib/db';

export const dynamic = 'force-dynamic';

/**
 * Course name/town lookup for the "pick a course" box.
 *
 * Takes a query and returns a handful of matches. This used to return the whole
 * public catalog for the client to filter, which is fine at two states and not
 * at fifty — the payload scales with the catalog (~4.4MB at 15k courses) and the
 * route is force-dynamic, so every visitor paid for a full table scan and
 * serialization before typing anything.
 */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams.get('q') ?? '';
  const courses = searchCatalog(q);
  return new Response(JSON.stringify({ courses }), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
    },
  });
}
