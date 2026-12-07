/**
 * The state table, shared by the roster pipeline and the runtime geocoder.
 *
 * This used to live entirely in scripts/states.ts, which imports `fs`/`path`
 * and is scraping-pipeline config. Once the location box started accepting
 * place names, `lib/` and `app/` needed the same state names and coordinate
 * boxes to parse a "City, ST" tail and sanity-check a gazetteer row — so the
 * pure data and the pure functions moved here. scripts/states.ts re-exports
 * them, and everything it kept (STATES, getState, buildState, the exclusions
 * loader) is still scraper-only.
 */

export interface BBox {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

export interface StateSpec {
  name: string;
  /** Own directory domain, or null when hosted on golftrips.com. */
  domain: string | null;
  bbox: BBox;
}

/**
 * The directory CMS is a national network. 42 states get their own domain
 * (verified by probing every state: each serves the same CourseName dropdown
 * and the same /maps/golfmap.cfm marker page). The other eight have no site of
 * their own and live on golftrips.com, which has neither — `domain: null` marks
 * those, and they enumerate via the city index instead.
 *
 * `bbox` is a coordinate sanity guard, not a precise border: the source
 * occasionally emits garbage lat/lng (NH's Lochmere came back in the Pacific),
 * and a slug collision can hand back another state's course entirely. Generous
 * is fine; the point is to catch the wildly wrong.
 *
 * Exactly the 50 states. Do NOT add DC or PR here — this drives the roster
 * pipeline, and audit_coverage/ONBOARDED would then try to onboard them.
 * They live in NON_STATE_BBOX instead.
 */
export const SPECS: Record<string, StateSpec> = {
  AL: { name: 'Alabama', domain: 'golfalabama.com', bbox: { minLat: 30.1, maxLat: 35.1, minLng: -88.6, maxLng: -84.8 } },
  AK: { name: 'Alaska', domain: 'golfalaska.com', bbox: { minLat: 54.4, maxLat: 71.6, minLng: -170.0, maxLng: -129.0 } },
  AZ: { name: 'Arizona', domain: null, bbox: { minLat: 31.2, maxLat: 37.1, minLng: -115.0, maxLng: -108.9 } },
  AR: { name: 'Arkansas', domain: 'arkansasgolf.com', bbox: { minLat: 32.9, maxLat: 36.6, minLng: -94.7, maxLng: -89.5 } },
  CA: { name: 'California', domain: 'cagolf.com', bbox: { minLat: 32.4, maxLat: 42.1, minLng: -124.6, maxLng: -114.0 } },
  CO: { name: 'Colorado', domain: null, bbox: { minLat: 36.9, maxLat: 41.1, minLng: -109.2, maxLng: -101.9 } },
  CT: { name: 'Connecticut', domain: 'connecticutgolf.com', bbox: { minLat: 40.9, maxLat: 42.2, minLng: -73.8, maxLng: -71.7 } },
  DE: { name: 'Delaware', domain: 'golfdelaware.com', bbox: { minLat: 38.4, maxLat: 39.9, minLng: -75.9, maxLng: -74.9 } },
  FL: { name: 'Florida', domain: null, bbox: { minLat: 24.4, maxLat: 31.1, minLng: -87.8, maxLng: -79.9 } },
  GA: { name: 'Georgia', domain: null, bbox: { minLat: 30.3, maxLat: 35.1, minLng: -85.7, maxLng: -80.7 } },
  HI: { name: 'Hawaii', domain: null, bbox: { minLat: 18.8, maxLat: 22.3, minLng: -160.4, maxLng: -154.7 } },
  ID: { name: 'Idaho', domain: 'idahogolf.com', bbox: { minLat: 41.9, maxLat: 49.1, minLng: -117.35, maxLng: -110.9 } },
  IL: { name: 'Illinois', domain: 'illinoisgolf.com', bbox: { minLat: 36.9, maxLat: 42.6, minLng: -91.6, maxLng: -86.9 } },
  IN: { name: 'Indiana', domain: 'indianagolf.com', bbox: { minLat: 37.7, maxLat: 41.85, minLng: -88.2, maxLng: -84.7 } },
  IA: { name: 'Iowa', domain: 'iowagolf.com', bbox: { minLat: 40.3, maxLat: 43.6, minLng: -96.75, maxLng: -90.0 } },
  KS: { name: 'Kansas', domain: 'kansasgolf.com', bbox: { minLat: 36.9, maxLat: 40.1, minLng: -102.2, maxLng: -94.5 } },
  KY: { name: 'Kentucky', domain: 'kentuckygolf.com', bbox: { minLat: 36.4, maxLat: 39.25, minLng: -89.7, maxLng: -81.9 } },
  LA: { name: 'Louisiana', domain: 'louisianagolf.com', bbox: { minLat: 28.8, maxLat: 33.1, minLng: -94.15, maxLng: -88.7 } },
  ME: { name: 'Maine', domain: 'mainegolf.com', bbox: { minLat: 42.9, maxLat: 47.6, minLng: -71.2, maxLng: -66.8 } },
  MD: { name: 'Maryland', domain: 'marylandgolf.com', bbox: { minLat: 37.8, maxLat: 39.8, minLng: -79.6, maxLng: -74.9 } },
  MA: { name: 'Massachusetts', domain: 'golfmassachusetts.com', bbox: { minLat: 41.1, maxLat: 43.0, minLng: -73.6, maxLng: -69.85 } },
  MI: { name: 'Michigan', domain: 'golfmichigan.com', bbox: { minLat: 41.6, maxLat: 48.4, minLng: -90.6, maxLng: -82.0 } },
  MN: { name: 'Minnesota', domain: 'minnesotagolf.com', bbox: { minLat: 43.4, maxLat: 49.5, minLng: -97.4, maxLng: -89.4 } },
  MS: { name: 'Mississippi', domain: 'golfmississippi.com', bbox: { minLat: 30.1, maxLat: 35.1, minLng: -91.8, maxLng: -88.0 } },
  MO: { name: 'Missouri', domain: 'golfmissouri.com', bbox: { minLat: 35.9, maxLat: 40.7, minLng: -95.9, maxLng: -89.0 } },
  MT: { name: 'Montana', domain: null, bbox: { minLat: 44.3, maxLat: 49.1, minLng: -116.2, maxLng: -103.9 } },
  NE: { name: 'Nebraska', domain: 'golfnebraska.com', bbox: { minLat: 39.9, maxLat: 43.1, minLng: -104.2, maxLng: -95.2 } },
  NV: { name: 'Nevada', domain: 'golfnevada.com', bbox: { minLat: 34.9, maxLat: 42.1, minLng: -120.1, maxLng: -113.9 } },
  NH: { name: 'New Hampshire', domain: 'newhampshiregolf.com', bbox: { minLat: 42.6, maxLat: 45.4, minLng: -72.65, maxLng: -70.6 } },
  NJ: { name: 'New Jersey', domain: 'njgolf.com', bbox: { minLat: 38.8, maxLat: 41.4, minLng: -75.7, maxLng: -73.8 } },
  NM: { name: 'New Mexico', domain: null, bbox: { minLat: 31.2, maxLat: 37.1, minLng: -109.2, maxLng: -102.9 } },
  NY: { name: 'New York', domain: 'nygolf.com', bbox: { minLat: 40.4, maxLat: 45.1, minLng: -79.9, maxLng: -71.8 } },
  NC: { name: 'North Carolina', domain: 'ncgolf.com', bbox: { minLat: 33.7, maxLat: 36.7, minLng: -84.4, maxLng: -75.3 } },
  ND: { name: 'North Dakota', domain: 'northdakotagolf.com', bbox: { minLat: 45.8, maxLat: 49.1, minLng: -104.2, maxLng: -96.4 } },
  OH: { name: 'Ohio', domain: 'ohiogolf.com', bbox: { minLat: 38.3, maxLat: 42.4, minLng: -85.0, maxLng: -80.4 } },
  OK: { name: 'Oklahoma', domain: 'golfoklahoma.com', bbox: { minLat: 33.5, maxLat: 37.1, minLng: -103.1, maxLng: -94.3 } },
  OR: { name: 'Oregon', domain: 'golforegon.com', bbox: { minLat: 41.9, maxLat: 46.4, minLng: -124.7, maxLng: -116.4 } },
  PA: { name: 'Pennsylvania', domain: null, bbox: { minLat: 39.6, maxLat: 42.4, minLng: -80.6, maxLng: -74.6 } },
  RI: { name: 'Rhode Island', domain: 'rhodeislandgolf.com', bbox: { minLat: 41.1, maxLat: 42.1, minLng: -71.95, maxLng: -71.0 } },
  SC: { name: 'South Carolina', domain: 'scgolf.com', bbox: { minLat: 31.9, maxLat: 35.3, minLng: -83.45, maxLng: -78.4 } },
  SD: { name: 'South Dakota', domain: 'southdakotagolf.com', bbox: { minLat: 42.4, maxLat: 46.0, minLng: -104.2, maxLng: -96.3 } },
  TN: { name: 'Tennessee', domain: 'golftennessee.com', bbox: { minLat: 34.9, maxLat: 36.8, minLng: -90.4, maxLng: -81.5 } },
  TX: { name: 'Texas', domain: 'texasgolf.com', bbox: { minLat: 25.7, maxLat: 36.6, minLng: -106.8, maxLng: -93.4 } },
  UT: { name: 'Utah', domain: 'utahgolf.com', bbox: { minLat: 36.9, maxLat: 42.1, minLng: -114.2, maxLng: -108.9 } },
  VT: { name: 'Vermont', domain: 'golfvermont.com', bbox: { minLat: 42.6, maxLat: 45.1, minLng: -73.5, maxLng: -71.4 } },
  VA: { name: 'Virginia', domain: 'golfvirginia.com', bbox: { minLat: 36.4, maxLat: 39.6, minLng: -83.8, maxLng: -75.1 } },
  WA: { name: 'Washington', domain: 'washingtongolf.com', bbox: { minLat: 45.4, maxLat: 49.1, minLng: -125.0, maxLng: -116.8 } },
  WV: { name: 'West Virginia', domain: 'golfwestvirginia.com', bbox: { minLat: 37.1, maxLat: 40.7, minLng: -82.7, maxLng: -77.6 } },
  WI: { name: 'Wisconsin', domain: 'golfwisconsin.com', bbox: { minLat: 42.4, maxLat: 47.4, minLng: -93.0, maxLng: -86.7 } },
  WY: { name: 'Wyoming', domain: 'golfwyoming.com', bbox: { minLat: 40.9, maxLat: 45.1, minLng: -111.2, maxLng: -103.9 } },
};

/**
 * DC and Puerto Rico. The Census gazetteer carries both (52 USPS codes in all),
 * and a golfer can reasonably type "Washington, DC" — but neither is a state
 * the roster pipeline onboards, so they are kept out of SPECS on purpose.
 */
export const NON_STATE_BBOX: Record<string, StateSpec> = {
  DC: { name: 'District of Columbia', domain: null, bbox: { minLat: 38.7, maxLat: 39.1, minLng: -77.2, maxLng: -76.9 } },
  PR: { name: 'Puerto Rico', domain: null, bbox: { minLat: 17.8, maxLat: 18.6, minLng: -67.3, maxLng: -65.2 } },
};

/** States whose roster has been generated and reviewed — what the build gates on. */
export const ONBOARDED: string[] = ['MA', 'NH', 'RI', 'IL', 'MT'];

/** True when (lat,lng) is inside the state's sanity box. */
export function inBBox(b: BBox, lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= b.minLat &&
    lat <= b.maxLat &&
    lng >= b.minLng &&
    lng <= b.maxLng
  );
}

