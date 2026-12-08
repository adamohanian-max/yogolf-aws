// YoGolf on AWS - static search page.
// config.json is written by the CDK stack at deploy time (BucketDeployment),
// so the Lambda function URL is never hardcoded here.

const $ = (id) => document.getElementById(id);
let apiUrl = null;
let zips = null; // loaded on first ZIP search

const BADGE = {
  live: 'Live',
  cached: 'Cached',
  stale: 'Stale',
  unavailable: 'No live times',
};

function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else n.setAttribute(k, v);
  }
  for (const c of children) n.append(c); // strings become text nodes (no innerHTML: course names are data)
  return n;
}

function ago(seconds) {
  if (seconds == null) return '';
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  return `${(seconds / 3600).toFixed(1)} h ago`;
}

function fmtTime(iso) {
  const [h, m] = iso.slice(11, 16).split(':').map(Number);
  const ampm = h < 12 ? 'am' : 'pm';
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')}${ampm}`;
}

async function resolveWhere(raw) {
  const s = raw.trim();
  const ll = s.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if (ll) return { lat: Number(ll[1]), lng: Number(ll[2]) };
  if (/^\d{5}$/.test(s)) {
    if (!zips) zips = await (await fetch('zips.json')).json();
    const hit = zips[s];
    if (!hit) throw new Error(`Unknown ZIP code ${s}`);
    return { lat: hit[0], lng: hit[1] };
  }
  throw new Error('Enter a 5-digit ZIP or "lat,lng"');
}

function renderCourse(r) {
  const head = el(
    'div',
    { class: 'course-head' },
    el('span', { class: 'course-name' }, r.course.name),
    el('span', { class: 'course-meta' }, `${r.course.town}, ${r.course.state} · ${r.distanceMiles} mi · ${r.source === 'mock' ? 'mock provider' : r.course.provider}`),
    el(
      'span',
      { class: `badge ${r.freshness}`, title: r.error || '' },
      BADGE[r.freshness] + (r.checkedAgeSeconds != null && r.freshness !== 'live' ? ` · checked ${ago(r.checkedAgeSeconds)}` : r.freshness === 'live' ? ' · just now' : '')
    )
  );
  const li = el('li', { class: 'course' }, head);
  if (r.slots.length) {
    const times = el('div', { class: 'times' });
    for (const s of r.slots.slice(0, 16)) {
      const price = s.price != null ? ` · $${s.price}` : '';
      times.append(el('span', { class: 'time' }, `${fmtTime(s.time)}${price}${s.holes === 9 ? ' · 9h' : ''}`));
    }
    if (r.slots.length > 16) times.append(el('span', { class: 'time' }, `+${r.slots.length - 16} more`));
    li.append(times);
  } else {
    const link = r.course.booking_url || r.course.website;
    li.append(
      el('div', { class: 'none' }, r.unavailable && r.error ? `No times available (${r.error}). ` : 'No matching tee times. ',
        ...(link ? [el('a', { href: link, target: '_blank', rel: 'noopener' }, 'Booking page')] : []))
    );
  }
  return li;
}

async function search(ev) {
  ev.preventDefault();
  const status = $('status');
  const go = $('go');
  $('results').replaceChildren();
  $('listed').hidden = true;
  go.disabled = true;
  status.textContent = 'Searching…';

  try {
    const { lat, lng } = await resolveWhere($('where').value);
    const params = new URLSearchParams({
      lat: String(lat),
      lng: String(lng),
      radius: $('radius').value,
      dateFrom: $('date').value,
      players: $('players').value,
    });
    if ($('mockMode').value !== 'ok') params.set('mockMode', $('mockMode').value);

    const t0 = performance.now();
    const res = await fetch(`${apiUrl}?${params}`);
    const body = await res.json();
    const roundTrip = Math.round(performance.now() - t0);
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);

    const resolved = body.results.filter((r) => r.source !== 'none');
    const listed = body.results.filter((r) => r.source === 'none');
    const L = body.lookups;
    status.replaceChildren(
      el('strong', {}, `${body.total} courses`),
      ` · lookups: ${L.live} live, ${L.cached} cached, ${L.stale} stale, ${L.unavailable} failed · `,
      el('strong', {}, `${roundTrip} ms`),
      ` round trip (Lambda ${body.elapsedMs} ms)`
    );
    $('results').replaceChildren(...resolved.map(renderCourse));

    if (listed.length) {
      const d = $('listed');
      d.querySelector('summary').textContent = `${listed.length} more courses with booking links only`;
      d.querySelector('ul').replaceChildren(
        ...listed.map((r) => {
          const link = r.course.booking_url || r.course.website;
          return el('li', {}, link ? el('a', { href: link, target: '_blank', rel: 'noopener' }, r.course.name) : r.course.name, ` · ${r.distanceMiles} mi`);
        })
      );
      d.hidden = false;
    }
  } catch (e) {
    status.replaceChildren(el('span', { class: 'error' }, String(e.message || e)));
  } finally {
    go.disabled = false;
  }
}

async function init() {
  const tomorrow = new Date(Date.now() + 86_400_000);
  $('date').value = tomorrow.toLocaleDateString('en-CA'); // YYYY-MM-DD in local time
  $('search').addEventListener('submit', search);
  try {
    apiUrl = (await (await fetch('config.json', { cache: 'no-store' })).json()).apiUrl; // function URLs end in '/', so `${apiUrl}?q` is valid
    $('api').textContent = `API: ${apiUrl}`;
  } catch {
    $('status').replaceChildren(el('span', { class: 'error' }, 'Could not load config.json (is the stack deployed?)'));
    $('go').disabled = true;
  }
}

init();
