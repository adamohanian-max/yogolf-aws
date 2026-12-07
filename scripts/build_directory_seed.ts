/**
 * Auto-fill fallback coverage from the authoritative rosters.
 *
 * Reads data/seed/authoritative_<st>.tsv (the ground-truth list of every course
 * in a state — see scripts/build_authoritative.ts) and, for every course in that
 * state's required access set (public / semi-private / municipal, plus resort
 * where the state's resorts sell public tee times) NOT already covered by a live
 * provider seed, emits a `fallback` record with a "Check availability" booking
 * deep-link. This is what guarantees the catalog is never missing a course:
 * worst case a course is present with a booking link, and seed.ts upgrades it to
 * a live record automatically once a provider harvester finds its booking
 * platform.
 *
 *   npx tsx scripts/build_directory_seed.ts [STATE...]     # default: MA NH
 *
 * Output: data/seed/directory_fallback_<st>.json, one per state.
 */
import fs from 'fs';
import path from 'path';
import { getState, inBBox, ONBOARDED, type StateConfig } from './states';

const seedDir = path.join(process.cwd(), 'data', 'seed');

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/\b(golf|club|course|country|the|at|links|cc|gc|municipal|of)\b/g, '')
    .replace(/[^a-z0-9]+/g, '')
    .trim();
}
function idSlug(s: string): string {
  return s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

const codes = (process.argv.slice(2).length ? process.argv.slice(2) : ONBOARDED).map((c) =>
  c.toUpperCase()
);
const states = codes.map(getState);
const fallbackFiles = new Set(states.map((s) => s.fallbackFile));

// Existing course name slugs from all non-directory course seed files (live
// providers + manual), keyed BY STATE. A roster course matching one of its own
// state's live records is already covered, so we don't emit a duplicate fallback.
//
// State-scoping is load-bearing: the catalog is national and course names repeat
// across states, so a global set silently swallows real courses — NH's Amherst
// Country Club looked covered by MA's Amherst Golf Club, Highland Links (Holderness
// NH) by Highland Links (North Truro MA), Mountain View (Whitefield NH) by a Utah
// course, and Pine Valley Golf Links (Pelham NH) by a Wisconsin one.
const existingByState = new Map<string, Set<string>>();
for (const f of fs.readdirSync(seedDir)) {
  if (!f.endsWith('.json') || f.startsWith('ratings_') || f.startsWith('_')) continue;
  if (fallbackFiles.has(f)) continue; // don't dedup against our own output
  const recs = JSON.parse(fs.readFileSync(path.join(seedDir, f), 'utf8')) as {
    name: string;
    state: string;
  }[];
  for (const r of recs) {
    const st = (r.state ?? '').toUpperCase();
    let set = existingByState.get(st);
    if (!set) existingByState.set(st, (set = new Set()));
    set.add(slug(r.name));
  }
}

interface RosterRow {
  name: string;
  town: string;
  access: string;
  lat: string;
  lng: string;
  address: string;
}

function townCentroids(state: StateConfig): Map<string, { lat: number; lng: number }> {
  const towns = new Map<string, { lat: number; lng: number }>();
  if (!state.townsFile) return towns;
  const p = path.join(process.cwd(), state.townsFile);
  if (!fs.existsSync(p)) return towns;
  for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
    const [name, lat, lng] = line.split('\t');
    if (name) towns.set(name.toLowerCase(), { lat: parseFloat(lat), lng: parseFloat(lng) });
  }
  return towns;
}

function buildState(state: StateConfig): void {
  const rosterPath = path.join(seedDir, state.rosterFile);
  if (!fs.existsSync(rosterPath)) {
    console.warn(`${state.code}: no ${state.rosterFile} — skipping (run build_authoritative.ts ${state.code})`);
    return;
  }
  const roster: RosterRow[] = fs
    .readFileSync(rosterPath, 'utf8')
    .split('\n')
    .slice(1) // header
    .filter(Boolean)
    .map((l) => {
      const [name, town, access, lat, lng, address] = l.split('\t');
      return { name, town, access, lat, lng, address: address ?? '' };
    });

  // Town centroids, used when the roster row has no coordinates of its own.
  const towns = townCentroids(state);
  const existing = existingByState.get(state.code) ?? new Set<string>();
  const lc = state.code.toLowerCase();

  const records: Record<string, unknown>[] = [];
  const seenIds = new Set<string>();
  let added = 0;
  let skippedExisting = 0;
  let skippedNotRequired = 0;
  let skippedNoGeo = 0;

  for (const row of roster) {
    if (!state.required.has(row.access as never)) {
      skippedNotRequired++;
      continue;
    }
    if (existing.has(slug(row.name))) {
      skippedExisting++;
      continue;
    }
    // Prefer the roster's own coordinates; fall back to the town centroid.
    let lat = parseFloat(row.lat);
    let lng = parseFloat(row.lng);
    if (!inBBox(state.bbox, lat, lng)) {
      const geo = towns.get(row.town.toLowerCase());
      if (!geo) {
        skippedNoGeo++;
        console.warn(
          `${state.code}: no usable coordinates and no centroid for "${row.name}" (${row.town}) — ` +
            `fix the lat/lng in ${state.rosterFile} by hand`
        );
        continue;
      }
      lat = geo.lat;
      lng = geo.lng;
    }
    let id = `${lc}-${idSlug(row.name)}`;
    if (seenIds.has(id)) id = `${id}-${idSlug(row.town)}`;
    seenIds.add(id);
    records.push({
      id,
      name: row.name,
      address: row.address || null,
      town: row.town,
      state: state.code,
      zip: null,
      lat,
      lng,
      phone: null,
      website: null,
      holes_total: 18,
      provider: 'fallback',
      provider_config: {},
      booking_url: `https://www.google.com/search?q=${encodeURIComponent(
        row.name + ' ' + row.town + ' ' + state.code + ' golf tee times'
      )}`,
      google_rating: null,
      google_reviews: null,
      golfpass_rating: null,
      other_ratings: null,
      is_public: 1,
      notes: 'directory fallback (authoritative roster)',
    });
    added++;
  }

  fs.writeFileSync(path.join(seedDir, state.fallbackFile), JSON.stringify(records, null, 2));
  console.log(
    `${state.code}: +${added} fallback courses, ${skippedExisting} already live, ` +
      `${skippedNotRequired} not required (private/military${state.required.has('resort') ? '' : '/resort'}), ` +
      `${skippedNoGeo} no geo → ${state.fallbackFile}`
  );
}

for (const state of states) buildState(state);
