/**
 * Build the authoritative roster of a state's golf courses — the ground truth
 * that the coverage audit (scripts/audit_coverage.ts) reconciles the catalog
 * against.
 *
 *   npx tsx scripts/build_authoritative.ts [STATE=MA]
 *
 * The source is that state's directory site (see scripts/states.ts), which
 * enumerates every course with its town, coordinates, and Course Type (Public /
 * Semi-Private / Municipal / Private / Resort / Military). MA and NH run the
 * same CMS, so one parser serves both. We also union in any name already in the
 * state's legacy name/town TSV or the built DB that the directory happens to
 * miss, so the roster is a superset, never a subset, of what we already ship.
 *
 * Output: data/seed/authoritative_<st>.tsv — a REVIEWED, checked-in artifact
 * (columns: name, town, access, lat, lng, address, source). Scraping is flaky,
 * so this is regenerated and diffed by a human, not fetched at build time.
 * `access` is one of public|semi|muni|private|military|resort; the audit
 * requires every row in the state's `required` set to be covered or excluded.
 */
import fs from 'fs';
import path from 'path';
import https from 'https';
import Database from 'better-sqlite3';
import {
  getState,
  inBBox,
  loadExclusions,
  nameKey as key,
  STATES,
  unescapeSiteText,
  type Access,
  type StateConfig,
} from './states';

const state: StateConfig = getState(process.argv[2] ?? 'MA');
const seedDir = path.join(process.cwd(), 'data', 'seed');
const outPath = path.join(seedDir, state.rosterFile);

// Known towns, used to reject slug collisions that resolve to another state
// (e.g. a "Crosswinds" page that is actually Savannah, GA). Only configured for
// MA; states without a town file rely on the state token in the marker address.
const knownTowns = new Set(
  state.townsFile
    ? fs
        .readFileSync(path.join(process.cwd(), state.townsFile), 'utf8')
        .split('\n')
        .map((l) => l.split('\t')[0]?.toLowerCase().trim())
        .filter(Boolean)
    : []
);

// The directory sites' TLS chains don't validate in Node; the data is public.
const agent = new https.Agent({ rejectUnauthorized: false });

// Generous on purpose. These sites are slow under load — illinoisgolf.com's map
// page (650 markers) measured 31.8s — so a tight timeout throws away the very
// request that carries every course's canonical ref. This is a backstop against
// a socket that never returns, not a latency budget.
const REQUEST_TIMEOUT_MS = 90_000;

function fetchText(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = https
      .get(url, { agent, headers: { 'User-Agent': 'yogolf-roster/1.0' } }, (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return resolve(fetchText(new URL(res.headers.location, url).toString()));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        }
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      })
      .on('error', reject);
    // Without this a stalled connection holds its pool slot forever — across a
    // 50-state scrape that quietly wedges the whole run.
    r.setTimeout(REQUEST_TIMEOUT_MS, () => r.destroy(new Error(`timeout for ${url}`)));
  });
}

/** POST a form-encoded body — the city search on golftrips-hosted states. */
function postForm(url: string, fields: Record<string, string>): Promise<string> {
  const body = new URLSearchParams(fields).toString();
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method: 'POST',
        agent,
        headers: {
          'User-Agent': 'yogolf-roster/1.0',
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      }
    );
    req.on('error', reject);
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error(`timeout for ${url}`)));
    req.write(body);
    req.end();
  });
}

/** Match the directory's own URL slugs, e.g. "Amesbury Golf & Country Club" → amesbury-golf-country-club. */
function siteSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, '-');
}

/**
 * Candidate slugs to try for a name, in order. The directory sometimes shortens
 * slugs by dropping a trailing designation ("Granite Links Golf Club" →
 * granite-links), so fall back to progressively trimmed forms.
 */
