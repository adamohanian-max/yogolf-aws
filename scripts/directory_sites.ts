/**
 * Harvest each course's real website and its direct online-booking page from a
 * state directory, then classify the booking provider.
 *
 *   npx tsx scripts/directory_sites.ts NH > nh_sites.ndjson
 *
 * Why this exists: directory fallback records carry no website, so the only
 * discovery path was scripts/find_sites_detect.ts guessing domains from the
 * course name — which mostly misses (46 UNKNOWN / 18 NOSITE out of 78 for NH)
 * and, worse, sometimes "finds" an unrelated domain.
 *
 * Every detail page in this CMS carries two redirect links:
 *
 *   <a href="link/2364">Visit Course Website</a>          → the course's own site
 *   <a href="../teetimes/course/2364">Book Tee Time</a>   → its online booking page
 *
 * The second is the signal we actually want: the directory only renders it for
 * courses that publish tee times online, and it lands directly on the booking
 * widget rather than a homepage we have to crawl. Classifying THAT page is far
 * more reliable than sniffing a guessed domain.
 *
 * Output: one JSON object per line —
 *   { name, ref, linkId, website, bookingUrl, provider }
 * `provider` is null when the page matches no known signature, and bookingUrl is
 * null when the directory lists no online booking for the course.
 */
import https from 'https';
import { getState, nameKey, unescapeSiteText } from './states';
import { detect } from './detect_provider';

const state = getState(process.argv[2] ?? 'NH');
const agent = new https.Agent({ rejectUnauthorized: false });
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function req(url: string, follow: boolean): Promise<{ status: number; location: string | null; body: string }> {
  return new Promise((resolve, reject) => {
    https
      .get(url, { agent, headers: { 'User-Agent': UA } }, (res) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location ?? null;
        if (follow && status >= 300 && status < 400 && location) {
          res.resume();
          return resolve(req(new URL(location, url).toString(), true));
        }
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status, location, body: Buffer.concat(chunks).toString('utf8') }));
      })
      .on('error', reject);
  });
}

/** Follow one hop only: these are redirector endpoints, we want the target URL. */
async function resolveRedirect(url: string): Promise<string | null> {
  try {
    const r = await req(url, false);
    if (r.location) return new URL(r.location, url).toString();
    return r.status === 200 ? url : null;
  } catch {
    return null;
  }
}

const MARKER = /MYMAP\.placeMarker\(\s*"([^"]*)"\s*,\s*"([^"]*)"\s*,\s*"([^"]*)"\s*,\s*"?([^",\s]*)"?\s*,\s*"?([^",\s]*)"?\s*,\s*"([^"]*)"\s*,\s*"([^"]*)"/g;

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) await fn(items[i++]);
    })
  );
}

async function main() {
  if (!state.mapUrl) {
    // The eight golftrips-hosted states (AZ, CO, FL, GA, HI, MT, NM, PA) have no
    // map page to enumerate from. Their rosters come from the city index in
    // build_authoritative.ts; per-course site harvesting isn't wired for them.
    throw new Error(
      `${state.code} has no map page (hosted on golftrips.com) — this script needs one. ` +
        `Use the national provider sweeps for live coverage there.`
    );
  }
  const map = await req(state.mapUrl, true);
  const targets: { name: string; ref: string }[] = [];
  const seen = new Set<string>();
  for (const m of map.body.matchAll(MARKER)) {
    const name = unescapeSiteText(m[2]).trim();
    const addr = unescapeSiteText(m[3]);
    if (!new RegExp(`\\b${state.code}\\b`, 'i').test(addr)) continue;
    const ref = (unescapeSiteText(m[6]).split('/').filter(Boolean).pop() ?? '').trim();
    const k = nameKey(name);
    if (!ref || seen.has(k)) continue;
    seen.add(k);
    targets.push({ name, ref });
  }
  console.error(`${targets.length} ${state.code} courses on the map page`);

  await pool(targets, 6, async ({ name, ref }) => {
    const out: Record<string, unknown> = { name, ref, linkId: null, website: null, bookingUrl: null, provider: null };
    try {
      const page = await req(state.directoryUrl + ref, true);
      const link = page.body.match(/href="(?:\.\.\/)?link\/(\d+)"/i);
      const book = page.body.match(/href="(?:\.\.\/)?teetimes\/course\/(\d+)"/i);
      const origin = new URL(state.directoryUrl).origin;
      if (link) {
        out.linkId = link[1];
        out.website = await resolveRedirect(`${origin}/golfcourses/link/${link[1]}`);
      }
      if (book) out.bookingUrl = await resolveRedirect(`${origin}/teetimes/course/${book[1]}`);
      // Classify the booking page first — it is the course's actual widget.
      // Fall back to the homepage for courses the directory has no booking link for.
      for (const url of [out.bookingUrl, out.website]) {
        if (!url) continue;
        const { provider } = await detect(url as string);
        if (provider) {
          out.provider = provider;
          break;
        }
      }
    } catch (e) {
      out.error = (e as Error).message;
    }
    console.log(JSON.stringify(out));
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
