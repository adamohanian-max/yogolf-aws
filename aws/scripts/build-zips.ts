/**
 * Trim data/zips.csv (the same ZIP centroid file lib/geo.ts uses) into a
 * compact JSON lookup for the static S3 page, so ZIP -> lat/lng happens in the
 * browser with no geocoding service.
 *
 *   {"02108":[42.358,-71.064], ...}
 *
 * 3 decimal places is ~110 m, plenty for a radius search. Run from aws/:
 *   npm run zips
 */
import fs from 'fs';
import path from 'path';

const SRC = path.join(__dirname, '..', '..', 'data', 'zips.csv');
const OUT = path.join(__dirname, '..', 'site', 'zips.json');

const map: Record<string, [number, number]> = {};
for (const line of fs.readFileSync(SRC, 'utf8').split('\n')) {
  const [zip, lat, lng] = line.trim().split(',');
  if (!/^\d{5}$/.test(zip ?? '') || !lat || !lng) continue;
  map[zip] = [Number(Number(lat).toFixed(3)), Number(Number(lng).toFixed(3))];
}

fs.writeFileSync(OUT, JSON.stringify(map));
console.log(`wrote ${Object.keys(map).length} ZIPs -> ${path.relative(process.cwd(), OUT)} (${(fs.statSync(OUT).size / 1024).toFixed(0)} KB)`);