function slugVariants(name: string): string[] {
  const full = siteSlug(name);
  const variants = [full];
  for (const suffix of [
    '-golf-club',
    '-golf-course',
    '-country-club',
    '-golf-links',
    '-golf',
    '-club',
    '-course',
  ]) {
    if (full.endsWith(suffix)) variants.push(full.slice(0, -suffix.length));
  }
  // The directory also abbreviates the trailing designation instead of dropping
  // it ("Four Oaks Country Club" → four-oaks-cc, not four-oaks-country-club).
  // Without these the detail page 302-redirects to the index and the course is
  // silently lost (see parseDetail's name-key guard, which turns that miss loud).
  for (const [long, abbr] of [
    ['-country-club', '-cc'],
    ['-golf-club', '-gc'],
    ['-golf-course', '-gc'],
    ['-golf-links', '-gl'],
  ] as const) {
    if (full.endsWith(long)) variants.push(full.slice(0, -long.length) + abbr);
  }
  return [...new Set(variants)];
}

function classify(name: string, courseType: string): Access {
  const t = courseType.toLowerCase();
  if (/\bmunicipal\b/i.test(name)) return 'muni';
  if (t.includes('semi')) return 'semi';
  if (t.includes('private')) return 'private';
  if (t.includes('military')) return 'military';
  if (t.includes('resort')) return 'resort';
  // Directory lumps town-owned munis under "Public"; keep them public unless the
  // name flags municipal (handled above). Everything else public.
  return 'public';
}

interface Row {
  name: string;
  town: string;
  access: Access;
  lat: string;
  lng: string;
  address: string;
  source: string;
}

/**
 * A CMS map marker. Detail pages carry one for the course itself:
 *
 *   MYMAP.placeMarker(
 *       "721", "Amesbury\x20Golf\x20\x26\x20Country\x20Club",
 *       "50\x20Monroe\x20St<br>Amesbury MA 01913",
 *       42.856934, -70.909836, "", "Semi\x2DPrivate"
 *   );
 *
 * …and the state map page carries one per course, where the coordinates are
 * quoted and the sixth field is the course's canonical detail-page ref:
 *
 *   MYMAP.placeMarker(
 *       "3583", "Countryside\x20Golf\x20Club",
 *       "20\x20Country\x20Club\x20Ln <br/> Dunbarton NH 3045 <br/> 603\x2D774\x2D5031",
 *       "43.017917", "\x2D71.528097", "../golfcourses/3583", "Public"
 *   );
 *
 * One regex reads both: fields may span lines, coordinates may or may not be
 * quoted, and every field may carry \xNN escapes (so capture raw, unescape after).
 */
const MARKER =
  /MYMAP\.placeMarker\(\s*"([^"]*)"\s*,\s*"([^"]*)"\s*,\s*"([^"]*)"\s*,\s*"?([^",\s]*)"?\s*,\s*"?([^",\s]*)"?\s*,\s*"([^"]*)"\s*,\s*"([^"]*)"/g;

interface Marker {
  id: string;
  name: string;
  address: string;
  lat: string;
  lng: string;
  ref: string;
  courseType: string;
}

function* markers(html: string): Generator<Marker> {
  for (const m of html.matchAll(MARKER)) {
    const [, id, name, address, lat, lng, ref, courseType] = m.map((x) =>
      x === undefined ? x : unescapeSiteText(x)
    );
    yield { id, name: name.trim(), address, lat, lng, ref, courseType };
  }
}

/**
 * Address segments. Detail pages emit "<street><br><Town ST ZIP>"; the map page
 * appends a phone segment, so never assume the town is the last one.
 */
const segments = (addr: string) => addr.split(/<br\s*\/?>/i).map((s) => s.replace(/\s+/g, ' ').trim());

/** Zips beginning 0 sometimes lose the leading digit (01451 → "1451"). */
const townRe = new RegExp(`^(.+?)\\s+${state.code}(?:\\s+\\d{4,5})?$`, 'i');

function parseTown(addr: string): string {
  // "62 High Bank Rd <br> South Yarmouth MA 02664" → "South Yarmouth"
  for (const seg of segments(addr)) {
    const m = seg.match(townRe);
    if (m) return m[1].trim();
  }
  return segments(addr).pop() ?? '';
}

/**
 * The directory is a national network sharing one slug namespace, so a state's
 * dropdown name can resolve to another state's detail page — six NH names do
 * (Countryside GC → Kaukauna WI, Manchester CC → Manchester CT, …). The marker
 * address carries the real state, so require it to be ours.
 */
