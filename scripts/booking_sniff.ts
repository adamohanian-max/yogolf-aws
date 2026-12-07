/**
 * Identify a course's booking provider by LOADING its tee-time page in a real
 * browser and watching the network.
 *
 *   npx tsx scripts/booking_sniff.ts NH                 # every fallback course in NH
 *   npx tsx scripts/booking_sniff.ts NH "Keene Country Club" ...   # named courses
 *
 * Static HTML scraping (scripts/detect_provider.ts) only sees providers whose
 * URL is literally in the markup. Most modern tee-sheet widgets are injected by
 * JavaScript or sit behind an iframe the server never names, so a static scan
 * reports UNKNOWN for courses that plainly do book online. Watching real
 * requests finds them: Den Brae and Exeter CC both look like nothing in HTML
 * and turn out to be TeeItUp the moment their tee-times page executes.
 *
 * Reads websites harvested by scripts/directory_sites.ts (pass the NDJSON via
 * --sites, default data/seed/_sites_<st>.ndjson), walks each site's booking-ish
 * links, and prints one JSON line per course:
 *   { name, provider, evidence, url }
 *
 * Emits the matched request URL as `evidence` so the provider ids can be read
 * straight out of it — and so a human can confirm the course identity rather
 * than trusting a name match.
 */
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { chromium, type Browser } from '@playwright/test';
import { getState, nameKey } from './states';

const SIGS: [RegExp, string][] = [
  [/([a-z0-9-]+)\.book\.teeitup\.(?:com|golf)/i, 'teeitup'],
  [/foreupsoftware\.com\/index\.php\/booking\/(\d+)/i, 'foreup'],
  [/([a-z0-9-]+)\.cps\.golf/i, 'cps'],
  [/chronogolf\.(?:com|ca)/i, 'chronogolf'],
  [/apimanager-(cc\d+)\.clubcaddie\.com/i, 'clubcaddie'],
  [/([a-z0-9-]+)\.teesnap\.net/i, 'teesnap'],
  [/([a-z0-9-]+)\.quick18\.com/i, 'quick18'],
  [/golfnow\.com\/tee-times\/facility\/(\d+)/i, 'golfnow'],
  [/tee-?on\.com|admin\.teeon\.com/i, 'teeon'],
  [/easyteegolf\.com/i, 'easyteegolf'],
  [/teequest/i, 'teequest'],
  [/golfrev|ezlinks|teewire/i, 'golfrev'],
  [/eagleclub/i, 'eagleclub'],
  // Anchored on the WebTrac booking path, not the bare word: Ascent360's
  // marketing tag ships as "webtrack.js", which a loose /webtrac/ matches and
  // mislabels a course (it did exactly that to Ragged Mountain).
  [/webtrac\/(?:web|wbwsc)\b|\bwebtrac\.html|module=GR/i, 'webtrac'],
  // Known-but-unadapted platforms; reported so they are triaged, not retried.
  [/totaleintegrated/i, 'totaleintegrated'],
  // Only a real member portal counts. Nearly every ClubEssential-hosted club
  // site pulls static.clubessential.com assets and links the vendor's own
  // homepage from its footer; neither says anything about how the course books,
  // and matching them mislabels a course as "has a tee sheet" when it doesn't.
  [/clubhouseonline-e3|foretees\.com|\.clubessential(?:sites)?\.com\/(?:club|portal|teetime)/i, 'clubessential'],
  [/foretees|jonasclub/i, 'foretees'],
  [/golfgenius/i, 'golfgenius'],
  [/membersports/i, 'membersports'],
  [/lightspeedhq|teecommerce/i, 'teecommerce'],
];

function classify(url: string): string | null {
  for (const [re, name] of SIGS) if (re.test(url)) return name;
  return null;
}

const state = getState(process.argv[2] ?? 'NH');
const sitesArg = process.argv.indexOf('--sites');
// Drop the flag AND its value, or the path gets treated as a course name.
const only = process.argv
  .slice(3)
  .filter((a, i) => !a.startsWith('--') && !(sitesArg >= 0 && i === sitesArg - 3 + 1));
const sitesPath =
  sitesArg >= 0
    ? process.argv[sitesArg + 1]
    : path.join(process.cwd(), 'data', 'seed', `_sites_${state.code.toLowerCase()}.ndjson`);

interface Site {
  name: string;
  website: string | null;
  bookingUrl: string | null;
}

