/**
 * Place-lookup logic shared by the SQLite store (lib/places.ts, the Next.js
 * app) and the in-memory JSON store (the AWS Lambda). Pure: no fs, no SQLite.
 */

/** 1 incorporated place, 2 active town/MCD, 3 CDP. Lower wins a name collision. */
export type PlaceKind = 1 | 2 | 3;

export interface PlaceCandidate {
  name: string;
  state: string;
  lat: number;
  lng: number;
  kind: PlaceKind;
  /** Courses within 25 miles, precomputed at seed time. Drives ranking. */
  courses: number;
  /** Zip centroids within 10 miles — a population proxy, the tiebreak. */
  zips: number;
  /** "Springfield, MA" — what the input box and the dropdown show. */
  label: string;
}

/**
 * Fold a typed place name to its search key.
 *
 * Diacritics are stripped so `Cañon City` is reachable by typing `canon city`
 * (81 gazetteer rows are non-ASCII), and the abbreviations people actually type
 * are expanded — nobody types "Saint Louis". This MUST stay identical across
 * the generator, the loader and the query, or a row becomes unreachable.
 */
export function normalizePlace(s: string): string {
  const expand: Record<string, string> = {
    st: 'saint', 'st.': 'saint', ste: 'sainte', 'ste.': 'sainte',
    ft: 'fort', 'ft.': 'fort', mt: 'mount', 'mt.': 'mount',
    n: 'north', s: 'south', e: 'east', w: 'west',
  };
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .map((w) => expand[w] ?? w)
    .join(' ');
}

export function toCandidate(r: Omit<PlaceCandidate, 'label'>): PlaceCandidate {
  return { ...r, label: `${r.name}, ${r.state}` };
}

/**
 * Ranked by golf relevance, not by population: a place with courses near it
 * beats one without, so a bare "Springfield" lands where a golfer can play.
 * Same order as the SQL `ORDER BY (courses > 0) DESC, courses DESC, kind ASC,
 * zips DESC, name ASC` (BINARY collation = plain code-unit comparison).
 */
export function comparePlaces(a: Omit<PlaceCandidate, 'label'>, b: Omit<PlaceCandidate, 'label'>): number {
  return (
    Number(b.courses > 0) - Number(a.courses > 0) ||
    b.courses - a.courses ||
    a.kind - b.kind ||
    b.zips - a.zips ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  );
}

/** Compact row as stored in places.json: [name, state, norm, lat, lng, kind, courses, zips]. */
export type PlaceRow = [string, string, string, number, number, PlaceKind, number, number];

export interface PlaceStore {
  /** Exact normalized-name match, optionally limited to some states. */
  lookupPlaces(name: string, states?: string[]): PlaceCandidate[];
  /** Prefix match for the typeahead. */
  prefixPlaces(prefix: string, states?: string[], limit?: number): PlaceCandidate[];
}

/**
 * In-memory equivalent of the SQLite `places` queries in lib/places.ts, over
 * rows sorted by norm (binary search finds the prefix range).
 */
export function makeJsonPlaceStore(rows: PlaceRow[]): PlaceStore {
  const sorted = rows
    .map(([name, state, norm, lat, lng, kind, courses, zips]) => ({ name, state, norm, lat, lng, kind, courses, zips }))
    .sort((a, b) => (a.norm < b.norm ? -1 : a.norm > b.norm ? 1 : 0));

  const lowerBound = (key: string) => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid].norm < key) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  const select = (from: number, until: (norm: string) => boolean, states?: string[]) => {
    const want = states && states.length ? new Set(states.map((s) => s.toUpperCase())) : null;
    const out: Omit<PlaceCandidate, 'label'>[] = [];
    for (let i = from; i < sorted.length && until(sorted[i].norm); i++) {
      const r = sorted[i];
      if (want && !want.has(r.state)) continue;
      out.push({ name: r.name, state: r.state, lat: r.lat, lng: r.lng, kind: r.kind, courses: r.courses, zips: r.zips });
    }
    return out.sort(comparePlaces);
  };

  return {
    lookupPlaces(name, states) {
      const norm = normalizePlace(name);
      if (!norm) return [];
      return select(lowerBound(norm), (n) => n === norm, states).map(toCandidate);
    },
    prefixPlaces(prefix, states, limit = 6) {
      const norm = normalizePlace(prefix);
      if (norm.length < 2) return [];
      return select(lowerBound(norm), (n) => n.startsWith(norm), states).slice(0, limit).map(toCandidate);
    },
  };
}