function addressInState(addr: string): boolean {
  return segments(addr).some((seg) => townRe.test(seg));
}

function parseStreet(addr: string): string {
  // "62 High Bank Rd <br> South Yarmouth MA 02664" → "62 High Bank Rd"
  return segments(addr)[0] ?? '';
}

type Parsed = Omit<Row, 'source'>;

function fromMarker(mk: Marker, fallbackName: string): Parsed {
  // The source occasionally emits garbage coordinates (NH's Lochmere detail page
  // returns 2.16,-84.20, in the Pacific). Blank them rather than shipping a
  // course into the wrong hemisphere; build_directory_seed then geocodes from
  // the town centroid, or warns loudly if it can't.
  const good = inBBox(state.bbox, parseFloat(mk.lat), parseFloat(mk.lng));
  return {
    name: mk.name || fallbackName,
    town: parseTown(mk.address),
    access: classify(mk.name, mk.courseType),
    lat: good ? mk.lat : '',
    lng: good ? mk.lng : '',
    address: parseStreet(mk.address),
  };
}

/**
 * Pull a course off its detail page. Prefer the embedded map marker (has name,
 * address, coordinates, and Course Type); fall back to the page title +
 * "Course Type:" line for stub pages that carry no marker.
 */
function parseDetail(html: string, fallbackName: string, trustRef = false): Parsed | null {
  // A bad slug 302-redirects to the directory index, whose first map marker is
  // some featured course. Trusting it would silently bind THIS course's slot to
  // an unrelated record (and never flag a failure). Require a marker whose name
  // matches the course we asked for; otherwise treat the page as a miss so the
  // caller falls through to the next slug variant and, failing all, to failures.
  const want = key(fallbackName);
  for (const mk of markers(html)) {
    // trustRef: the ref came from the state's own city index, so the page IS
    // this course — we only learn its name here and have nothing to match on.
    // The in-state address check still guards against a wrong page.
    if (!trustRef && key(mk.name) !== want) continue;
    if (!addressInState(mk.address)) continue; // another state's course on a colliding slug
    return fromMarker(mk, fallbackName);
  }
  // Stub page with no marker: "<title>Name - Golf in Town, MA</title>" (the CMS
  // emits both the abbreviation and the full state name). These are riskier — a
  // bad slug can resolve to another state's course whose page still names our
  // state — so where a town list exists, require a known town.
  const stateAlt = state.titleStateNames.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const title = html.match(new RegExp(`<title>(.+?)\\s*-\\s*Golf in\\s*(.+?),\\s*(?:${stateAlt})\\b`, 'i'));
  if (!title) return null;
  const name = unescapeSiteText(title[1]).trim();
  const town = unescapeSiteText(title[2]).replace(/\s+/g, ' ').trim();
  if (key(name) !== want) return null; // wrong course served for this slug
  if (knownTowns.size && !knownTowns.has(town.toLowerCase())) return null;
  const ct = html.match(/Course Type:\s*([^<]+)</i);
  return {
    name,
    town,
    access: classify(name, ct ? unescapeSiteText(ct[1]).trim() : 'Public'),
    lat: '',
    lng: '',
    address: '',
  };
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        const idx = i++;
        await fn(items[idx]);
      }
    })
  );
}

