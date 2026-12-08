import { NextRequest } from 'next/server';
import { getCourse } from '@/lib/db';
import { resolveCourse } from '@/lib/search';
import { courseCriteria, parseCourseParams } from '@/lib/criteria';

export const dynamic = 'force-dynamic';

/**
 * Live tee times for a single course by id, regardless of location.
 * Backs whole-catalog course search (picking a course outside the radius results).
 */
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const id = q.get('id');
  if (!id) return json({ error: 'id required' }, 400);

  const course = getCourse(id);
  if (!course) return json({ error: 'course not found' }, 404);

  // Parameter parsing is shared with the AWS Lambda (lib/criteria.ts).
  const p = parseCourseParams(q);
  if ('error' in p) return json({ error: p.error }, 400);
  const { criteria, distanceMiles } = courseCriteria(p, course);

  const result = await resolveCourse({ course, distanceMiles }, criteria);
  return json({ result }, 200);
}

function json(obj: unknown, status: number) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}
