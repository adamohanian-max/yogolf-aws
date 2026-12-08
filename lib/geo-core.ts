/**
 * Location resolver logic shared by the Next.js app (lib/geo.ts: zips.csv +
 * SQLite places) and the AWS Lambda (bundled JSON). Moved verbatim from
 * lib/geo.ts; only the two data lookups are injected.
 */
import type { PlaceCandidate } from './places-core';
import { bboxFor, stateCode, statePrefixes, SPECS, NON_STATE_BBOX } from './states';

export interface GeoDeps {
  zipToLatLng(zip: string): { lat: number; lng: number } | null;
  lookupPlaces(name: string, states?: string[]): PlaceCandidate[];
  prefixPlaces(prefix: string, states?: string[], limit?: number): PlaceCandidate[];
}

/** How precisely we pinned the query. A street address lands on its town. */
export type Precision = 'zip' | 'place' | 'state';

export interface ResolvedLocation {
  lat: number;
  lng: number;
  /** Canonical echo for the input box: "Concord, NH", "02134", "Montana". */
  label: string;
  precision: Precision;
}

export type LocationResolution =
  | { kind: 'resolved'; location: ResolvedLocation }
  | { kind: 'ambiguous'; candidates: PlaceCandidate[] }
  | { kind: 'notfound'; looksLikeAddress: boolean };

const ZIP_RE = /^\d{5}(-\d{4})?$/;

/**
 * Street-suffix tokens, used only to recognise and discard a street line.
 * This has to run on the raw text: normalizePlace expands "St" to "saint", so
 * "Main St" would otherwise normalize to "main saint" and never match.
 */
const STREET_SUFFIX =
  /\b(st|street|rd|road|ave|avenue|dr|drive|ln|lane|blvd|boulevard|way|ct|court|pl|place|hwy|highway|pkwy|parkway|cir|circle|ter|terrace|trl|trail|rte|route)\.?$/i;

function looksLikeStreet(s: string): boolean {
  return /^\d+[a-z]?\s+\S/i.test(s.trim()) || STREET_SUFFIX.test(s.trim());
}

/** "12 Main St" → "Main". Returns '' when nothing is left worth looking up. */
function stripStreet(s: string): string {
  return s
    .trim()
    .replace(/^\d+[a-z]?\s+/i, '')
    .replace(STREET_SUFFIX, '')
    .replace(/\b(north|south|east|west|n|s|e|w|ne|nw|se|sw)\.?$/i, '')
    .trim();
}

function place(c: PlaceCandidate): LocationResolution {
  return { kind: 'resolved', location: { lat: c.lat, lng: c.lng, label: c.label, precision: 'place' } };
}

/**
 * How far ahead the leader must be to skip asking. Measured against the real
 * catalog: Boston MA has 68 courses within 25 miles to Boston OH's 10 (6.8x) —
 * nobody typing "Boston" means Ohio. Springfield MA leads Springfield NH only
 * 32 to 14 (2.3x) and Washington IL leads Washington MA 20 to 17, and both of
 * those genuinely deserve the question.
 */
const DOMINANT = 3;

/**
 * Pick a place for a bare city name. Auto-resolves only when one candidate
 * dominates in golf terms; anything closer goes back as a list, because
 * silently landing in the wrong Springfield is worse than one extra click.
 */
function fromCandidates(hits: PlaceCandidate[]): LocationResolution | null {
  if (hits.length === 0) return null;
  if (hits.length === 1) return place(hits[0]);
  if (hits[0].courses > 0 && hits[0].courses >= DOMINANT * hits[1].courses) return place(hits[0]);
  return { kind: 'ambiguous', candidates: hits.slice(0, 6) };
}

