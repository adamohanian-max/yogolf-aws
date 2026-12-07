/**
 * Build the national place gazetteer the location box geocodes against.
 *
 *   npx tsx scripts/build_places.ts [--year 2024] [--from <dir>] [--out <path>]
 *
 * Source: the US Census Bureau Gazetteer files (public domain). Two of them,
 * because neither is sufficient alone:
 *
 *   - place_national   — incorporated places + CDPs. Has Boston and Cambridge.
 *   - cousubs_national — county subdivisions. The ONLY source for most New
 *                        England towns: Natick and Brookline appear in the
 *                        place file marked FUNCSTAT=F ("fictitious"), because
 *                        there the place is coextensive with the town.
 *
 * Output: data/places.tsv — a REVIEWED, checked-in artifact, deliberately NOT
 * part of `npm run build`, for the same reasons build_authoritative.ts isn't:
 * the Census publishes annually so a per-deploy fetch buys nothing, it would
 * make every deploy depend on census.gov being up, and an upstream schema
 * change would silently corrupt geocoding for every user with no human in the
 * loop. Because the TSV is committed, `npm run seed` — which DOES run in the
 * build — stays fully offline.
 *
 * Two upstream traps this script exists to absorb:
 *
 *  1. The two files have DIFFERENT COLUMN LAYOUTS. cousubs has no LSAD column,
 *     so its lat/lng sit at index 9/10 rather than 10/11. Parsing both with one
 *     column map silently writes ALAND_SQMI into `lat` and every New England
 *     town lands in the Atlantic. Hence two column maps and a header assertion.
 *
 *  2. NAME carries the legal/statistical suffix ("Abbeville city", "Abanda
 *     CDP"), but not always — "Carson City" is LSAD 00 and carries none. The
 *     discriminator is CASE: the suffix Census appends is lowercase, while a
 *     word that is genuinely part of the name is capitalized. So the strip is
 *     case-sensitive, which keeps "Carson City" and "Dallas City township"
 *     intact while still reducing "Lake City city" to "Lake City".
 */
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { bboxFor, inBBox } from '../lib/states';
import { normalizePlace } from '../lib/places';

const args = process.argv.slice(2);
const argOf = (flag: string, dflt: string) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const YEAR = argOf('--year', '2024');
const FROM = args.indexOf('--from') >= 0 ? argOf('--from', '') : null;
const OUT = argOf('--out', path.join(process.cwd(), 'data', 'places.tsv'));

const BASE = `https://www2.census.gov/geo/docs/maps-data/data/gazetteer/${YEAR}_Gazetteer`;

/**
 * Both gazetteer archives hold exactly one deflated member, so a full zip
 * library would be a dependency for thirty lines of header arithmetic.
 *
 * Z_SYNC_FLUSH is load-bearing: the member may be followed by a data
 * descriptor, and inflateRawSync's default Z_FINISH throws Z_BUF_ERROR on the
 * trailing bytes rather than returning the (complete) inflated content.
 */
