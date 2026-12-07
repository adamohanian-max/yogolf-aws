/**
 * Coverage gate: reconcile the built catalog against the authoritative rosters.
 *
 *   npx tsx scripts/audit_coverage.ts [STATE...]     # default: MA NH
 *
 * Every course in a state's required access set (see scripts/states.ts —
 * public / semi-private / municipal, plus resort where the state's resorts sell
 * public tee times) listed in data/seed/authoritative_<st>.tsv must be either
 * present in data/courses.db OR listed in a data/seed/_exclude_*.json with a
 * reason (privateClubs / closed / knownGap). Any roster course that is neither
 * covered nor excused → this script prints it and exits 1, failing the build.
 * This is the mechanism that keeps "no course is ever missing" true: the catalog
 * cannot regress without the gate turning red.
 *
 * A reverse check (non-fatal) reports catalog courses absent from the roster —
 * usually a stale entry or a name/town the roster spells differently.
 */
import fs from 'fs';
import path from 'path';
import { allCourses } from '../lib/db';
import type { Course } from '../lib/types';
import { sameCourse } from '../lib/dedupe';
import { getState, loadExclusions, ONBOARDED, type StateConfig } from './states';

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/\b(golf|club|course|country|the|at|links|cc|gc|municipal|of)\b/g, '')
    .replace(/[^a-z0-9]+/g, '')
    .trim();
}

const seedDir = path.join(process.cwd(), 'data', 'seed');
const codes = (process.argv.slice(2).length ? process.argv.slice(2) : ONBOARDED).map((c) =>
  c.toUpperCase()
);

interface RosterRow {
  name: string;
  town: string;
  access: string;
  lat: number;
  lng: number;
  address: string;
}

// Reasoned exemptions, merged across every _exclude_*.json (the MA file is
// global by design — see its own _comment — and per-state files add that
// state's members-only clubs and closed/knownGap reasons).
const exempt = loadExclusions(seedDir);
const excused = new Map<string, string>();
for (const n of exempt.privateClubs) excused.set(slug(n), 'private (members-only)');
for (const key of ['closed', 'knownGap'] as const) {
  for (const e of exempt[key]) {
    const name = typeof e === 'string' ? e : e.name;
    const reason = typeof e === 'string' ? key : e.reason ?? key;
    excused.set(slug(name), `${key}: ${reason}`);
  }
}
// Anything seed.ts drops as junk (indoor complexes, test accounts, etc.) is by
// definition not a course we ship — excuse it here so the audit stays consistent
// with the seeder rather than flagging what the seeder deliberately drops.
const junkRe = exempt.junkPatterns.map((p) => new RegExp(p, 'i'));

// Built catalog. Name matching is scoped per state: the catalog is national and
// course names repeat across state lines, so a global "covered" set reports a
// missing course as covered by an unrelated same-named course elsewhere (NH's
// Amherst Country Club vs MA's Amherst Golf Club, and three more like it).
const catalog = allCourses();
const coveredByState = new Map<string, Set<string>>();
const catalogByTown = new Map<string, Course[]>();
for (const c of catalog) {
  let set = coveredByState.get(c.state);
  if (!set) coveredByState.set(c.state, (set = new Set()));
  set.add(slug(c.name));
  // Grouped by state+town for the same-course fallback match (a roster course
  // the seeder merged into a differently-named live record still counts covered).
  const t = `${c.state}|${(c.town ?? '').toLowerCase().trim()}`;
  (catalogByTown.get(t) ?? catalogByTown.set(t, []).get(t)!).push(c);
}
function coveredByDuplicate(code: string, row: RosterRow): boolean {
  const peers = catalogByTown.get(`${code}|${row.town.toLowerCase().trim()}`) ?? [];
  return peers.some((c) => sameCourse(row, c));
}

let failed = false;

