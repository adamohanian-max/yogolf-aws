import { describe, expect, it, vi } from 'vitest';
import type { AdapterResult, TeeTimeSlot } from '../../lib/types';
import { MemoryStore, resolveLookups, type Lookup, type LookupEvent } from '../lambda/src/tee-cache';

const NOW = Date.parse('2026-12-09T15:00:00Z');
const KEY = 'tt:ma-test-course:2026-12-10:2:0';
const SLOTS: TeeTimeSlot[] = [
  { time: '2026-12-10T08:00:00', price: 45, cartPrice: 65, spots: 4, holes: 18, bookingUrl: 'https://example.test/book' },
];
const OLD_SLOTS: TeeTimeSlot[] = [{ ...SLOTS[0], time: '2026-12-10T07:00:00', price: 40 }];

const never = () => new Promise<AdapterResult>(() => {}); // provider that hangs forever

function lookup(call: Lookup['call'], extra: Partial<Lookup> = {}): Lookup {
  return { key: KEY, provider: 'mock', call, ...extra };
}

async function storeWith(ageMs: number, payload: AdapterResult = OLD_SLOTS) {
  const store = new MemoryStore();
  await store.put(KEY, { payload, fetchedAt: NOW - ageMs }, 0);
  return store;
}

describe('tee-time cache policy', () => {
  it('fresh hit: serves the stored copy without calling the provider', async () => {
    const store = await storeWith(30_000); // 30 s old, inside the 2 min window
    const call = vi.fn(async () => SLOTS);
    const events: LookupEvent[] = [];

    const [out] = await resolveLookups([lookup(call)], { store, now: () => NOW, onEvent: (e) => events.push(e) });

    expect(call).not.toHaveBeenCalled();
    expect(out).toMatchObject({ freshness: 'cached', payload: OLD_SLOTS, ageSeconds: 30 });
    expect(events).toEqual([{ provider: 'mock', freshness: 'cached', called: false, latencyMs: null, timedOut: false }]);
  });

  it('miss then write: calls the provider and stores the result with fetchedAt and a TTL', async () => {
    const store = new MemoryStore();
    const call = vi.fn(async () => SLOTS);

    const [out] = await resolveLookups([lookup(call)], { store, now: () => NOW, ttlSeconds: 6 * 3600 });

    expect(call).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ freshness: 'live', payload: SLOTS, ageSeconds: 0 });
    expect(store.items.get(KEY)).toEqual({ payload: SLOTS, fetchedAt: NOW, expiresAt: NOW / 1000 + 6 * 3600 });
  });

  it('expired copy is refreshed: older than 2 min means a new provider call', async () => {
    const store = await storeWith(121_000);
    const call = vi.fn(async () => SLOTS);
    const [out] = await resolveLookups([lookup(call)], { store, now: () => NOW });
    expect(call).toHaveBeenCalledTimes(1);
    expect(out.freshness).toBe('live');
  });

  it('timeout with a stored copy: serves it flagged stale with its age', async () => {
    const store = await storeWith(10 * 60_000); // 10 min old, past fresh window
    const events: LookupEvent[] = [];

    const [out] = await resolveLookups([lookup(never)], { store, now: () => NOW, timeoutMs: 20, onEvent: (e) => events.push(e) });

    expect(out).toMatchObject({ freshness: 'stale', payload: OLD_SLOTS, ageSeconds: 600, error: 'adapter timeout' });
    expect(events[0]).toMatchObject({ freshness: 'stale', called: true, timedOut: true });
    expect(store.items.get(KEY)?.payload).toEqual(OLD_SLOTS); // nothing overwritten
  });

  it('timeout with no stored copy: course is unavailable', async () => {
    const store = new MemoryStore();
    const [out] = await resolveLookups([lookup(never)], { store, now: () => NOW, timeoutMs: 20 });
    expect(out).toMatchObject({ freshness: 'unavailable', payload: null, ageSeconds: null, error: 'adapter timeout' });
    expect(store.items.size).toBe(0);
  });

  it('provider error with a stored copy: stale-if-error, not counted as a timeout', async () => {
    const store = await storeWith(5 * 60_000);
    const events: LookupEvent[] = [];
    const [out] = await resolveLookups(
      [lookup(async () => { throw new Error('HTTP 503'); })],
      { store, now: () => NOW, onEvent: (e) => events.push(e) }
    );
    expect(out).toMatchObject({ freshness: 'stale', ageSeconds: 300, error: 'HTTP 503' });
    expect(events[0].timedOut).toBe(false);
  });

  it('forceRefresh (demo mockMode) bypasses a fresh copy, then falls back to it on failure', async () => {
    const store = await storeWith(10_000); // fresh
    const call = vi.fn(async (): Promise<AdapterResult> => { throw new Error('mock provider failure'); });
    const [out] = await resolveLookups([lookup(call, { forceRefresh: true })], { store, now: () => NOW });
    expect(call).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ freshness: 'stale', ageSeconds: 10 });
  });

  it('live lookup budget: calls past the cap are not made', async () => {
    const store = new MemoryStore();
    const call = vi.fn(async () => SLOTS);
    const lookups = ['a', 'b', 'c'].map((k) => ({ ...lookup(call, { spendsBudget: true }), key: k }));
    const outs = await resolveLookups(lookups, { store, now: () => NOW, budget: { remaining: 2 } });
    expect(call).toHaveBeenCalledTimes(2);
    expect(outs.map((o) => o.freshness).sort()).toEqual(['live', 'live', 'unavailable']);
  });

  it('a failed cache write still returns the live result', async () => {
    const store = new MemoryStore();
    store.put = async () => { throw new Error('ProvisionedThroughputExceededException'); };
    const onWriteError = vi.fn();
    const [out] = await resolveLookups([lookup(async () => SLOTS)], { store, now: () => NOW, onWriteError });
    expect(out.freshness).toBe('live');
    expect(onWriteError).toHaveBeenCalledOnce();
  });
});