export function makeGeo({ zipToLatLng, lookupPlaces, prefixPlaces }: GeoDeps) {
  /**
   * Turn what someone typed into the Location box into a coordinate.
   *
   * Synchronous and entirely offline by construction — everything it needs ships
   * with the build (data/zips.csv and the places table). That is what keeps an
   * optional network geocoder a bolt-on rather than a rewrite: it would hang off
   * the `notfound` arm, and nothing else would have to change.
   */
  function resolveLocation(query: string): LocationResolution {
    const q = query.trim();
    if (!q) return { kind: 'notfound', looksLikeAddress: false };

    // A bare zip is what this box always accepted; unchanged, and first.
    if (ZIP_RE.test(q)) {
      const loc = zipToLatLng(q);
      return loc
        ? { kind: 'resolved', location: { ...loc, label: q.slice(0, 5), precision: 'zip' } }
        : { kind: 'notfound', looksLikeAddress: false };
    }

    const segs = q.split(',').map((s) => s.trim()).filter(Boolean);
    let tail = segs[segs.length - 1];
    let state: string | null = null;

    // "Springfield, MA 01103" — the zip is strictly more precise than the town
    // centroid, so if it resolves it wins outright.
    const withZip = tail.match(/^(.*?)\s*(\d{5})(?:-\d{4})?$/);
    if (withZip) {
      const loc = zipToLatLng(withZip[2]);
      if (loc) return { kind: 'resolved', location: { ...loc, label: withZip[2], precision: 'zip' } };
      tail = withZip[1].trim();
    }

    state = stateCode(tail);
    // With a state tail, the city is the segment before it; anything earlier is
    // the street line and is dropped — a town centroid is well inside the noise
    // floor of a 5-100 mile radius. A lone token that happens to name a state is
    // still tried as a place first, so "Washington" can mean the city.
    const lone = segs.length === 1;
    const cityRaw = state && !lone ? segs[segs.length - 2] : tail;
    const filter = state && !lone ? [state] : undefined;

    if (cityRaw) {
      // "Montana" names two tiny places with no golf near either, and means the
      // state. "Washington" names a dozen with courses, and does not. Requiring
      // courses is what separates them without a special case for either.
      const keep = (hits: PlaceCandidate[]) =>
        lone && state ? hits.filter((h) => h.courses > 0) : hits;

      const direct = fromCandidates(keep(lookupPlaces(cityRaw, filter)));
      if (direct) return direct;
      if (looksLikeStreet(cityRaw)) {
        const stripped = stripStreet(cityRaw);
        if (stripped) {
          const viaStreet = fromCandidates(keep(lookupPlaces(stripped, filter)));
          if (viaStreet) return viaStreet;
        }
      }
    }

    // A state on its own ("Montana") is a legitimate, if coarse, search. This has
    // to come after the place lookup or "Washington" would centre on the state
    // rather than the city a golfer meant.
    const asState = stateCode(q);
    if (asState) {
      const b = bboxFor(asState);
      if (b) {
        return {
          kind: 'resolved',
          location: {
            lat: (b.minLat + b.maxLat) / 2,
            lng: (b.minLng + b.maxLng) / 2,
            label: SPECS[asState]?.name ?? NON_STATE_BBOX[asState]?.name ?? asState,
            precision: 'state',
          },
        };
      }
    }

    // With a state tail that matched nothing, the city is what failed — fall back
    // to the state itself rather than telling the user we found nothing at all.
    if (state) {
      const b = bboxFor(state);
      if (b) {
        return {
          kind: 'resolved',
          location: {
            lat: (b.minLat + b.maxLat) / 2,
            lng: (b.minLng + b.maxLng) / 2,
            label: SPECS[state]?.name ?? NON_STATE_BBOX[state]?.name ?? state,
            precision: 'state',
          },
        };
      }
    }

    return { kind: 'notfound', looksLikeAddress: looksLikeStreet(q) };
  }

  /**
   * Typeahead candidates. A trailing state narrows the search even half-typed:
   * "Concord, N" keeps the eight N-states rather than searching every Concord —
   * and it cannot go through normalizePlace, which would expand the bare "n" to
   * "north" and suggest Northbrook.
   */
  function suggestLocations(query: string, limit = 6): PlaceCandidate[] {
    const q = query.trim();
    if (!q || ZIP_RE.test(q) || /^\d+$/.test(q)) return [];
    const segs = q.split(',').map((s) => s.trim()).filter(Boolean);
    const tail = segs[segs.length - 1];
    const multi = segs.length >= 2;
    const states = multi ? statePrefixes(tail) : [];
    const city = multi && states.length ? segs[segs.length - 2] : tail;
    if (!city) return [];
    const filter = states.length ? states : undefined;
    const hits = prefixPlaces(city, filter, limit);
    if (hits.length || !looksLikeStreet(city)) return hits;
    const stripped = stripStreet(city);
    return stripped ? prefixPlaces(stripped, filter, limit) : [];
  }

  return { resolveLocation, suggestLocations };
}
