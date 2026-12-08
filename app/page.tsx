'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CourseResult, Ride, TeeTimeSlot } from '@/lib/types';
import { effectivePrice, representativePrice } from '@/lib/types';
import { apiFetch } from '@/lib/api-base';

// 'best' (score sort) is dormant pending the scoring rework — see lib/score.ts.
type Sort = 'nearest' | 'drive' | 'price_asc' | 'price_desc';
type Holes = 'both' | '9' | '18';

interface CatalogCourse {
  id: string;
  name: string;
  town: string;
  state: string;
  lat: number;
  lng: number;
  google_rating: number | null;
  google_reviews: number | null;
  score: number;
  booking_url: string;
  website: string | null;
}

interface StreamMeta {
  total: number;
}

/** One row of the Location typeahead — the shape /api/places returns. */
interface PlaceSuggestion {
  name: string;
  state: string;
  lat: number;
  lng: number;
  label: string;
}

function todayStr(offset = 0): string {
  const d = new Date(Date.now() + offset * 86400_000);
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

function fmtTime(iso: string): string {
  const hm = iso.slice(11, 16);
  const [h, m] = hm.split(':').map(Number);
  const ampm = h >= 12 ? 'p' : 'a';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')}${ampm}`;
}

function fmtDateLabel(date: string): string {
  const d = new Date(date + 'T12:00:00');
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

// Price used to ORDER courses — a representative (median 18-hole) rate, not the
// absolute cheapest slot, so an off-peak/twilight/9-hole rate doesn't make a
// course look far cheaper than it plays. The per-slot grid still shows real
// prices. See representativePrice in lib/types.
function sortPrice(r: CourseResult, ride: Ride): number {
  return representativePrice(r.slots, ride);
}

const TIME_OPTIONS: { v: string; label: string }[] = [];
for (let h = 5; h <= 20; h++) {
  for (const m of [0, 30]) {
    const v = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    const ampm = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    TIME_OPTIONS.push({ v, label: `${h12}:${String(m).padStart(2, '0')} ${ampm}` });
  }
}

export default function Home() {
  const [location, setLocation] = useState('');
  const [useGeo, setUseGeo] = useState(false);
  // A place the user picked from the dropdown: searching it needs no lookup at
  // all, and it is what makes an ambiguous name unambiguous.
  const [pickedPlace, setPickedPlace] = useState<PlaceSuggestion | null>(null);
  const [suggests, setSuggests] = useState<PlaceSuggestion[]>([]);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestIx, setSuggestIx] = useState(-1);
  const [radius, setRadius] = useState('25');
  const [players, setPlayers] = useState(2);
  const [holes, setHoles] = useState<Holes>('both');
  const [ride, setRide] = useState<Ride>('any');
  const [dateFrom, setDateFrom] = useState(todayStr(1));
  const [dateTo, setDateTo] = useState(todayStr(1));
  const [timeStart, setTimeStart] = useState('06:00');
  const [timeEnd, setTimeEnd] = useState('18:00');
  const [maxPrice, setMaxPrice] = useState('');
  const [sort, setSort] = useState<Sort>('nearest');
  const [filter, setFilter] = useState('');

  const [phase, setPhase] = useState<'idle' | 'loading' | 'done'>('idle');
  const [results, setResults] = useState<CourseResult[]>([]);
  const [meta, setMeta] = useState<StreamMeta | null>(null);
  const [received, setReceived] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [catalog, setCatalog] = useState<CatalogCourse[]>([]);
  const [origin, setOrigin] = useState<{ lat: number; lng: number } | null>(null);
  const [picked, setPicked] = useState<CatalogCourse[]>([]);

  // Location typeahead, same 180ms debounce as the course lookup below. Skipped
  // for anything numeric — a zip needs no suggestions — and for a query the
  // user already picked, so choosing a row doesn't immediately re-open the list.
  useEffect(() => {
    const term = location.trim();
    let live = true;
    const t = setTimeout(() => {
      if (useGeo || term.length < 2 || /^\d+$/.test(term) || term === pickedPlace?.label) {
        setSuggests([]);
        return;
      }
      apiFetch(`/api/places?q=${encodeURIComponent(term)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (!live || !d?.places) return;
          setSuggests(d.places);
          setSuggestIx(-1);
          if (d.places.length) setSuggestOpen(true);
        })
        .catch(() => {});
    }, 180);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [location, useGeo, pickedPlace]);

  const choosePlace = useCallback((p: PlaceSuggestion) => {
    setPickedPlace(p);
    setLocation(p.label);
    setSuggests([]);
    setSuggestOpen(false);
    setSuggestIx(-1);
    setError(null);
  }, []);

  // Server-side course lookup, debounced. Previously this pulled the entire
  // public catalog on mount and filtered in the browser, which does not scale
  // past a couple of states.
  useEffect(() => {
    const term = filter.trim();
    let live = true;
    const t = setTimeout(() => {
      if (term.length < 2) {
        setCatalog([]);
        return;
      }
      apiFetch(`/api/courses?q=${encodeURIComponent(term)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => live && d?.courses && setCatalog(d.courses))
        .catch(() => {});
    }, 180);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [filter]);

  const runSearch = useCallback(async () => {
    setError(null);

    let lat: number, lng: number;
    if (useGeo) {
      if (!navigator.geolocation) {
        setError('This browser has no location support. Enter a town or zip code instead.');
        return;
      }
      try {
        const pos = await new Promise<GeolocationPosition>((res, rej) =>
          navigator.geolocation.getCurrentPosition(res, rej, { timeout: 8000 })
        );
        lat = pos.coords.latitude;
        lng = pos.coords.longitude;
      } catch (e) {
        // One catch used to cover a denied permission, a timeout and a failed
        // fetch alike, so the message was wrong more often than right.
        const denied = (e as GeolocationPositionError)?.code === 1;
        setError(
          denied
            ? 'Location permission is off. Enter a town or zip code instead.'
            : "Couldn't get your location. Enter a town or zip code instead."
        );
        return;
      }
    } else {
      const term = location.trim();
      if (!term) {
        setError('Enter a town, city, address, or zip code — or use your location.');
        return;
      }
      // A row picked from the dropdown already carries its coordinates.
      if (pickedPlace && term === pickedPlace.label) {
        lat = pickedPlace.lat;
        lng = pickedPlace.lng;
      } else {
        let data: { resolved?: { lat: number; lng: number; label: string }; candidates?: PlaceSuggestion[]; error?: string };
        try {
          const r = await apiFetch(`/api/geocode?q=${encodeURIComponent(term)}`);
          data = await r.json();
          if (!r.ok) {
            setError(data.error ?? "We couldn't find that place.");
            return;
          }
        } catch {
          setError("Couldn't reach the location lookup. Try again.");
          return;
        }
        if (data.candidates?.length) {
          // Several real places share the name — ask rather than guess.
          setSuggests(data.candidates);
          setSuggestOpen(true);
          setSuggestIx(-1);
          setError('Which one did you mean?');
          return;
        }
        if (!data.resolved) {
          setError("We couldn't find that place. Try a town and state, or a zip code.");
          return;
        }
        lat = data.resolved.lat;
        lng = data.resolved.lng;
        setLocation(data.resolved.label);
      }
      setSuggestOpen(false);
    }

    setOrigin({ lat, lng });

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setPhase('loading');
    setResults([]);
    setMeta(null);
    setReceived(0);

    const params = new URLSearchParams({
      lat: String(lat),
      lng: String(lng),
      radius,
      players: String(players),
      holes,
      ride,
      dateFrom,
      dateTo: dateTo < dateFrom ? dateFrom : dateTo,
      timeStart,
      timeEnd,
      sort,
    });
    if (maxPrice) params.set('maxPrice', maxPrice);

    try {
      const res = await apiFetch(`/api/search?${params}`, { signal: controller.signal });
      if (!res.ok || !res.body) {
        setError('Search failed. Try again.');
        setPhase('idle');
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      // Batch per network chunk instead of per NDJSON line. A wide search streams
      // up to 300 results; appending one at a time meant 300 renders, each
      // copying the whole array.
      let pending: CourseResult[] = [];
      const flush = () => {
        if (!pending.length) return;
        const batch = pending;
        pending = [];
        setReceived((n) => n + batch.length);
        setResults((prev) => [...prev, ...batch]);
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.type === 'meta') setMeta({ total: msg.total });
          else if (msg.type === 'course') pending.push(msg.result);
          else if (msg.type === 'drive') {
            // Drive times arrive after the cards so the cards can render first.
            flush();
            const drive = msg.drive as Record<string, number>;
            setResults((prev) =>
              prev.map((r) => (drive[r.course.id] != null ? { ...r, driveMinutes: drive[r.course.id] } : r))
            );
          }
        }
        flush();
      }
      flush();
      setPhase('done');
    } catch (e) {
      if ((e as Error).name !== 'AbortError') {
        setError('Search failed. Try again.');
        setPhase('idle');
      }
    }
  }, [location, pickedPlace, useGeo, radius, players, holes, ride, dateFrom, dateTo, timeStart, timeEnd, maxPrice, sort]);

  const sorted = useMemo(() => {
    const withTimes = results.filter((r) => r.slots.length > 0);
    const without = results.filter((r) => r.slots.length === 0);
    const cmp: Record<Sort, (a: CourseResult, b: CourseResult) => number> = {
      nearest: (a, b) => a.distanceMiles - b.distanceMiles,
      drive: (a, b) => (a.driveMinutes ?? Infinity) - (b.driveMinutes ?? Infinity),
      price_asc: (a, b) => sortPrice(a, ride) - sortPrice(b, ride),
      price_desc: (a, b) => {
        const pa = sortPrice(a, ride), pb = sortPrice(b, ride);
        if (pa === Infinity && pb === Infinity) return 0;
        if (pa === Infinity) return 1;
        if (pb === Infinity) return -1;
        return pb - pa;
      },
    };
    withTimes.sort(cmp[sort]);
    without.sort((a, b) => a.distanceMiles - b.distanceMiles);
    return [...withTimes, ...without];
  }, [results, sort, ride]);

  const liveCount = results.filter((r) => r.slots.length > 0).length;
  const showDates = dateFrom !== dateTo;

  const q = filter.trim().toLowerCase();
  const shown = q
    ? sorted.filter(
        (r) => r.course.name.toLowerCase().includes(q) || r.course.town.toLowerCase().includes(q)
      )
    : sorted;

  // Query string (sans id) for on-demand single-course tee-time fetches.
  const liveParams = useMemo(() => {
    const p = new URLSearchParams({
      players: String(players),
      holes,
      dateFrom,
      dateTo: dateTo < dateFrom ? dateFrom : dateTo,
      timeStart,
      timeEnd,
      ride,
    });
    if (maxPrice) p.set('maxPrice', maxPrice);
    if (origin) {
      p.set('lat', String(origin.lat));
      p.set('lng', String(origin.lng));
    }
    return p.toString();
  }, [players, holes, dateFrom, dateTo, timeStart, timeEnd, ride, maxPrice, origin]);

  // Whole-catalog matches not already in results / not already picked.
  const shownIds = useMemo(() => new Set(results.map((r) => r.course.id)), [results]);
  const pickedIds = useMemo(() => new Set(picked.map((c) => c.id)), [picked]);
  // `catalog` already holds server-matched courses for the current query, so
  // this only drops ones already on screen. Memoized because it reruns on every
  // render otherwise — including all 300 renders of a streaming search.
  const catalogMatches = useMemo(
    () => catalog.filter((c) => !shownIds.has(c.id) && !pickedIds.has(c.id)).slice(0, 8),
    [catalog, shownIds, pickedIds]
  );

  const pickCourse = useCallback((c: CatalogCourse) => {
    setPicked((prev) => (prev.some((p) => p.id === c.id) ? prev : [c, ...prev]));
  }, []);
  const unpick = useCallback((id: string) => {
    setPicked((prev) => prev.filter((c) => c.id !== id));
  }, []);

  return (
    <>
      <header className="topbar">
        <span className="wordmark">
          <FlagMark />
          <span><span className="yo">Yo</span>Golf</span>
        </span>
        <span className="topbar-tag">every tee time, one search</span>
      </header>

      <div className="shell">
        <aside className="panel">
          <h1>Find a tee time</h1>
          <p className="sub">Live availability from courses near you.</p>

          <div className="field">
            <label htmlFor="location">Location</label>
            <div className="locwrap">
              <div className="locrow">
                <input
                  id="location"
                  className="control"
                  placeholder="Address, city, town, or zip"
                  autoComplete="off"
                  role="combobox"
                  aria-expanded={suggestOpen && suggests.length > 0}
                  aria-controls="locsuggest"
                  aria-activedescendant={suggestIx >= 0 ? `locsuggest-${suggestIx}` : undefined}
                  value={location}
                  disabled={useGeo}
                  onChange={(e) => {
                    setLocation(e.target.value);
                    setPickedPlace(null);
                  }}
                  onBlur={() => setSuggestOpen(false)}
                  onKeyDown={(e) => {
                    const open = suggestOpen && suggests.length > 0;
                    if (e.key === 'ArrowDown' && open) {
                      e.preventDefault();
                      setSuggestIx((i) => (i + 1) % suggests.length);
                    } else if (e.key === 'ArrowUp' && open) {
                      e.preventDefault();
                      setSuggestIx((i) => (i <= 0 ? suggests.length - 1 : i - 1));
                    } else if (e.key === 'Escape') {
                      setSuggestOpen(false);
                    } else if (e.key === 'Enter') {
                      if (open && suggestIx >= 0) choosePlace(suggests[suggestIx]);
                      else runSearch();
                    }
                  }}
                />
                <button
                  type="button"
                  className="iconbtn"
                  data-active={useGeo}
                  onClick={() => setUseGeo((v) => !v)}
                  title="Use my location"
                >
                  {useGeo ? '● My location' : '◎ Near me'}
                </button>
              </div>
              {suggestOpen && suggests.length > 0 && (
                <div className="locsuggest" id="locsuggest" role="listbox">
                  {suggests.map((p, i) => (
                    <button
                      key={`${p.state}-${p.name}`}
                      id={`locsuggest-${i}`}
                      type="button"
                      role="option"
                      aria-selected={i === suggestIx}
                      data-hl={i === suggestIx}
                      className="locsuggest-item"
                      // mousedown, not click: the input's blur would close the
                      // list first and the click would never land.
                      onMouseDown={(e) => {
                        e.preventDefault();
                        choosePlace(p);
                      }}
                    >
                      <span className="ls-name">{p.name}</span>
                      <span className="ls-state">{p.state}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="field">
            <label htmlFor="radius">Search radius</label>
            <select id="radius" className="control" value={radius} onChange={(e) => setRadius(e.target.value)}>
              {['5', '10', '15', '25', '40', '60', '100'].map((r) => (
                <option key={r} value={r}>
                  {r} miles
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label>Date</label>
            <input
              type="date"
              className="control"
              value={dateFrom}
              min={todayStr()}
              onChange={(e) => {
                setDateFrom(e.target.value);
                setDateTo(e.target.value);
              }}
              aria-label="Date"
            />
          </div>

          <div className="field">
            <label>Players</label>
            <div className="seg" role="group" aria-label="Number of players">
              {[1, 2, 3, 4].map((n) => (
                <button key={n} type="button" data-on={players === n} onClick={() => setPlayers(n)}>
                  {n}
                </button>
              ))}
            </div>
          </div>

          <div className="field">
            <label>Holes</label>
            <div className="seg" role="group" aria-label="Holes">
              {(['9', 'both', '18'] as const).map((h) => (
                <button key={h} type="button" data-on={holes === h} onClick={() => setHoles(h)}>
                  {h === 'both' ? '9 or 18' : h}
                </button>
              ))}
            </div>
          </div>

          <div className="field">
            <label>Getting around</label>
            <div className="seg" role="group" aria-label="Walking or cart">
              {([['any', 'Any'], ['walking', 'Walk'], ['cart', 'Cart']] as const).map(([v, lbl]) => (
                <button key={v} type="button" data-on={ride === v} onClick={() => setRide(v)}>
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          <div className="field">
            <label>Tee-off between</label>
            <div className="row2">
              <select className="control" value={timeStart} onChange={(e) => setTimeStart(e.target.value)} aria-label="Earliest time">
                {TIME_OPTIONS.map((t) => (
                  <option key={t.v} value={t.v}>
                    {t.label}
                  </option>
                ))}
              </select>
              <select className="control" value={timeEnd} onChange={(e) => setTimeEnd(e.target.value)} aria-label="Latest time">
                {TIME_OPTIONS.filter((t) => t.v > timeStart).map((t) => (
                  <option key={t.v} value={t.v}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="field">
            <label htmlFor="maxprice">Max price per player</label>
            <input
              id="maxprice"
              className="control"
              placeholder="Any"
              inputMode="numeric"
              value={maxPrice}
              onChange={(e) => setMaxPrice(e.target.value.replace(/[^0-9]/g, ''))}
            />
          </div>

          <button className="searchbtn" onClick={runSearch} disabled={phase === 'loading'}>
            {phase === 'loading' ? 'Searching…' : 'Search tee times'}
          </button>

          {error && <p className="panel-err">{error}</p>}
        </aside>

        <main className="results">
          {/* Always rendered. `catalog` is now a server-side result set that is
              empty until the user types, so gating on it would hide the box. */}
          <div className="resultsearch">
            <span className="rs-icon" aria-hidden>⌕</span>
            <input
              className="control"
              type="search"
              placeholder={
                phase === 'idle'
                  ? 'Search any course by name or town…'
                  : `Filter ${results.length} results, or find any course…`
              }
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              aria-label="Search courses"
            />
          </div>

          {catalogMatches.length > 0 && (
            <div className="catsuggest">
              <div className="catsuggest-h">
                {phase === 'idle' ? 'Courses' : 'Not in your results'}
              </div>
              {catalogMatches.map((c) => (
                <button key={c.id} className="catsuggest-item" onClick={() => pickCourse(c)}>
                  <span className="ci-name">{c.name}</span>
                  <span className="ci-town">
                    {c.town} · {c.state}
                    {c.google_rating ? ` · ★ ${c.google_rating.toFixed(1)}` : ''}
                  </span>
                  <span className="ci-go">Check live times →</span>
                </button>
              ))}
            </div>
          )}

          {picked.map((c) => (
            <CatalogCard
              key={c.id}
              course={c}
              params={liveParams}
              showDates={showDates}
              ride={ride}
              onRemove={() => unpick(c.id)}
            />
          ))}

          {phase === 'idle' && !error && !q && picked.length === 0 && (
            <div className="intro">
              <div className="intro-head">
                <span className="mark">
                  <FlagMark />
                  <span><span className="yo">Yo</span>Golf</span>
                </span>
                <span className="par">Tee sheet · live</span>
              </div>
              <div className="intro-body">
                <h2>Every tee time, one search.</h2>
                <p>
                  Live availability and real prices from every course near you — no tab juggling.
                  Set your criteria on the left and hit search, or find a course by name above.
                </p>
                <div className="intro-strip" aria-hidden>
                  <span>Time</span>
                  <span>Price</span>
                  <span>Holes</span>
                  <span>Players</span>
                </div>
              </div>
            </div>
          )}

          {phase !== 'idle' && (
            <>
              <div className="results-head">
                <span className="count">
                  {phase === 'loading' && meta
                    ? `Checking ${meta.total} courses… ${received} in`
                    : phase === 'loading'
                      ? 'Searching…'
                      : liveCount > 0
                        ? <><strong>{liveCount}</strong> with live tee times · <strong>{meta?.total ?? results.length}</strong> public courses nearby</>
                        : ''}
                </span>
                <div className="sortrow">
                  <label htmlFor="sort">Sort</label>
                  <select id="sort" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
                    <option value="nearest">Nearest</option>
                    <option value="drive">Fastest drive</option>
                    <option value="price_asc">Price: low to high</option>
                    <option value="price_desc">Price: high to low</option>
                  </select>
                </div>
              </div>

              {phase === 'loading' && meta && meta.total > 0 && (
                <div className="progress">
                  <div style={{ width: `${(received / meta.total) * 100}%` }} />
                </div>
              )}

              {shown.map((r) => (
                <CourseCard key={r.course.id} r={r} showDates={showDates} ride={ride} />
              ))}

              {q && shown.length === 0 && catalogMatches.length === 0 && picked.length === 0 && (
                <div className="empty">
                  <p>
                    <strong>No course matches “{filter.trim()}”.</strong>
                  </p>
                  <p>Clear the search to see all {results.length} nearby courses.</p>
                </div>
              )}

              {phase === 'loading' &&
                Array.from({ length: Math.max(0, 3 - sorted.length) }).map((_, i) => (
                  <div className="skel" key={i}>
                    <div className="bar" style={{ width: '40%' }} />
                    <div className="bar" style={{ width: '70%' }} />
                  </div>
                ))}

              {phase === 'done' && meta?.total === 0 && (
                <div className="empty">
                  <p>
                    <strong>No courses in range yet.</strong>
                  </p>
                  <p>Widen the radius — YoGolf covers Massachusetts and New Hampshire in full.</p>
                </div>
              )}

              {phase === 'done' && (meta?.total ?? 0) > 0 && liveCount === 0 && (
                <div className="empty">
                  <p>
                    <strong>No open tee times match.</strong>
                  </p>
                  <p>Try a wider time window, another date, or a bigger radius.</p>
                </div>
              )}
            </>
          )}
        </main>
      </div>

      <footer className="sitefooter">
        <a href="/about">About</a>
        <a href="/contact">Contact</a>
        <a href="/privacy">Privacy</a>
        <a href="/terms">Terms</a>
      </footer>
    </>
  );
}

function FlagMark() {
  return (
    <svg className="flagmark" width="18" height="20" viewBox="0 0 18 20" fill="none" aria-hidden="true">
      <path d="M4 19.2V2.2" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
      <path d="M4.6 2.6L14.5 5.1L4.6 8.4V2.6Z" fill="var(--flag)" />
      <circle cx="4" cy="19.2" r="1.4" fill="currentColor" />
    </svg>
  );
}

/**
 * Freshness of the tee times shown, when the API reports it (the AWS build's
 * DynamoDB cache). Without it — Vercel / next dev — the dot just says Live.
 */
function ago(seconds: number): string {
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  return `${(seconds / 3600).toFixed(1)} h ago`;
}
function freshnessLabel(r: CourseResult): string {
  if (r.freshness === 'cached' && r.checkedAgeSeconds != null) return `Cached · ${ago(r.checkedAgeSeconds)}`;
  if (r.freshness === 'stale' && r.checkedAgeSeconds != null) return `Stale · ${ago(r.checkedAgeSeconds)}`;
  return 'Live';
}
function freshnessTitle(r: CourseResult): string {
  if (r.freshness === 'cached') return 'Served from the tee-time cache (checked under 2 minutes ago)';
  if (r.freshness === 'stale') return 'Provider did not answer in time; showing the last times we got';
  return 'Live availability';
}

function CourseCard({ r, showDates, ride }: { r: CourseResult; showDates: boolean; ride: Ride }) {
  const [expanded, setExpanded] = useState(false);
  const byDate = useMemo(() => {
    const m = new Map<string, TeeTimeSlot[]>();
    for (const s of r.slots) {
      const d = s.time.slice(0, 10);
      if (!m.has(d)) m.set(d, []);
      m.get(d)!.push(s);
    }
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [r.slots]);

  if (r.slots.length === 0) {
    return (
      <div className="card">
        <div className="card-fallback">
          <div>
            <div className="card-title">{r.course.name}</div>
            <div className="card-meta">
              <span>
                {r.course.town}
                {r.distanceMiles >= 0 ? ` · ${r.distanceMiles} mi` : ''}
                {r.driveMinutes != null ? ` · ${r.driveMinutes} min` : ''}
              </span>
              {r.course.google_rating && (
                <span className="rating">
                  <span className="star">★</span> {r.course.google_rating.toFixed(1)}
                  {r.course.google_reviews ? ` (${r.course.google_reviews.toLocaleString()})` : ''}
                </span>
              )}
              {!r.unavailable && <span className="nolive">No open times right now</span>}
            </div>
          </div>
          {(r.course.booking_url || r.course.website) && (
            <a
              className="linkout"
              href={r.course.booking_url || r.course.website || '#'}
              target="_blank"
              rel="noopener noreferrer"
            >
              Check availability →
            </a>
          )}
        </div>
      </div>
    );
  }

  const LIMIT = 12;

  return (
    <div className="card">
      <div className="card-head">
        <div>
          <div className="card-title">
            <a href={r.course.booking_url || r.course.website || '#'} target="_blank" rel="noopener noreferrer">
              {r.course.name}
            </a>
          </div>
          <div className="card-meta">
            <span className={`livedot ${r.freshness ?? ''}`} title={freshnessTitle(r)}>
              {freshnessLabel(r)}
            </span>
            <span>
              {r.course.town}
              {r.distanceMiles >= 0 ? ` · ${r.distanceMiles} mi` : ''}
              {r.driveMinutes != null ? ` · ${r.driveMinutes} min` : ''}
            </span>
            {r.course.google_rating && (
              <span className="rating">
                <span className="star">★</span> {r.course.google_rating.toFixed(1)}
                {r.course.google_reviews ? ` (${r.course.google_reviews.toLocaleString()})` : ''}
              </span>
            )}
          </div>
        </div>
        {/* Course "Score" badge is dormant while the scoring algorithm is reworked
            (lib/score.ts still computes it; the sort + this badge are hidden). */}
      </div>

      {byDate.map(([date, slots]) => {
        const visible = expanded ? slots : slots.slice(0, LIMIT);
        return (
          <div key={date}>
            {showDates && <div className="datelabel">{fmtDateLabel(date)}</div>}
            {!showDates && <div style={{ height: 12 }} />}
            <div className="teegrid">
              {visible.map((s, i) => (
                <a
                  key={`${s.time}-${s.holes}-${i}`}
                  className="teebox"
                  href={s.bookingUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span className="t">{fmtTime(s.time)}</span>
                  {(() => {
                    const p = effectivePrice(s, ride);
                    return (
                      <span className={p != null ? 'p' : 'p unknown'}>
                        {p != null ? `$${Math.round(p)}` : 'see price'}
                      </span>
                    );
                  })()}
                  <span className="s">
                    {ride === 'cart' ? (s.cartPrice != null ? 'w/ cart · ' : 'walk rate · ') : ''}
                    {s.holes === 0 ? '9/18' : s.holes}h · {s.spots} spots
                  </span>
                </a>
              ))}
            </div>
            {slots.length > LIMIT && (
              <button className="morechips" onClick={() => setExpanded((v) => !v)}>
                {expanded ? 'Show fewer' : `+${slots.length - LIMIT} more times`}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** A course the user found via whole-catalog search; fetches its live times on demand. */
function CatalogCard({
  course,
  params,
  showDates,
  ride,
  onRemove,
}: {
  course: CatalogCourse;
  params: string;
  showDates: boolean;
  ride: Ride;
  onRemove: () => void;
}) {
  const [result, setResult] = useState<CourseResult | null>(null);
  const [state, setState] = useState<'loading' | 'done' | 'error'>('loading');

  useEffect(() => {
    let live = true;
    apiFetch(`/api/course?id=${encodeURIComponent(course.id)}&${params}`)
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((d) => {
        if (!live) return;
        if (d?.result) {
          setResult(d.result);
          setState('done');
        } else setState('error');
      })
      .catch(() => live && setState('error'));
    return () => {
      live = false;
    };
  }, [course.id, params]);

  return (
    <div className="pickedwrap">
      <button className="pickedx" onClick={onRemove} title="Remove" aria-label="Remove course">
        ×
      </button>
      {state === 'loading' && (
        <div className="card">
          <div className="card-title">{course.name}</div>
          <div className="card-meta">
            <span>
              {course.town} · {course.state}
            </span>
            <span className="nolive">Checking live times…</span>
          </div>
          <div className="skel" style={{ marginTop: 8 }}>
            <div className="bar" style={{ width: '55%' }} />
            <div className="bar" style={{ width: '80%' }} />
          </div>
        </div>
      )}
      {state === 'error' && (
        <div className="card">
          <div className="card-fallback">
            <div>
              <div className="card-title">{course.name}</div>
              <div className="card-meta">
                <span>
                  {course.town} · {course.state}
                </span>
                <span className="nolive">Couldn’t load live times</span>
              </div>
            </div>
            {(course.booking_url || course.website) && (
              <a
                className="linkout"
                href={course.booking_url || course.website || '#'}
                target="_blank"
                rel="noopener noreferrer"
              >
                Check availability →
              </a>
            )}
          </div>
        </div>
      )}
      {state === 'done' && result && <CourseCard r={result} showDates={showDates} ride={ride} />}
    </div>
  );
}