async function main() {
  console.log(`Fetching ${state.sourceLabel} directory index (${state.code})…`);
  // Eight states have no site of their own and live on golftrips.com, which
  // serves neither the CourseName dropdown nor a map page. There, walk the
  // CourseCity dropdown and POST each city to results.cfm to collect refs.
  const names: string[] = [];
  const cityRefs = new Set<string>();
  if (state.cityIndexUrl) {
    const idx = await fetchText(state.cityIndexUrl);
    const citySel = idx.match(/<select name="CourseCity">[\s\S]*?<\/select>/);
    if (!citySel) throw new Error('CourseCity dropdown not found — site layout changed');
    const cities = [...citySel[0].matchAll(/<option value="([^"]+)">/g)].map((m) => unescapeSiteText(m[1]));
    console.log(`  ${cities.length} cities in ${state.code} city index`);
    // The nav links every state's landing page, and those hrefs sit in the same
    // /golfcourses/ namespace as courses — skip them.
    const stateSlugs = new Set(
      Object.values(STATES).map((s) => s.titleStateNames[0].toLowerCase().replace(/\s+/g, ''))
    );
    await pool(cities, 4, async (city) => {
      try {
        const body = await postForm(`${state.directoryUrl}results.cfm`, { CourseCity: city });
        for (const m of body.matchAll(/href="[^"]*?\/golfcourses\/([a-z0-9-]{5,})"/g)) {
          if (!stateSlugs.has(m[1].replace(/-/g, ''))) cityRefs.add(m[1]);
        }
      } catch {
        // a city that errors just contributes nothing
      }
    });
    console.log(`  ${cityRefs.size} course refs from city search`);
  } else {
    const index = await fetchText(state.directoryUrl);
    const sel = index.match(/<select name="CourseName"[\s\S]*?<\/select>/);
    if (!sel) throw new Error('CourseName dropdown not found — site layout changed');
    names.push(
      ...[...sel[0].matchAll(/<option[^>]*value="([^"]*)"[^>]*>/g)]
        .map((m) => unescapeSiteText(m[1]).trim())
        .filter(Boolean)
    );
    console.log(`  ${names.length} course names in directory`);
  }

  // The state map page names every course's canonical detail-page ref. Slug
  // guessing alone silently loses any course whose slug is owned by another
  // state in the network's shared namespace (NH's Wentworth, Countryside,
  // Claremont, Concord, Maplewood and Ridgewood all are) — those refs are
  // numeric ids no variant could guess. The markers also carry usable row data,
  // used as a last resort when the detail page itself can't be parsed.
  const mapRef = new Map<string, string>();
  const mapRow = new Map<string, Marker>();
  if (state.mapUrl) {
    try {
      for (const mk of markers(await fetchText(state.mapUrl))) {
        if (!addressInState(mk.address)) continue;
        const k = key(mk.name);
        const ref = (mk.ref.split('/').filter(Boolean).pop() ?? '').trim();
        if (ref) mapRef.set(k, ref);
        mapRow.set(k, mk);
      }
      console.log(`  ${mapRow.size} courses on the state map page`);
    } catch (e) {
      console.warn(`  map page unavailable (${(e as Error).message}) — falling back to slug guessing only`);
    }
  }

  // Union both name sources: the dropdown occasionally omits a course the map
  // carries, and vice versa. City-index states have refs but no names yet — the
  // name comes off the detail page.
  const candidates: { name: string; ref?: string }[] = names.map((name) => ({ name }));
  const seenNames = new Set(names.map(key));
  for (const [k, mk] of mapRow) if (!seenNames.has(k)) candidates.push({ name: mk.name });
  for (const ref of cityRefs) candidates.push({ name: ref.replace(/-/g, ' '), ref });

  const rows = new Map<string, Row>();
  let ok = 0;
  let fromMap = 0;
  let offState = 0;
  const failed: string[] = [];

  await pool(candidates, 8, async ({ name, ref: known }) => {
    const refs = known
      ? [known]
      : [...new Set([mapRef.get(key(name)), ...slugVariants(name)].filter(Boolean) as string[])];
    for (const ref of refs) {
      try {
        const parsed = parseDetail(await fetchText(state.directoryUrl + ref), name, Boolean(known));
        if (parsed) {
          rows.set(key(parsed.name), { ...parsed, source: state.sourceLabel });
          ok++;
          return;
        }
      } catch {
        // try next ref
      }
    }
    // Detail page unreachable or unparseable: the map marker carries the same
    // fields, so keep the course rather than losing it to the failures file.
    const mk = mapRow.get(key(name));
    if (mk) {
      rows.set(key(mk.name), { ...fromMarker(mk, name), source: `${state.sourceLabel}-map` });
      fromMap++;
      return;
    }
    // City-index refs come from an unscoped national search — results.cfm
    // matches the city name in every state, so most of what it returns is some
    // other state's course and parseDetail rightly rejects it. That is expected
    // noise, not a missing course, so it must not land in the failures file the
    // audit asks a human to triage.
    if (known) {
      offState++;
      return;
    }
    failed.push(name);
  });
  console.log(
    `  parsed ${ok} detail pages, ${fromMap} from map markers, ${failed.length} failed` +
      (offState ? `, ${offState} city-search refs from other states` : '')
  );

  // Union: any name we already ship (the state's legacy TSV or the built DB)
  // that the directory missed — added so the roster can never be a subset of
  // the catalog.
  const privateSet = loadPrivateSet();
  let unioned = 0;
  for (const { name, town, address } of localNames()) {
    const k = key(name);
    if (rows.has(k)) continue;
    rows.set(k, {
      name,
      town,
      access: privateSet.has(name.toLowerCase().trim()) ? 'private' : 'public',
      lat: '',
      lng: '',
      address: address ?? '',
      source: 'local',
    });
    unioned++;
  }
  console.log(`  unioned ${unioned} local-only names not in the directory`);

  // Dropdown names that never resolved to a detail page AND weren't recovered by
  // the local union are genuinely lost — the directory advertises them but we
  // captured no roster row. Persist them to a CHECKED-IN file the coverage audit
  // reconciles, so a scrape miss can't silently shrink the roster (this is how
  // "Four Oaks Country Club" vanished: its slug is four-oaks-cc, which no variant
  // guessed, and the failed name was only logged, never tracked).
  const lost = failed.filter((n) => !rows.has(key(n))).sort((a, b) => a.localeCompare(b));
  const failPath = path.join(seedDir, state.failuresFile);
  fs.writeFileSync(failPath, 'name\n' + lost.join('\n') + (lost.length ? '\n' : ''));
  console.log(`  ${lost.length} dropdown name(s) lost (no detail page) → ${path.relative(process.cwd(), failPath)}`);

  const sorted = [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
  const header = 'name\ttown\taccess\tlat\tlng\taddress\tsource';
  const body = sorted
    .map((r) => [r.name, r.town, r.access, r.lat, r.lng, r.address, r.source].join('\t'))
    .join('\n');
  fs.writeFileSync(outPath, header + '\n' + body + '\n');

  const byAccess = sorted.reduce<Record<string, number>>((acc, r) => {
    acc[r.access] = (acc[r.access] ?? 0) + 1;
    return acc;
  }, {});
  console.log(
    `Wrote ${sorted.length} courses → ${path.relative(process.cwd(), outPath)}\n  ` +
      Object.entries(byAccess)
        .map(([a, n]) => `${a}: ${n}`)
        .join('  ')
  );
  if (failed.length) console.log(`  detail-page failures: ${failed.slice(0, 20).join(', ')}`);
}

function loadPrivateSet(): Set<string> {
  return new Set(loadExclusions(seedDir).privateClubs.map((n) => n.toLowerCase().trim()));
}

function localNames(): { name: string; town: string; address?: string }[] {
  const out: { name: string; town: string; address?: string }[] = [];
  if (state.localTsv) {
    const tsv = path.join(seedDir, state.localTsv);
    if (fs.existsSync(tsv)) {
      for (const line of fs.readFileSync(tsv, 'utf8').split('\n')) {
        const [name, town] = line.split('\t');
        if (name && town) out.push({ name: name.trim(), town: town.trim() });
      }
    }
  }
  const db = path.join(process.cwd(), 'data', 'courses.db');
  if (fs.existsSync(db)) {
    const conn = new Database(db, { readonly: true });
    try {
      // This state only: since the catalog expanded past MA, an unscoped SELECT
      // unions every state's courses into the roster, ballooning it to a
      // national list and breaking the coverage audit.
      for (const r of conn
        .prepare('SELECT name, town, address FROM courses WHERE state = ?')
        .all(state.code) as {
        name: string;
        town: string;
        address: string | null;
      }[]) {
        out.push({ name: r.name, town: r.town, address: r.address ?? '' });
      }
    } finally {
      conn.close();
    }
  }
  return out;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
