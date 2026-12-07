import type { Course } from '../../../lib/types';
import { boundingBox, haversineMiles } from '../../../lib/distance';
import rawCatalog from '../data/courses.json';

/** The catalog fields the Lambda needs (adapters read provider_config). */
export type CatalogCourse = Pick<
  Course,
  | 'id' | 'name' | 'town' | 'state' | 'lat' | 'lng' | 'website' | 'booking_url'
  | 'google_rating' | 'google_reviews' | 'score' | 'holes_total' | 'provider' | 'provider_config'
>;

export interface InRadius {
  course: Course;
  distanceMiles: number;
}

/**
 * Rehydrate to the full Course shape the shared lib code expects. The fields
 * left out of the JSON are not read by search or adapters.
 */
function toCourse(c: CatalogCourse): Course {
  return {
    ...c,
    address: null,
    zip: null,
    phone: null,
    golfpass_rating: null,
    other_ratings: null,
    is_public: 1,
    notes: null,
  };
}

// Parsed once per Lambda container (module scope), reused by warm invocations.
let catalog: Course[] | null = null;
export function getCatalog(): Course[] {
  return (catalog ??= (rawCatalog as CatalogCourse[]).map(toCourse));
}

/**
 * Same algorithm as lib/search.ts coursesForCriteria, over the in-memory JSON
 * instead of SQLite: cheap bounding-box prefilter, then exact haversine
 * distance, nearest first.
 */
export function coursesInRadius(
  lat: number,
  lng: number,
  radiusMiles: number,
  courses: Course[] = getCatalog()
): InRadius[] {
  const box = boundingBox(lat, lng, radiusMiles);
  return courses
    .filter((c) => c.lat >= box.minLat && c.lat <= box.maxLat && c.lng >= box.minLng && c.lng <= box.maxLng)
    .map((course) => ({ course, distanceMiles: haversineMiles(lat, lng, course.lat, course.lng) }))
    .filter((x) => x.distanceMiles <= radiusMiles)
    .sort((a, b) => a.distanceMiles - b.distanceMiles);
}