function auditState(state: StateConfig): void {
  const rosterPath = path.join(seedDir, state.rosterFile);
  if (!fs.existsSync(rosterPath)) {
    console.warn(`\n${state.code}: no ${state.rosterFile} — nothing to reconcile (run build_authoritative.ts ${state.code}).`);
    return;
  }
  const roster: RosterRow[] = fs
    .readFileSync(rosterPath, 'utf8')
    .split('\n')
    .slice(1)
    .filter(Boolean)
    .map((l) => {
      const [name, town, access, lat, lng, address] = l.split('\t');
      return { name, town, access, lat: parseFloat(lat), lng: parseFloat(lng), address: address ?? '' };
    });

  const covered = coveredByState.get(state.code) ?? new Set<string>();
  const missing: RosterRow[] = [];
  let excusedCount = 0;
  for (const row of roster) {
    if (!state.required.has(row.access as never)) continue;
    const s = slug(row.name);
    if (covered.has(s) || coveredByDuplicate(state.code, row)) continue;
    if (excused.has(s) || junkRe.some((re) => re.test(row.name))) {
      excusedCount++;
      continue;
    }
    missing.push(row);
  }

  // Roster scrape failures: dropdown names build_authoritative couldn't resolve
  // to a detail page (checked-in roster_failures*.tsv). They carry no row — no
  // town, crucially no access type — so we can't know if a failure is a public
  // course we must ship (like Four Oaks was) or just a members-only club with a
  // stub page (most of them are). We can't hard-fail without knowing access, so
  // surface every untriaged failure as a loud WARNING each run: it can never
  // vanish silently, and a human resolves it by either shipping the course or
  // excusing it in an _exclude_*.json (which then drops it from this list).
  const failPath = path.join(seedDir, state.failuresFile);
  const failedNames = fs.existsSync(failPath)
    ? fs.readFileSync(failPath, 'utf8').split('\n').slice(1).map((l) => l.trim()).filter(Boolean)
    : [];
  const untriagedFailures = [...new Set(failedNames)].filter((n) => {
    const s = slug(n);
    return !covered.has(s) && !excused.has(s) && !junkRe.some((re) => re.test(n));
  });

  // Reverse: catalog courses in this state not in its roster (informational).
  const rosterSlugs = new Set(roster.map((r) => slug(r.name)));
  const orphan = catalog.filter(
    (c) => c.state === state.code && c.is_public && !rosterSlugs.has(slug(c.name))
  );

  const inState = catalog.filter((c) => c.state === state.code).length;
  const required = roster.filter((r) => state.required.has(r.access as never)).length;
  console.log(
    `\n${state.code} coverage: ${required} roster courses required, ${inState} in catalog, ` +
      `${excusedCount} excused, ${missing.length} MISSING, ${orphan.length} catalog orphans.`
  );

  if (orphan.length) {
    console.log(`\n${orphan.length} ${state.code} catalog course(s) not in roster (check spelling/classification):`);
    for (const c of orphan.slice(0, 40)) console.log(`  - ${c.name} (${c.town})`);
  }

  if (untriagedFailures.length) {
    console.warn(
      `\n⚠ ${untriagedFailures.length} directory name(s) in ${state.failuresFile} untriaged ` +
        '(scraped no detail page, neither shipped nor excused):'
    );
    for (const n of untriagedFailures) console.warn(`  - ${n}`);
    console.warn(
      `\nThe ${state.sourceLabel} directory lists these but build_authoritative could not fetch a ` +
        'detail page (usually an unguessed URL slug). Triage each: if public, add it to a provider ' +
        'seed; if members-only/closed, add it to an _exclude_*.json (privateClubs/closed/knownGap). ' +
        'Non-fatal — access is unknown for an unscraped course — but it will nag until resolved.'
    );
  }

  if (missing.length) {
    failed = true;
    console.error(`\n✗ ${missing.length} ${state.code} roster course(s) neither covered nor excused:`);
    for (const m of missing) console.error(`  - ${m.name} (${m.town}) [${m.access}]`);
    console.error(
      '\nFix by rebuilding data (npm run build:data adds fallbacks automatically) or, if a ' +
        `course is genuinely uncoverable/closed, add it to an _exclude_*.json closed/knownGap with a reason.`
    );
  }
}

for (const code of codes) auditState(getState(code));

if (failed) process.exit(1);
console.log(`\n✓ Every required course is covered or excused (${codes.join(', ')}).`);
