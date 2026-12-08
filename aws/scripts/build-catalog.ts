/**
 * Dump the course catalog to JSON for the Lambda bundle.
 *
 * The Next.js app reads courses from SQLite (better-sqlite3, a native module
 * that can't go into the Lambda bundle). This script builds nothing new: it
 * reads the courses.db produced the existing way (`npm run seed` at the repo
 * root) through lib/db.ts and writes the public courses as plain JSON.
 *
 * Run from the repo root (lib/db.ts resolves data/courses.db from cwd):
 *   npm run seed && npx tsx aws/scripts/build-catalog.ts
 * or from aws/: npm run catalog
 */
import fs from 'fs';
import path from 'path';
import { allCourses, getDb } from '../../lib/db';
import type { PlaceRow } from '../../lib/places-core';
import type { CatalogCourse } from '../lambda/src/catalog';

const DATA = path.join(process.cwd(), 'aws', 'lambda', 'data');
const OUT = path.join(DATA, 'courses.json');

const courses: CatalogCourse[] = allCourses()
  .filter((c) => c.is_public === 1)
  .map((c) => ({
    id: c.id,
    name: c.name,
    town: c.town,
    state: c.state,
    lat: c.lat,
    lng: c.lng,
    website: c.website,
    booking_url: c.booking_url,
    google_rating: c.google_rating,
    google_reviews: c.google_reviews,
    score: c.score,
    holes_total: c.holes_total,
    provider: c.provider,
    provider_config: c.provider_config,
  }))
  .sort((a, b) => a.id.localeCompare(b.id)); // stable order -> clean git diffs

fs.mkdirSync(path.dirname(OUT), { recursive: true });
// One course per line: compact, but diffs stay readable when seeds change.
fs.writeFileSync(OUT, '[\n' + courses.map((c) => JSON.stringify(c)).join(',\n') + '\n]\n');

const byProvider = new Map<string, number>();
for (const c of courses) byProvider.set(c.provider, (byProvider.get(c.provider) ?? 0) + 1);
console.log(`wrote ${courses.length} courses -> ${path.relative(process.cwd(), OUT)} (${(fs.statSync(OUT).size / 1024).toFixed(0)} KB)`);
console.log([...byProvider].sort((a, b) => b[1] - a[1]).map(([p, n]) => `${p}:${n}`).join(' '));

// ---- Places (town/address search) ----------------------------------------
// Same rows the Next.js app queries in SQLite (lib/places.ts), as compact
// arrays: [name, state, norm, lat, lng, kind, courses, zips].
const places = getDb()
  .prepare('SELECT name, state, norm, lat, lng, kind, courses, zips FROM places ORDER BY norm, state, name')
  .all() as { name: string; state: string; norm: string; lat: number; lng: number; kind: 1 | 2 | 3; courses: number; zips: number }[];
const placeRows: PlaceRow[] = places.map((p) => [p.name, p.state, p.norm, p.lat, p.lng, p.kind, p.courses, p.zips]);
const PLACES_OUT = path.join(DATA, 'places.json');
fs.writeFileSync(PLACES_OUT, '[\n' + placeRows.map((r) => JSON.stringify(r)).join(',\n') + '\n]\n');
console.log(`wrote ${placeRows.length} places -> ${path.relative(process.cwd(), PLACES_OUT)} (${(fs.statSync(PLACES_OUT).size / 1024).toFixed(0)} KB)`);

// ---- ZIP centroids (same file lib/geo.ts reads) ----------------------------
const zips: Record<string, [number, number]> = {};
for (const line of fs.readFileSync(path.join(process.cwd(), 'data', 'zips.csv'), 'utf8').split('\n')) {
  const [z, lat, lng] = line.split(',');
  if (z && lat && lng) zips[z] = [parseFloat(lat), parseFloat(lng)];
}
const ZIPS_OUT = path.join(DATA, 'zips.json');
fs.writeFileSync(ZIPS_OUT, JSON.stringify(zips));
console.log(`wrote ${Object.keys(zips).length} zips -> ${path.relative(process.cwd(), ZIPS_OUT)} (${(fs.statSync(ZIPS_OUT).size / 1024).toFixed(0)} KB)`);