function unzipSingleMember(buf: Buffer): string {
  if (buf.readUInt32LE(0) !== 0x04034b50) throw new Error('not a zip file');
  const method = buf.readUInt16LE(8);
  const start = 30 + buf.readUInt16LE(26) + buf.readUInt16LE(28); // + nameLen + extraLen
  const end = buf.indexOf(Buffer.from('PK\x01\x02', 'latin1')); // central directory
  const body = buf.subarray(start, end < 0 ? buf.length : end);
  const out =
    method === 0
      ? body
      : zlib.inflateRawSync(body, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
  return out.toString('utf8');
}

async function load(kind: 'place' | 'cousubs'): Promise<string> {
  const stem = `${YEAR}_Gaz_${kind}_national`;
  if (FROM) {
    const p = path.join(FROM, `${stem}.txt`);
    console.log(`  reading ${p}`);
    return fs.readFileSync(p, 'utf8');
  }
  const url = `${BASE}/${stem}.zip`;
  console.log(`  fetching ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return unzipSingleMember(Buffer.from(await res.arrayBuffer()));
}

// Fields are trailing-space padded (fixed-width remnants), so every one is trimmed.
const PLACE_COLS = { usps: 0, name: 3, funcstat: 5, lat: 10, lng: 11 };
const COUSUB_COLS = { usps: 0, name: 3, funcstat: 4, lat: 9, lng: 10 };
const PLACE_HEADER = ['USPS', 'GEOID', 'ANSICODE', 'NAME', 'LSAD', 'FUNCSTAT', 'ALAND', 'AWATER', 'ALAND_SQMI', 'AWATER_SQMI', 'INTPTLAT', 'INTPTLONG'];
const COUSUB_HEADER = ['USPS', 'GEOID', 'ANSICODE', 'NAME', 'FUNCSTAT', 'ALAND', 'AWATER', 'ALAND_SQMI', 'AWATER_SQMI', 'INTPTLAT', 'INTPTLONG'];

/**
 * The suffixes Census appends to NAME, longest first so "city and borough"
 * wins over "borough". Matched CASE-SENSITIVELY and with the leading space —
 * see trap 2 in the header comment.
 */
const SUFFIXES = [
  ' consolidated government', ' metropolitan government', ' unified government',
  ' unorganized territory', ' charter township', ' city and borough',
  ' urban county', ' metro township', ' municipality', ' reservation',
  ' zona urbana', ' corporation', ' plantation', ' comunidad', ' township',
  ' precinct', ' district', ' purchase', ' location', ' borough', ' village',
  ' county', ' grant', ' city', ' town', ' gore', ' CDP', ' area',
];

/** New England towns: "Agawam Town city" → "Agawam". The doubled label is a
 *  Census artifact of a place coextensive with its town; nobody says "Agawam Town". */
const TOWN_STATES = new Set(['CT', 'MA', 'ME', 'NH', 'RI', 'VT']);

function stripName(raw: string, state: string): string {
  let n = raw.trim().replace(/ \((?:balance|pt\.)\)$/, '').trim();
  for (const suf of SUFFIXES) {
    if (n.endsWith(suf) && n.length > suf.length) {
      n = n.slice(0, -suf.length).trim();
      break;
    }
  }
  if (TOWN_STATES.has(state) && n.endsWith(' Town')) n = n.slice(0, -' Town'.length).trim();
  return n;
}

interface Row { name: string; state: string; lat: number; lng: number; kind: 1 | 2 | 3 }

function parse(text: string, kind: 'place' | 'cousubs', stats: Record<string, number>): Row[] {
  const lines = text.split('\n');
  const header = lines[0].split('\t').map((f) => f.trim());
  const expect = kind === 'place' ? PLACE_HEADER : COUSUB_HEADER;
  if (header.length !== expect.length || expect.some((h, i) => header[i] !== h)) {
    throw new Error(
      `${kind}: unexpected header — upstream layout changed.\n  expected: ${expect.join(',')}\n  got:      ${header.join(',')}`
    );
  }
  const C = kind === 'place' ? PLACE_COLS : COUSUB_COLS;
  const out: Row[] = [];
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    const f = line.split('\t').map((x) => x.trim());
    const state = f[C.usps];
    const funcstat = f[C.funcstat];
    stats.read++;

    // Drop only the fictitious. NOT the "nonfunctioning" ones: FUNCSTAT=N is
    // just four rows, and they are Washington DC, Louisville KY, Houma LA and
    // Tribune KS — real cities whose government is coextensive with a county.
    // For cousubs, keeping A/B/C/G drops the ~5.5k CCD statistical areas
    // ("Autaugaville CCD") along with the fictitious entries.
    if (kind === 'place' ? funcstat === 'F' : !'ABCG'.includes(funcstat)) {
      stats.funcstat++;
      continue;
    }
    const box = bboxFor(state);
    if (!box) { stats.offshore++; continue; } // territories other than DC/PR

    const lat = parseFloat(f[C.lat]);
    const lng = parseFloat(f[C.lng]);
    if (!inBBox(box, lat, lng)) { stats.badcoord++; continue; }

    const name = stripName(f[C.name], state);
    if (!name) { stats.noname++; continue; }
    out.push({ name, state, lat, lng, kind: kind === 'cousubs' ? 2 : funcstat === 'S' ? 3 : 1 });
  }
  return out;
}

async function main() {
  const stats: Record<string, number> = { read: 0, funcstat: 0, offshore: 0, badcoord: 0, noname: 0 };
  console.log(`Census ${YEAR} Gazetteer:`);
  const [placeTxt, cousubTxt] = [await load('place'), await load('cousubs')];
  const rows = [...parse(placeTxt, 'place', stats), ...parse(cousubTxt, 'cousubs', stats)];

  // One entry per (state, search key); an incorporated place outranks a town,
  // which outranks a CDP.
  const best = new Map<string, Row>();
  for (const r of rows) {
    const k = `${r.state}|${normalizePlace(r.name)}`;
    const prev = best.get(k);
    if (!prev || r.kind < prev.kind) best.set(k, r);
  }

  const final = [...best.values()].sort(
    (a, b) => a.state.localeCompare(b.state) || normalizePlace(a.name).localeCompare(normalizePlace(b.name))
  );
  const body =
    'name\tstate\tlat\tlng\tkind\n' +
    final.map((r) => `${r.name}\t${r.state}\t${r.lat.toFixed(4)}\t${r.lng.toFixed(4)}\t${r.kind}`).join('\n') +
    '\n';
  fs.writeFileSync(OUT, body, 'utf8');

  const byKind = (k: number) => final.filter((r) => r.kind === k).length;
  console.log(
    `\n  ${stats.read} rows read → dropped ${stats.funcstat} fictitious/nonfunctioning, ` +
      `${stats.offshore} outside the 50 states + DC/PR, ${stats.badcoord} failing the state bbox, ${stats.noname} unnamed`
  );
  console.log(`  ${rows.length} kept → ${final.length} after dedupe ` +
    `(${byKind(1)} places, ${byKind(2)} towns, ${byKind(3)} CDPs)`);
  console.log(`  → ${path.relative(process.cwd(), OUT)}  ${(body.length / 1024 / 1024).toFixed(2)} MB`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