/** Full state name → USPS code, built once from SPECS + NON_STATE_BBOX. */
const BY_NAME: Map<string, string> = new Map(
  [...Object.entries(SPECS), ...Object.entries(NON_STATE_BBOX)].flatMap(([code, spec]) => [
    [spec.name.toLowerCase(), code] as [string, string],
    [code.toLowerCase(), code] as [string, string],
  ])
);

/**
 * Resolve a state token from a typed location: 'MA', 'ma', 'Massachusetts'.
 * Returns null for anything else, which is how the caller tells a state tail
 * ("Concord, NH") from a second place name ("Kansas City, Kansas" is a state;
 * "Newton, Fairfield" is not).
 */
export function stateCode(token: string): string | null {
  const t = token.trim().toLowerCase().replace(/\.$/, '');
  if (!t) return null;
  return BY_NAME.get(t) ?? null;
}

/** Sanity box for any USPS code we geocode — the 50 states plus DC and PR. */
export function bboxFor(code: string): BBox | null {
  const c = code.toUpperCase();
  return SPECS[c]?.bbox ?? NON_STATE_BBOX[c]?.bbox ?? null;
}

/**
 * State codes whose code or name starts with `token` — for a location box the
 * user is still typing. "n" is eight states, "new h" is one; the caller uses
 * the whole set to narrow a place search rather than guessing.
 */
export function statePrefixes(token: string): string[] {
  const t = token.trim().toLowerCase().replace(/\.$/, '');
  if (!t) return [];
  const hit = new Set<string>();
  for (const [code, spec] of [...Object.entries(SPECS), ...Object.entries(NON_STATE_BBOX)]) {
    if (code.toLowerCase().startsWith(t) || spec.name.toLowerCase().startsWith(t)) hit.add(code);
  }
  return [...hit];
}
