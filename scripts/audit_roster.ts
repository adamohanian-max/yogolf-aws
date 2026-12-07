/**
 * Sanity-check a generated roster TSV before onboarding the state.
 *
 *   npx tsx scripts/audit_roster.ts CA
 *   npx tsx scripts/audit_roster.ts            # every roster on disk
 *
 * build_authoritative.ts already rejects the two failure modes that silently
 * corrupt a roster — a slug that resolves to another state's course, and garbage
 * coordinates — but "rejected" means the row is dropped or blanked, and at fifty
 * states nobody is going to eyeball 16,000 rows to notice. This turns the
 * remaining smells into a report:
 *
 *   - coordinates outside the state's box (should be impossible; means the bbox
 *     in states.ts is wrong, or a bad row slipped through)
 *   - rows with no coordinates at all (they need a town centroid or a zip to
 *     become a fallback, and will be skipped with a warning if they have neither)
 *   - duplicate name keys (two rows that will collapse into one course)
 *   - untriaged scrape failures still sitting in roster_failures_<st>.tsv
 *
 * Exits non-zero only on out-of-box coordinates: everything else is a judgement
 * call for a human, and this is a pre-flight check, not the coverage gate.
 */
import fs from 'fs';
import path from 'path';
import { getState, inBBox, nameKey, STATES, loadExclusions } from './states';

const seedDir = path.join(process.cwd(), 'data', 'seed');

interface Row {
  name: string;
  town: string;
  access: string;
  lat: string;
  lng: string;
  address: string;
  source: string;
}

function readRoster(file: string): Row[] {
  return fs
    .readFileSync(path.join(seedDir, file), 'utf8')
    .split('\n')
    .slice(1)
    .filter(Boolean)
    .map((l) => {
      const [name, town, access, lat, lng, address, source] = l.split('\t');
      return { name, town, access, lat, lng, address: address ?? '', source: source ?? '' };
    });
}

let failed = false;

function auditState(code: string): void {
  const state = getState(code);
  const rosterPath = path.join(seedDir, state.rosterFile);
  if (!fs.existsSync(rosterPath)) return;

  const rows = readRoster(state.rosterFile);
  const required = rows.filter((r) => state.required.has(r.access as never));

  const outOfBox = rows.filter((r) => r.lat && !inBBox(state.bbox, parseFloat(r.lat), parseFloat(r.lng)));
  const noGeo = required.filter((r) => !r.lat || !r.lng);

  const seen = new Map<string, string>();
  const dupes: string[] = [];
  for (const r of rows) {
    const k = nameKey(r.name);
    const prev = seen.get(k);
    if (prev) dupes.push(`${prev} ≈ ${r.name}`);
    else seen.set(k, r.name);
  }

  const failPath = path.join(seedDir, state.failuresFile);
  const excused = new Set<string>();
  const ex = loadExclusions(seedDir);
  for (const n of ex.privateClubs) excused.add(nameKey(n));
  for (const key of ['closed', 'knownGap'] as const)
    for (const e of ex[key]) excused.add(nameKey(typeof e === 'string' ? e : e.name));
  const untriaged = fs.existsSync(failPath)
    ? [...new Set(fs.readFileSync(failPath, 'utf8').split('\n').slice(1).map((l) => l.trim()).filter(Boolean))].filter(
        (n) => !excused.has(nameKey(n)) && !seen.has(nameKey(n))
      )
    : [];

  const byAccess = rows.reduce<Record<string, number>>((a, r) => ((a[r.access] = (a[r.access] ?? 0) + 1), a), {});
  console.log(
    `${code}: ${rows.length} rows, ${required.length} required — ` +
      Object.entries(byAccess)
        .sort()
        .map(([k, v]) => `${k} ${v}`)
        .join(', ')
  );
  if (outOfBox.length) {
    failed = true;
    console.error(`  ✗ ${outOfBox.length} row(s) outside the ${code} coordinate box:`);
    for (const r of outOfBox.slice(0, 10)) console.error(`      ${r.name} (${r.town}) ${r.lat},${r.lng}`);
  }
  if (noGeo.length) console.warn(`  ⚠ ${noGeo.length} required row(s) with no coordinates: ${noGeo.slice(0, 5).map((r) => r.name).join(', ')}`);
  if (dupes.length) console.warn(`  ⚠ ${dupes.length} duplicate name key(s): ${dupes.slice(0, 5).join(', ')}`);
  if (untriaged.length) console.warn(`  ⚠ ${untriaged.length} untriaged scrape failure(s): ${untriaged.slice(0, 5).join(', ')}`);
}

const codes = process.argv.slice(2).length
  ? process.argv.slice(2).map((c) => c.toUpperCase())
  : Object.keys(STATES).filter((c) => fs.existsSync(path.join(seedDir, STATES[c].rosterFile)));

for (const c of codes) auditState(c);
if (failed) process.exit(1);
