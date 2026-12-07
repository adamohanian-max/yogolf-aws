import type { Adapter, AdapterResult, Course, FetchParams, TeeTimeSlot } from '../../../lib/types';

/**
 * Demo control, read only by this adapter (via the `?mockMode=` query param):
 *   ok   - normal: deterministic tee times after a short simulated latency
 *   slow - sleeps past the 6 s provider timeout, so the call times out
 *   fail - throws immediately, like a provider returning an error
 * Real providers never see this value.
 */
export type MockMode = 'ok' | 'slow' | 'fail';

export function parseMockMode(raw: string | null | undefined): MockMode {
  return raw === 'slow' || raw === 'fail' ? raw : 'ok';
}

/** FNV-1a: tiny, stable string hash so the same course+date always yields the same times. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const SLOW_MS = 8000;

export function mockSlots(course: Course, params: FetchParams): TeeTimeSlot[] {
  const seed = hash(`${course.id}|${params.date}`);
  const count = 6 + (seed % 7); // 6-12 tee times
  const basePrice = 30 + (seed % 7) * 10; // $30-$90
  const slots: TeeTimeSlot[] = [];
  for (let i = 0; i < count; i++) {
    const minutes = 6 * 60 + ((seed >>> (i % 24)) % 11) * 60 + ((i * 17) % 6) * 10; // 06:00-16:50
    const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
    const mm = String(minutes % 60).padStart(2, '0');
    const holes: 9 | 18 = (seed + i) % 5 === 0 ? 9 : 18;
    const price = holes === 9 ? Math.round(basePrice * 0.6) : basePrice;
    slots.push({
      time: `${params.date}T${hh}:${mm}:00`,
      price,
      cartPrice: price + 20,
      spots: 1 + ((seed >>> i) % 4),
      holes,
      bookingUrl: course.booking_url,
    });
  }
  // Dedupe identical times, earliest first.
  return [...new Map(slots.map((s) => [s.time, s])).values()].sort((a, b) => a.time.localeCompare(b.time));
}

export function makeMockAdapter(mode: MockMode): Adapter {
  return {
    name: 'mock',
    async fetchTeeTimes(course: Course, params: FetchParams): Promise<AdapterResult> {
      if (mode === 'fail') throw new Error('mock provider failure (mockMode=fail)');
      if (mode === 'slow') await sleep(SLOW_MS);
      else await sleep(150 + (hash(course.id) % 250)); // 150-400 ms, like a real API
      return mockSlots(course, params);
    },
  };
}
