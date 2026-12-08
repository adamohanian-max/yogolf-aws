/**
 * Fixture check for the offline location resolver (lib/geo.ts resolveLocation).
 *
 *   npx tsx scripts/verify_geocode.ts
 *
 * Unlike verify_search.ts this needs no running server — the resolver is
 * synchronous and reads only the bundled zip table and the places table, so the
 * ranking rules can be iterated here directly. Requires `npm run seed` first.
 */
import fs from 'fs';
import path from 'path';
import * as sqliteGeo from '../lib/geo';
import { makeGeo } from '../lib/geo-core';
import { makeJsonPlaceStore, type PlaceRow } from '../lib/places-core';

// --json: run the same fixtures against the AWS Lambda's bundled data
// (aws/lambda/data/places.json + zips.json) instead of SQLite + zips.csv.
const useJson = process.argv.includes('--json');
const { resolveLocation, suggestLocations } = useJson ? jsonGeo() : sqliteGeo;
console.log(`resolver: ${useJson ? 'JSON (AWS Lambda data)' : 'SQLite (Next.js app)'}`);

function jsonGeo() {
  const dir = path.join(__dirname, '..', 'aws', 'lambda', 'data');
  const rows = JSON.parse(fs.readFileSync(path.join(dir, 'places.json'), 'utf8')) as PlaceRow[];
  const zips = JSON.parse(fs.readFileSync(path.join(dir, 'zips.json'), 'utf8')) as Record<string, [number, number]>;
  const store = makeJsonPlaceStore(rows);
  return makeGeo({
    zipToLatLng: (zip) => {
      const z = zips[zip.trim().slice(0, 5)];
      return z ? { lat: z[0], lng: z[1] } : null;
    },
    lookupPlaces: store.lookupPlaces,
    prefixPlaces: store.prefixPlaces,
  });
}
import { haversineMiles } from '../lib/distance';

type Expect =
  | { near: [number, number]; within: number; precision?: string; label?: string }
  | { ambiguous: string[] }
  | { notfound: true };

const CASES: [string, Expect][] = [
  // the path that already existed — must not drift
  ['02134', { near: [42.3535, -71.1329], within: 1, precision: 'zip', label: '02134' }],
  ['02134-1234', { near: [42.3535, -71.1329], within: 1, precision: 'zip' }],
  ['  02134  ', { near: [42.3535, -71.1329], within: 1, precision: 'zip' }],

  // plain city and town names
  ['Boston', { near: [42.3386, -71.0183], within: 5, precision: 'place', label: 'Boston, MA' }],
  ['Chicago', { near: [41.8375, -87.6866], within: 5, label: 'Chicago, IL' }],
  ['Naperville', { near: [41.748, -88.162], within: 6, label: 'Naperville, IL' }],

  // New England towns — these exist ONLY in the county-subdivision file
  ['Natick', { near: [42.2848, -71.3488], within: 5, label: 'Natick, MA' }],
  ['Brookline, MA', { near: [42.3239, -71.142], within: 5, label: 'Brookline, MA' }],
  ['Concord, NH', { near: [43.22, -71.54], within: 8, label: 'Concord, NH' }],

  // a town the Census names neither as a place nor a subdivision — it is in the
  // catalog, so the course-town union has to be what makes it resolve
  ['Cotuit, MA', { near: [41.62, -70.44], within: 8, label: 'Cotuit, MA' }],

  // state qualifiers, in both spellings, and case-insensitively
  ['Springfield, MA', { near: [42.115, -72.54], within: 8, label: 'Springfield, MA' }],
  ['springfield, illinois', { near: [39.78, -89.65], within: 10, label: 'Springfield, IL' }],
  ['CONCORD, nh', { near: [43.22, -71.54], within: 8 }],

  // ambiguity: many Springfields have courses near them, so this must ask
  ['Springfield', { ambiguous: ['Springfield, MA', 'Springfield, IL'] }],

  // city + state + zip: the zip is more precise and wins
  ['Springfield, MA 01103', { near: [42.1015, -72.5898], within: 2, precision: 'zip' }],

  // street addresses land on their town
  ['1 City Hall Sq, Boston, MA', { near: [42.3386, -71.0183], within: 6, label: 'Boston, MA' }],
  ['12 Main St, Concord, NH', { near: [43.22, -71.54], within: 8, label: 'Concord, NH' }],
  ['500 Boylston Street, Boston', { near: [42.3386, -71.0183], within: 6 }],

  // punctuation and abbreviation folding
  ['St. Charles, IL', { near: [41.93, -88.3], within: 8, label: 'St. Charles, IL' }],
  ['Saint Charles, IL', { near: [41.93, -88.3], within: 8 }],
  ['Wilkes-Barre, PA', { near: [41.245, -75.88], within: 8 }],
  ['Cañon City, CO', { near: [38.4419, -105.2209], within: 5 }],
  ['canon city, co', { near: [38.4419, -105.2209], within: 5 }],

  // a state on its own is coarse but legitimate
  ['Montana', { near: [47.0, -109.65], within: 200, precision: 'state', label: 'Montana' }],
  ['RI', { near: [41.6, -71.5], within: 60, precision: 'state' }],

  // "Washington" names a dozen towns with golf near them AND a state, so the
  // honest answer is to ask. It must NOT silently centre on the state.
  ['Washington', { ambiguous: ['Washington, DC'] }],
  ['Washington, DC', { near: [38.9042, -77.0165], within: 5, label: 'Washington, DC' }],
  ['Louisville, KY', { near: [38.2247, -85.7406], within: 5, label: 'Louisville, KY' }],

  // nothing usable
  ['zzzzqqqq', { notfound: true }],
  ['', { notfound: true }],
  ['99999', { notfound: true }],
];

