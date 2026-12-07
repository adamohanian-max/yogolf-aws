# YoGolf

Every tee time, one search. YoGolf aggregates **live** tee-time availability
from golf courses onto a single map-free search page — filter by location,
radius, date range, players, tee-off window, price, and 9/18 holes; sort by
nearest, price, or best course.

Coverage is being taken national, state by state. A state is **onboarded** when
it has a reviewed roster of every course in it, a generated booking-link record
for each one, and a CI gate that fails the build if any of them goes missing —
see `ONBOARDED` in `scripts/states.ts`. All 50 states are configured; the
roster source has been verified to exist for every one of them.

Courses in states not yet onboarded still appear, but only the ones earlier
provider sweeps happened to find, so those states are incomplete by definition.
Private / members-only clubs are deliberately excluded everywhere — every course
shown is open to the public.

![search results](docs/results.png)

## How it works

There is no national tee-time API. Courses sit on a handful of booking
platforms, several of which expose the same JSON their own booking widgets
call. YoGolf hits those directly through per-provider **adapters** and merges
the results. Courses on platforms we can't read live (or that gate their tee
sheet behind login) fall back to a "Check availability" booking deep-link, so
they still appear in search.

```
Browser ──► /api/search (NDJSON stream)
                │  radius filter (SQLite + haversine)
                │  fan-out to adapters, 9s timeout each, 2-min cache
                ▼
   TeeItUp · ForeUp · Chronogolf · CPS · TeeSnap · Club Caddie · fallback
```

### Providers

