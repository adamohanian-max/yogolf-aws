/**
 * Place lookup for the location box — "Concord", "Concord, NH", "Springfield".
 *
 * Backed by the `places` table, built from the US Census Gazetteer by
 * scripts/build_places.ts and loaded by scripts/load_places.ts. The catalog
 * itself only knows towns that have a golf course; this covers the ~42k US
 * places a golfer might actually be standing in when they search.
 */
import { getDb, hasPlaces } from './db';

// Types, normalization and ranking are shared with the AWS Lambda's JSON store.
import { normalizePlace, toCandidate, type PlaceCandidate } from './places-core';
export { normalizePlace } from './places-core';
export type { PlaceCandidate, PlaceKind } from './places-core';

/**
 * Ranked by golf relevance, not by population: a place with courses near it
 * beats one without, so a bare "Springfield" lands where a golfer can play.
 * `zips` (population density) only breaks ties among places that are equal on
 * courses — which is every place in the 45 states not yet onboarded.
 */
const ORDER = `ORDER BY (courses > 0) DESC, courses DESC, kind ASC, zips DESC, name ASC`;
const COLS = `name, state, lat, lng, kind, courses, zips`;

/** `IN (?,?,…)` fragment plus its params, or null for "no state filter". */
function stateFilter(states?: string[]): { sql: string; params: string[] } {
  if (!states || states.length === 0) return { sql: '', params: [] };
  return {
    sql: ` AND state IN (${states.map(() => '?').join(',')})`,
    params: states.map((s) => s.toUpperCase()),
  };
}

/**
 * Exact normalized-name match. `states` narrows the search — one code for a
 * typed "Concord, NH", or several while the user is still typing the state.
 */
export function lookupPlaces(name: string, states?: string[]): PlaceCandidate[] {
  const norm = normalizePlace(name);
  if (!norm) return [];
  const d = getDb();
  if (!hasPlaces(d)) return [];
  const f = stateFilter(states);
  const rows = d
    .prepare(`SELECT ${COLS} FROM places WHERE norm = ?${f.sql} ${ORDER}`)
    .all(norm, ...f.params);
  return (rows as Omit<PlaceCandidate, 'label'>[]).map(toCandidate);
}

/**
 * Prefix match for the typeahead. Uses an explicit range rather than LIKE so
 * idx_places_norm is used regardless of whether SQLite's LIKE optimization is
 * compiled in.
 */
export function prefixPlaces(prefix: string, states?: string[], limit = 6): PlaceCandidate[] {
  const norm = normalizePlace(prefix);
  if (norm.length < 2) return [];
  const d = getDb();
  if (!hasPlaces(d)) return [];
  const f = stateFilter(states);
  const rows = d
    .prepare(`SELECT ${COLS} FROM places WHERE norm >= ? AND norm < ?${f.sql} ${ORDER} LIMIT ?`)
    .all(norm, norm + '\u{10FFFF}', ...f.params, limit);
  return (rows as Omit<PlaceCandidate, 'label'>[]).map(toCandidate);
}