function check(q: string, e: Expect): string | null {
  const r = resolveLocation(q);
  if ('notfound' in e) return r.kind === 'notfound' ? null : `expected notfound, got ${r.kind}`;
  if ('ambiguous' in e) {
    if (r.kind !== 'ambiguous') return `expected ambiguous, got ${r.kind}`;
    const labels = r.candidates.map((c) => c.label);
    const missing = e.ambiguous.filter((l) => !labels.includes(l));
    return missing.length ? `missing ${missing.join(' / ')} in [${labels.join(', ')}]` : null;
  }
  if (r.kind !== 'resolved') return `expected resolved, got ${r.kind}`;
  const { lat, lng, label, precision } = r.location;
  const d = haversineMiles(lat, lng, e.near[0], e.near[1]);
  if (d > e.within) return `${d.toFixed(1)} mi from expected (limit ${e.within}) — got ${label} ${lat},${lng}`;
  if (e.precision && precision !== e.precision) return `precision ${precision}, expected ${e.precision}`;
  if (e.label && label !== e.label) return `label "${label}", expected "${e.label}"`;
  return null;
}

let pass = 0;
for (const [q, e] of CASES) {
  const msg = check(q, e);
  if (msg) console.log(`✗ FAIL  ${JSON.stringify(q)} — ${msg}`);
  else { console.log(`✓ PASS  ${JSON.stringify(q)}`); pass++; }
}

// The typeahead shares the parser, so a couple of shape checks ride along.
const suggestChecks: [string, (c: string[]) => string | null][] = [
  ['newt', (c) => (c.some((l) => l.startsWith('Newton, ')) ? null : `no Newton in [${c.join(', ')}]`)],
  ['concord, n', (c) => (c.includes('Concord, NH') ? null : `no Concord, NH in [${c.join(', ')}]`)],
  ['02134', (c) => (c.length === 0 ? null : `a zip should not suggest places, got [${c.join(', ')}]`)],
];
for (const [q, fn] of suggestChecks) {
  const msg = fn(suggestLocations(q).map((c) => c.label));
  if (msg) console.log(`✗ FAIL  suggest ${JSON.stringify(q)} — ${msg}`);
  else { console.log(`✓ PASS  suggest ${JSON.stringify(q)}`); pass++; }
}

const total = CASES.length + suggestChecks.length;
console.log(`\n${pass}/${total} checks passed`);
process.exit(pass === total ? 0 : 1);