function loadSites(): Map<string, Site> {
  const out = new Map<string, Site>();
  if (!fs.existsSync(sitesPath)) return out;
  for (const line of fs.readFileSync(sitesPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const r = JSON.parse(line) as Site;
    out.set(nameKey(r.name), r);
  }
  return out;
}

/** Load a page, let it run, and return the first provider URL it requests. */
async function sniff(browser: Browser, url: string, waitMs = 9000): Promise<{ provider: string; evidence: string } | null> {
  const ctx = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  });
  const page = await ctx.newPage();
  let hit: { provider: string; evidence: string } | null = null;
  const note = (u: string) => {
    if (hit) return;
    const p = classify(u);
    if (p) hit = { provider: p, evidence: u };
  };
  page.on('request', (r) => note(r.url()));
  page.on('response', (r) => note(r.url()));
  page.on('framenavigated', (f) => note(f.url()));
  try {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
    // Guessed paths mostly 404. Bail immediately rather than burning the full
    // widget-mount wait on a page that isn't there — with 8 candidate paths per
    // course that wait dominates the whole sweep.
    if (resp && resp.status() >= 400) {
      await ctx.close();
      return null;
    }
    // Widgets often mount after load; also check anchors the page rendered.
    await page.waitForTimeout(waitMs);
    if (!hit) {
      for (const href of await page.$$eval('a[href]', (as) => as.map((a) => (a as HTMLAnchorElement).href))) note(href);
    }
    if (!hit) {
      for (const src of await page.$$eval('iframe[src]', (fs2) => fs2.map((f) => (f as HTMLIFrameElement).src))) note(src);
    }
  } catch {
    /* dead page — reported as unknown */
  }
  await ctx.close();
  return hit;
}

/**
 * Conventional booking paths, tried even when the homepage links to none of
 * them. Course sites routinely render their nav with JavaScript, so scraping
 * anchors alone misses the page that actually mounts the widget — Derryfield's
 * tee sheet lives at /online-tee-times and is invisible from its homepage.
 */
const COMMON_PATHS = [
  '/online-tee-times',
  '/tee-times',
  '/teetimes',
  '/book-a-tee-time',
  '/book-tee-time',
  '/booking',
  '/reservations',
  '/golf/tee-times',
];

/** Booking-ish pages on the course's own site, most promising first. */
async function bookingPages(browser: Browser, site: string): Promise<string[]> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const out: string[] = [];
  try {
    await page.goto(site, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const hrefs = await page.$$eval('a[href]', (as) => as.map((a) => (a as HTMLAnchorElement).href));
    const rank = (u: string) => (/tee-?time|book/i.test(u) ? 0 : 1);
    out.push(
      ...[...new Set(hrefs.filter((u) => /^https?:/.test(u) && /tee-?time|book|reserv/i.test(u)))]
        .filter((u) => !/facebook|instagram|twitter|x\.com|youtube/i.test(u))
        .sort((a, b) => rank(a) - rank(b))
        .slice(0, 4)
    );
  } catch {
    /* unreachable */
  }
  await ctx.close();
  try {
    const origin = new URL(site).origin;
    for (const p of COMMON_PATHS) {
      const u = origin + p;
      if (!out.includes(u)) out.push(u);
    }
  } catch {
    /* not a URL */
  }
  return out;
}

async function main() {
  const sites = loadSites();
  const db = new Database(path.join(process.cwd(), 'data', 'courses.db'), { readonly: true });
  let names = (
    db.prepare("SELECT name FROM courses WHERE state = ? AND provider='fallback' ORDER BY name").all(state.code) as {
      name: string;
    }[]
  ).map((r) => r.name);
  if (only.length) names = only;

  const browser = await chromium.launch();
  for (const name of names) {
    const site = sites.get(nameKey(name));
    const seeds = [site?.bookingUrl, site?.website].filter(Boolean) as string[];
    if (!seeds.length) {
      console.log(JSON.stringify({ name, provider: null, evidence: null, url: null, reason: 'no website' }));
      continue;
    }
    let found: { provider: string; evidence: string } | null = null;
    let where: string | null = null;
    for (const seed of seeds) {
      found = await sniff(browser, seed);
      if (found) {
        where = seed;
        break;
      }
      for (const bp of await bookingPages(browser, seed)) {
        found = await sniff(browser, bp, 5000);
        if (found) {
          where = bp;
          break;
        }
      }
      if (found) break;
    }
    console.log(
      JSON.stringify({ name, provider: found?.provider ?? null, evidence: found?.evidence ?? null, url: where })
    );
  }
  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
