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

let byId: Map<string, Course> | null = null;
/** Course by id (for /api/course), any provider. */
export function getCourseById(id: string): Course | null {
  byId ??= new Map(getCatalog().map((c) => [c.id, c]));
  return byId.get(id) ?? null;
}

/** Shape of lib/db.ts CatalogCourse (what /api/courses returns). */
export interface CatalogHit {
  id: string;
  name: string;
  town: string;
  state: string;
  lat: number;
  lng: number;
  google_rating: number | null;
  google_reviews: number | null;
  score: number;
  booking_url: string;
  website: string | null;
}

/**
 * Port of lib/db.ts searchCatalog (SQL LIKE over name/town, ORDER BY score
 * DESC, name, LIMIT) over the in-memory catalog. All catalog courses are public.
 */
export function searchCatalog(q: string, limit = 20, courses: Course[] = getCatalog()): CatalogHit[] {
  const term = q.trim().toLowerCase();
  if (term.length < 2) return [];
  return courses
    .filter((c) => c.name.toLowerCase().includes(term) || c.town.toLowerCase().includes(term))
    .sort((a, b) => b.score - a.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, limit)
    .map((c) => ({
      id: c.id,
      name: c.name,
      town: c.town,
      state: c.state,
      lat: c.lat,
      lng: c.lng,
      google_rating: c.google_rating,
      google_reviews: c.google_reviews,
      score: c.score,
      booking_url: c.booking_url,
      website: c.website,
    }));
}
