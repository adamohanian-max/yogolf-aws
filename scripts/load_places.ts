/**
 * Load data/places.tsv into the `places` table, then score every place for
 * ranking. Called from scripts/seed.ts after the courses are written, because
 * the course counts depend on them.
 *
 * Two scores are precomputed here rather than at query time:
 *
 *   courses — courses within 25 miles. This is what makes a bare "Springfield"
 *             resolve somewhere a golfer can actually play, and it is why no
 *             population dataset is needed for the common case.
 *   zips    — zip centroids within 10 miles, a population-density proxy. It
 *             breaks ties among places with no courses near them, which is
 *             most of the country until more states are onboarded.
 *
 * Both use a 1-degree bucket grid rather than 41,800 R*Tree round-trips.
 */
import fs from 'fs';
import path from 'path';
import type Database from 'better-sqlite3';
import { haversineMiles } from '../lib/distance';
import { normalizePlace } from '../lib/places';

interface Pt { lat: number; lng: number }

/** Bucket points into 1-degree cells; a 25-mile query only reads the 9 around it. */
function grid(points: Pt[]): Map<string, Pt[]> {
  const g = new Map<string, Pt[]>();
  for (const p of points) {
    const k = `${Math.floor(p.lat)}:${Math.floor(p.lng)}`;
    const cell = g.get(k);
    if (cell) cell.push(p);
    else g.set(k, [p]);
  }
  return g;
}

function countWithin(g: Map<string, Pt[]>, lat: number, lng: number, miles: number): number {
  let n = 0;
  const la = Math.floor(lat);
  const ln = Math.floor(lng);
  for (let i = -1; i <= 1; i++) {
    for (let j = -1; j <= 1; j++) {
      for (const p of g.get(`${la + i}:${ln + j}`) ?? []) {
        if (haversineMiles(lat, lng, p.lat, p.lng) <= miles) n++;
      }
    }
  }
  return n;
}

function readZips(): Pt[] {
  const csv = fs.readFileSync(path.join(process.cwd(), 'data', 'zips.csv'), 'utf8');
  const out: Pt[] = [];
  for (const line of csv.split('\n')) {
    const [, lat, lng] = line.split(',');
    if (lat && lng) out.push({ lat: parseFloat(lat), lng: parseFloat(lng) });
  }
  return out;
}

export function loadPlaces(d: Database.Database): { rows: number; fromCourses: number; withCourses: number } {
  const tsv = path.join(process.cwd(), 'data', 'places.tsv');
  if (!fs.existsSync(tsv)) {
    throw new Error(`missing ${tsv} — run: npx tsx scripts/build_places.ts`);
  }

  const insert = d.prepare(
    'INSERT OR IGNORE INTO places (name, state, norm, lat, lng, kind, courses, zips) VALUES (?, ?, ?, ?, ?, ?, 0, 0)'
  );
  const lines = fs.readFileSync(tsv, 'utf8').split('\n').slice(1);

  // Towns the catalog knows but the Census does not name: villages and
  // localities like Cotuit MA and Bretton Woods NH are addresses people use but
  // are not places or county subdivisions. Adding them guarantees that every
  // town with a course in it is searchable — a stronger promise than the
  // gazetteer alone can make. INSERT OR IGNORE leaves the Census row winning
  // wherever both have the name, since it lands first.
  const courseTowns = d
    .prepare('SELECT town, state, avg(lat) AS lat, avg(lng) AS lng FROM courses GROUP BY state, lower(town)')
    .all() as { town: string; state: string; lat: number; lng: number }[];

  let rows = 0;
  let fromCourses = 0;
  d.transaction(() => {
    d.exec('DELETE FROM places');
    for (const line of lines) {
      if (!line.trim()) continue;
      const [name, state, lat, lng, kind] = line.split('\t');
      insert.run(name, state, normalizePlace(name), parseFloat(lat), parseFloat(lng), parseInt(kind, 10));
      rows++;
    }
    for (const t of courseTowns) {
      const name = t.town.trim();
      if (!name) continue;
      const r = insert.run(name, t.state, normalizePlace(name), t.lat, t.lng, 2);
      if (r.changes > 0) { rows++; fromCourses++; }
    }
  })();

  const courses = grid(d.prepare('SELECT lat, lng FROM courses').all() as Pt[]);
  const zips = grid(readZips());
  const all = d.prepare('SELECT id, lat, lng FROM places').all() as { id: number; lat: number; lng: number }[];
  const update = d.prepare('UPDATE places SET courses = ?, zips = ? WHERE id = ?');
  let withCourses = 0;
  d.transaction(() => {
    for (const p of all) {
      const c = countWithin(courses, p.lat, p.lng, 25);
      if (c > 0) withCourses++;
      update.run(c, countWithin(zips, p.lat, p.lng, 10), p.id);
    }
  })();

  return { rows, fromCourses, withCourses };
}