| Provider | Status | Notes |
|----------|--------|-------|
| **TeeItUp** | ✅ live | `kenna.io` `/v2/tee-times` (alias + facilityIds; UTC→local). 25 MA courses — the dominant MA public platform. |
| **ForeUp** | ✅ live | `foreupsoftware.com` booking API (`api_key=no_limits`). 44 MA courses. |
| **Chronogolf** | ✅ live | Lightspeed marketplace (`/marketplace/clubs/{id}/teetimes` + the club's affiliation id). 16 MA courses. |
| **CPS Golf** | ✅ live | `*.cps.golf` (token → options → txn → teetimes). 10 MA courses inc. Boston municipals. |
| **TeeSnap** | ✅ live | `{sub}.teesnap.net/customer-api/teetimes-day` JSON. 6 MA courses. |
| **Club Caddie** | ✅ live | `apimanager-cc{N}.clubcaddie.com/webapi/TeeTimes` (session + apikey; parse slot HTML). 5 MA courses. |
| **fallback** | ✅ | Booking deep-link for the rest. |

**106 of 147** MA courses resolve live tee times across six reverse-engineered
platforms; the remaining 41 are bookable links. Each provider has a
`*_harvest.ts` / `*_discover.ts` finder and a `build_*_seed.ts`;
`detect_provider.ts` + `find_sites_detect.ts` classify a course's system from
its website.

The 41 fallbacks expose **no public tee-time data through any channel** — this
is verified, not assumed. Their buckets:
- **Login-gated** — ForeUp tee sheets that answer `You are not logged in`,
  Chelsea Reservations and TeeQuest portals (ASP.NET login, "NonMember #").
  The operator requires a registered account to see availability.
- **No online booking** — small municipals that take tee times by phone only;
  there is no inventory to show.
- **Cloudflare-walled front-ends** — EZLinks/Pinehills and two `cps.golf` sites.

Cross-check via **GolfNow** (the master aggregator, whose summaries API *is*
reachable server-side, `/api/tee-times/tee-times/facility/{id}/summaries/...`):
every one of these courses returns `204` / `numberOfTeeTimesAvailable: 0`.
GolfNow only carries courses already on the TeeItUp network (same parent), so it
adds no course we don't already have live. In short, the courses without live
times have *chosen not to publish tee times publicly* — to appear live they'd
need to enable public online booking. All still show a real booking link.

## Run it

```bash
npm install
npx tsx scripts/seed.ts     # build data/courses.db from data/seed/*.json
npm run dev                 # http://localhost:3000
```

Tests (drives real searches through the UI with a live dev server):

```bash
npx playwright test
```

## Project layout

```
app/
  page.tsx              search UI (streaming results, client-side sort)
  api/search/route.ts   radius filter → adapter fan-out → NDJSON stream
  api/geocode/route.ts  zip / town / address → lat/lng (bundled datasets)
  api/places/route.ts   location typeahead
lib/
  adapters/             one file per booking platform + registry
  search.ts             fan-out, per-adapter timeout, cache, sort
  db.ts distance.ts score.ts cache.ts geo.ts places.ts states.ts
data/
  seed/*.json           course records (committed); ratings_*.json overrides
  zips.csv places.tsv   geocoding datasets (both national)
  ma_towns.tsv          MA town centroids — roster input, not used at runtime
scripts/
  seed.ts               (re)build courses.db
  probe.ts              probe one course or --all live; pass/fail table
  detect_provider.ts    classify a course's booking system from its website
  find_sites_detect.ts  guess a course's domain, then detect its provider
  foreup_harvest.ts     scan ForeUp ids → course metadata + schedule ids
  teeitup_harvest.ts / teeitup_discover.ts    kenna.io alias + facilityIds
  chronogolf_harvest.ts · cps_discover.ts · teesnap_discover.ts · clubcaddie_harvest.ts
  build_*_seed.ts       turn harvested config into <provider>_ma.json
  build_ma_seed.ts / build_directory_seed.ts  ForeUp scan + directory fallbacks
```

## "Best course" score

`lib/score.ts` shrinks a course's Google rating toward the statewide mean
(Bayesian prior, so a 5.0 with 12 reviews doesn't outrank a 4.6 with 2,000),
blends GolfPass's Golfers' Choice rating when present, and adds a bounded bonus
for editorial top-list appearances. Rankings currently seeded from GolfPass
Golfers' Choice 2026 (`data/seed/ratings_ma.json`).

## Adding courses (the coverage sweep)

The goal is that **every** public course a golfer would find on Google appears
in YoGolf. To extend coverage:

1. **Find candidates** — course directories + `web search "golf near {town}"`.
2. **Identify the booking provider** — open the course's "Book tee time" link.
   - ForeUp (`foreupsoftware.com/booking/{id}`) → `npx tsx scripts/foreup_harvest.ts {id}` for schedule ids, add a `foreup` record.
   - `*.cps.golf` → `npx tsx scripts/cps_probe_site.ts {host}` for course ids, add a `cps` record.
   - `chronogolf.com/club/{slug}` → `npx tsx scripts/chronogolf_harvest.ts {slug}` for club/course/affiliation ids, add a `chronogolf` record.
   - Otherwise → a `fallback` record (booking link).
3. **Public only** — `data/seed/_exclude_ma.json` drops members-only clubs and
   ForeUp test/demo accounts. Semi-private courses that sell public tee times
   are kept. Add newly found private clubs there.
4. **Verify** — `npx tsx scripts/probe.ts {course-id}` should return live slots
   (or `--all` for the whole DB). `npx tsx scripts/verify_search.ts` checks the
   filters against a running server.
5. `npx tsx scripts/seed.ts` and re-run.

ForeUp schedules are seasonal: a course marked fallback with SCHEDULES=false
can become bookable in-season — re-harvest periodically (scripts/foreup_harvest.ts).

### Onboarding a whole state

All 50 states are already configured in `scripts/states.ts`. Onboarding one is:

```bash
npx tsx scripts/build_authoritative.ts XX   # → data/seed/authoritative_xx.tsv
npx tsx scripts/audit_roster.ts XX          # pre-flight: bad coords, dupes, untriaged misses
#   review the TSV, then add "XX" to ONBOARDED in scripts/states.ts
npm run build:data                          # directory → seed → audit (exits 1 on a gap)
```

The roster source is a national directory network, in two shapes. 42 states have
their own domain (`cagolf.com`, `texasgolf.com`, `nygolf.com`, …) serving a
CourseName dropdown plus a `/maps/golfmap.cfm` page that returns every course in
one request, each with its canonical detail-page ref. The other eight — AZ, CO,
FL, GA, HI, MT, NM, PA — have no site of their own and live on golftrips.com,
which has neither; those enumerate by walking the city dropdown and POSTing each
city to `results.cfm`. `build_authoritative.ts` picks the path from the config.

Expect the source to be slow: illinoisgolf.com's map page measured 31.8s, and a
big state is 700+ detail pages. Budget tens of minutes per state and let it run.

Step 1 is deliberately not part of `npm run build` — scraping is flaky, so the
roster is a human-diffed artifact. Everything after it runs on every deploy.

Two traps the shared code already handles, both of which silently lose courses:

- **The directory network shares one slug namespace across states.** NH's
  `wentworth-golf-club` is Tarpon Springs FL; `countryside-golf-club` is
  Kaukauna WI. The state map page (`/maps/golfmap.cfm`) names each course's
  canonical detail-page ref — a numeric id when its slug is taken — and every
  parsed row must carry an in-state address.
- **Course names repeat across state lines.** "Already covered", "in catalog"
  and the seeder's duplicate-merge pass are all scoped per state; a global name
  match made NH's Amherst Country Club look covered by MA's Amherst Golf Club
  (and three more like it), and nationally every Springfield collides.
- **A shared street address is not one course.** Multi-course facilities list
  every course at the same address — Cog Hill No. 1–4, Whitefish Lake
  North/South — so address equality alone deletes real courses (No. 4 is
  Dubsdread). `lib/dedupe.ts` requires compatible names first.

Then run the provider sweep to upgrade fallbacks to live tee times:

```bash
npx tsx scripts/directory_sites.ts XX > data/seed/_sites_xx.ndjson   # real website + booking page per course
npx tsx scripts/booking_sniff.ts XX                                  # load each in a browser, watch the network
```

`directory_sites.ts` follows the two redirect links every detail page carries
(`link/{id}` → the course's own site, `teetimes/course/{id}` → its booking page),
which beats guessing domains from the course name. `booking_sniff.ts` then loads
those pages in headless chromium: most tee-sheet widgets are injected by JS or
iframed, so a static scrape reports UNKNOWN for courses that plainly book online
(Den Brae and Exeter CC both look like nothing in HTML and are TeeItUp). Feed the
hits to the per-provider harvesters, then `probe.ts` every new record.

Two rules that keep this honest:

- **Only adopt a provider config derived from the course's own site.** Alias and
  slug brute-forcing against a national provider finds same-named courses in
  other states, and those APIs expose no address to disambiguate — a NH sweep of
  TeeItUp aliases returned courses in AZ, MB, YT and IL.
- **A listing is not a booking.** Chronogolf carries ~46 NH clubs with
  `onlineBookingEnabled: false`; they resolve, harvest cleanly, and return zero
  tee times forever. ForeUp accounts can answer `You are not logged in`. Always
  `probe.ts` a new record and drop it if it comes back empty — a course showing
  as live with no tee times is worse than one showing a booking link.

Run the ForeUp id sweep too — it is the only discovery path that does not depend
on finding the course's website, and it reports each account's own state:

```bash
npx tsx scripts/foreup_harvest.ts --scan 17500 23600 --state XX
```

For NH it found five courses nothing else did, including two the directory
source does not list at all (Hidden Creek, Litchfield; Canterbury Woods,
Canterbury) and two filed under a new owner's name (The Ridge = Pheasant Ridge;
Birch Hill = Ridgewood). Match those back to the roster by address, not name,
and keep the roster's spelling so the coverage gate still matches.

Both geocoding datasets are already national — nothing per-state to do here.

### Location input

The Location box takes a town, a city, `Town, ST`, a street address, or a zip.
Everything resolves offline against two committed datasets, so there is no
geocoding API key, no rate limit, and no network hop on a search:

- `data/zips.csv` — zip → lat/lng, as before.
- `data/places.tsv` — ~41.8k US places, built by `npm run places` from the
  Census Gazetteer (public domain). It merges the *place* file with the
  *county subdivision* file, because most New England towns (Natick, Brookline)
  are subdivisions and appear in the place file only as `FUNCSTAT=F`
  "fictitious" rows. Like the roster, it is a reviewed artifact regenerated by
  hand — the Census publishes annually, and putting a census.gov fetch in
  `npm run build` would make every deploy depend on it.

`npm run seed` loads it into the `places` table and, in the same pass, adds any
course town the Census names as neither (Cotuit MA, Bretton Woods NH) — so every
town with a course is guaranteed searchable.

A street address resolves to its town: at a 5-100 mile radius the difference is
inside the noise floor, and a place's coordinate is a Census "internal point"
anyway (Boston's is ~3 mi from City Hall, dragged east by the harbour). A zip
anywhere in the query wins over a town centroid, being more precise.

Ambiguity is settled by golf, not population. Seeding precomputes each place's
courses within 25 miles, and a bare name auto-resolves only when the leader has
3x the runner-up: "Boston" is Boston MA (68 courses to Boston OH's 10), while
"Springfield" (MA 32, NH 14) and "Washington" (IL 20, MA 17) return a list and
let the golfer pick.

## Honest limitations

- Provider endpoints are unofficial and per-course config varies; the probe
  script + per-course `provider_config` absorb the differences.
- Some ForeUp courses hide green-fee rates until login → slots show "see price".
- The 41 fallback courses (login-gated portals, Cloudflare-walled
  GolfNow/EZLinks/CPS, or town-custom widgets) appear with a booking link.
- Google ratings are enriched for a subset; the "best course" score falls back
  to a statewide-mean prior for the rest.
