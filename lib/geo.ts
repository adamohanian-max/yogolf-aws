import fs from 'fs';
import path from 'path';
import { lookupPlaces, prefixPlaces } from './places';
import { makeGeo } from './geo-core';

// Resolver logic lives in ./geo-core so the AWS Lambda can reuse it with its
// own data; this module wires in the bundled zips.csv and the SQLite places table.
export type { Precision, ResolvedLocation, LocationResolution } from './geo-core';

let zipMap: Map<string, { lat: number; lng: number }> | null = null;

export function zipToLatLng(zip: string): { lat: number; lng: number } | null {
  if (!zipMap) {
    zipMap = new Map();
    const csv = fs.readFileSync(path.join(process.cwd(), 'data', 'zips.csv'), 'utf8');
    for (const line of csv.split('\n')) {
      const [z, lat, lng] = line.split(',');
      if (z && lat && lng) zipMap.set(z, { lat: parseFloat(lat), lng: parseFloat(lng) });
    }
  }
  return zipMap.get(zip.trim().slice(0, 5)) ?? null;
}

const geo = makeGeo({ zipToLatLng, lookupPlaces, prefixPlaces });

/**
 * Turn what someone typed into the Location box into a coordinate. See
 * lib/geo-core.ts for the rules.
 */
export const resolveLocation = geo.resolveLocation;

/** Typeahead candidates. See lib/geo-core.ts. */
export const suggestLocations = geo.suggestLocations;
