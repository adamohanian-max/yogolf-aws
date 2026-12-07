import Database from 'better-sqlite3';
import path from 'path';
import type { Course } from './types';

const DB_PATH = path.join(process.cwd(), 'data', 'courses.db');

let db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (!db) {
    // The seed script (build time) needs write access; the deployed app only
    // reads. On a serverless host the filesystem is read-only, so opening
    // read/write + WAL there would crash — gate writes behind an explicit env.
    const writable = process.env.YOGOLF_DB_WRITABLE === '1';
    db = new Database(DB_PATH, { readonly: !writable, fileMustExist: !writable });
    if (writable) {
      // Not WAL: the seed script is a one-shot bulk write, and WAL leaves the
      // shipped .db requiring -wal/-shm sidecar files to open — impossible on
      // read-only serverless filesystems, where the db is opened readonly.
      db.pragma('journal_mode = DELETE');
      ensureSchema(db);
    }
  }
  return db;
}

export function ensureSchema(d: Database.Database) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS courses (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      address TEXT,
      town TEXT NOT NULL,
      state TEXT NOT NULL,
      zip TEXT,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      phone TEXT,
      website TEXT,
      holes_total INTEGER NOT NULL DEFAULT 18,
      provider TEXT NOT NULL DEFAULT 'fallback',
      provider_config TEXT NOT NULL DEFAULT '{}',
      booking_url TEXT NOT NULL DEFAULT '',
      google_rating REAL,
      google_reviews INTEGER,
      golfpass_rating REAL,
      other_ratings TEXT,
      score REAL NOT NULL DEFAULT 0,
      is_public INTEGER NOT NULL DEFAULT 1,
      notes TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_courses_state ON courses(state);
    CREATE INDEX IF NOT EXISTS idx_courses_latlng ON courses(lat, lng);

    -- Every US place a golfer might search from, not just the towns that have a
    -- course. Built from the Census Gazetteer by scripts/build_places.ts and
    -- loaded by scripts/load_places.ts; see lib/places.ts for the query side.
    CREATE TABLE IF NOT EXISTS places (
      id      INTEGER PRIMARY KEY,
      name    TEXT    NOT NULL,            -- display form: "Springfield"
      state   TEXT    NOT NULL,            -- USPS code: "MA"
      norm    TEXT    NOT NULL,            -- search key: "springfield"
      lat     REAL    NOT NULL,
      lng     REAL    NOT NULL,
      kind    INTEGER NOT NULL,            -- 1 place, 2 town/MCD, 3 CDP
      courses INTEGER NOT NULL DEFAULT 0,  -- courses within 25 mi, at seed time
      zips    INTEGER NOT NULL DEFAULT 0   -- zip centroids within 10 mi
    );
    CREATE INDEX IF NOT EXISTS idx_places_norm ON places(norm);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_places_state_norm ON places(state, norm);
  `);
  // A B-tree can only range-scan its leading column, so idx_courses_latlng
  // narrows by latitude and then filters longitude row by row — a coast-to-coast
  // band scan. Measured on the 1,118-row catalog: a 40-mile Chicago search read
  // 259 rows to return 14. An R*Tree indexes both dimensions at once.
  //
  // Every course is a point, so min and max are the same value. R*Tree stores
  // 32-bit floats and rounds the bounding box outward, which can admit a false
  // positive but never drops a real hit; callers apply an exact haversine filter
  // afterwards anyway (see lib/search.ts coursesForCriteria).
  try {
    d.exec('CREATE VIRTUAL TABLE IF NOT EXISTS courses_geo USING rtree(id, minLat, maxLat, minLng, maxLng);');
  } catch {
    // Build without SQLITE_ENABLE_RTREE — coursesInBox falls back to the B-tree.
  }
}

/** Rebuild the R*Tree from the courses table. Called after a bulk load. */
export function reindexGeo(d: Database.Database) {
  if (!hasGeoIndex(d)) return;
  d.exec('DELETE FROM courses_geo');
  d.exec('INSERT INTO courses_geo(id, minLat, maxLat, minLng, maxLng) SELECT rowid, lat, lat, lng, lng FROM courses');
}

let geoIndex: boolean | null = null;
function hasGeoIndex(d: Database.Database): boolean {
  if (geoIndex === null) {
    const row = d
      .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'courses_geo'")
      .get() as { n: number };
    geoIndex = row.n > 0;
  }
  return geoIndex;
}

/**
 * ensureSchema only runs under YOGOLF_DB_WRITABLE=1, so a checkout whose
 * courses.db predates the places table would throw "no such table" on every
 * geocode. Probe instead and let lib/geo.ts fall back to zip-only, the same
 * posture hasGeoIndex takes for a build without R*Tree.
 */
let placesTable: boolean | null = null;
export function hasPlaces(d: Database.Database): boolean {
  if (placesTable === null) {
    const row = d
      .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'places'")
      .get() as { n: number };
    placesTable = row.n > 0;
  }
  return placesTable;
}

interface CourseRow extends Omit<Course, 'provider_config' | 'other_ratings'> {
  provider_config: string;
  other_ratings: string | null;
}

function rowToCourse(row: CourseRow): Course {
  return {
    ...row,
    provider_config: JSON.parse(row.provider_config || '{}'),
    other_ratings: row.other_ratings ? JSON.parse(row.other_ratings) : null,
  };
}

export function coursesInBox(minLat: number, maxLat: number, minLng: number, maxLng: number, publicOnly = true): Course[] {
  const d = getDb();
  const pub = publicOnly ? ' AND c.is_public = 1' : '';
  const rows = hasGeoIndex(d)
    ? (d
        .prepare(
          `SELECT c.* FROM courses_geo g JOIN courses c ON c.rowid = g.id
            WHERE g.minLat >= ? AND g.maxLat <= ? AND g.minLng >= ? AND g.maxLng <= ?${pub}`
        )
        .all(minLat, maxLat, minLng, maxLng) as CourseRow[])
    : (d
        .prepare(
          `SELECT c.* FROM courses c WHERE c.lat BETWEEN ? AND ? AND c.lng BETWEEN ? AND ?${pub}`
        )
        .all(minLat, maxLat, minLng, maxLng) as CourseRow[]);
  return rows.map(rowToCourse);
}

export function getCourse(id: string): Course | null {
  const row = getDb().prepare('SELECT * FROM courses WHERE id = ?').get(id) as CourseRow | undefined;
  return row ? rowToCourse(row) : null;
}

export interface CatalogCourse {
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

const CATALOG_COLS = `id, name, town, state, lat, lng, google_rating, google_reviews, score, booking_url, website`;

/**
 * Name/town search over the catalog, for the "pick a course" box.
 *
 * Runs in SQL rather than shipping the whole catalog to the browser: the full
 * list is ~290 bytes/course, so it grows without bound as states are added
 * (~4.4MB at 15k courses, re-serialized per visitor since the route is
 * force-dynamic). Ordered by score so the better-known course wins ties.
 */
export function searchCatalog(q: string, limit = 20): CatalogCourse[] {
  const term = q.trim().toLowerCase();
  if (term.length < 2) return [];
  const like = `%${term.replace(/[%_\\]/g, (m) => '\\' + m)}%`;
  return getDb()
    .prepare(
      `SELECT ${CATALOG_COLS} FROM courses
        WHERE is_public = 1 AND (lower(name) LIKE ? ESCAPE '\\' OR lower(town) LIKE ? ESCAPE '\\')
        ORDER BY score DESC, name LIMIT ?`
    )
    .all(like, like, limit) as CatalogCourse[];
}

export function allCourses(): Course[] {
  const rows = getDb().prepare('SELECT * FROM courses ORDER BY name').all() as CourseRow[];
  return rows.map(rowToCourse);
}

export function upsertCourse(c: Course) {
  getDb()
    .prepare(
      `INSERT INTO courses (id, name, address, town, state, zip, lat, lng, phone, website, holes_total,
        provider, provider_config, booking_url, google_rating, google_reviews, golfpass_rating,
        other_ratings, score, is_public, notes)
       VALUES (@id, @name, @address, @town, @state, @zip, @lat, @lng, @phone, @website, @holes_total,
        @provider, @provider_config, @booking_url, @google_rating, @google_reviews, @golfpass_rating,
        @other_ratings, @score, @is_public, @notes)
       ON CONFLICT(id) DO UPDATE SET
        name=excluded.name, address=excluded.address, town=excluded.town, state=excluded.state,
        zip=excluded.zip, lat=excluded.lat, lng=excluded.lng, phone=excluded.phone,
        website=excluded.website, holes_total=excluded.holes_total, provider=excluded.provider,
        provider_config=excluded.provider_config, booking_url=excluded.booking_url,
        google_rating=excluded.google_rating, google_reviews=excluded.google_reviews,
        golfpass_rating=excluded.golfpass_rating, other_ratings=excluded.other_ratings,
        score=excluded.score, is_public=excluded.is_public, notes=excluded.notes`
    )
    .run({
      ...c,
      provider_config: JSON.stringify(c.provider_config ?? {}),
      other_ratings: c.other_ratings ? JSON.stringify(c.other_ratings) : null,
    });
}
