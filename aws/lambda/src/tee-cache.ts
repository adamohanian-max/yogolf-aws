import type { AdapterResult } from '../../../lib/types';
import { withTimeout } from '../../../lib/search-core';

/**
 * The tee-time cache policy, independent of DynamoDB so it can be unit tested
 * with an in-memory store.
 *
 *   fresh   stored copy younger than freshMs        -> serve it, no provider call
 *   live    no fresh copy, provider answered in time -> serve + write back
 *   stale   provider timed out / errored, but a stored copy exists
 *           -> serve the old copy with its age (stale-if-error)
 *   unavailable  provider failed and nothing is stored
 *
 * Freshness is decided here from fetchedAt. DynamoDB's TTL (expiresAt) only
 * garbage-collects; its deletion can lag by hours, so it is never trusted.
 */

export interface CacheItem {
  payload: AdapterResult;
  fetchedAt: number; // epoch ms when the provider returned this payload
}

export interface CacheStore {
  /** Fetch many keys at once; missing keys are simply absent from the map. */
  getMany(keys: string[]): Promise<Map<string, CacheItem>>;
  /** Write one entry; expiresAtSec is the DynamoDB TTL (epoch seconds). */
  put(key: string, item: CacheItem, expiresAtSec: number): Promise<void>;
}

export type Freshness = 'live' | 'cached' | 'stale' | 'unavailable';

export interface Lookup {
  key: string; // tt:{courseId}:{date}:{players}:{holes}
  provider: string; // metrics dimension
  call: () => Promise<AdapterResult>;
  /** Skip the freshness check (demo: mockMode=fail|slow on mock courses). */
  forceRefresh?: boolean;
  /** Real-provider calls spend the per-search budget; the mock does not. */
  spendsBudget?: boolean;
}

export interface LookupOutcome {
  key: string;
  freshness: Freshness;
  payload: AdapterResult | null;
  ageSeconds: number | null; // age of the data served, null when unavailable
  error?: string;
}

/** One record per lookup, consumed by the EMF metrics logger. */
export interface LookupEvent {
  provider: string;
  freshness: Freshness;
  called: boolean; // a provider call was attempted
  latencyMs: number | null; // provider call duration, when called
  timedOut: boolean;
}

export interface CachePolicy {
  store: CacheStore;
  now?: () => number;
  freshMs?: number; // default 2 min
  timeoutMs?: number; // default 6 s
  ttlSeconds?: number; // default 6 h
  budget?: { remaining: number }; // per-search live lookup cap
  onEvent?: (e: LookupEvent) => void;
  onWriteError?: (key: string, err: unknown) => void;
}

export const FRESH_MS = 120_000;
export const PROVIDER_TIMEOUT_MS = 6_000;
export const CACHE_TTL_SECONDS = 6 * 60 * 60;
const TIMEOUT_MESSAGE = 'adapter timeout'; // thrown by lib/search-core withTimeout

interface Resolved {
  now: () => number;
  freshMs: number;
  timeoutMs: number;
  ttlSeconds: number;
  emit: (e: LookupEvent) => void;
}

function settings(policy: CachePolicy): Resolved {
  return {
    now: policy.now ?? Date.now,
    freshMs: policy.freshMs ?? FRESH_MS,
    timeoutMs: policy.timeoutMs ?? PROVIDER_TIMEOUT_MS,
    ttlSeconds: policy.ttlSeconds ?? CACHE_TTL_SECONDS,
    emit: policy.onEvent ?? (() => {}),
  };
}

/** One batched read (BatchGetItem, 100 keys per call) for every key a search needs. */
export function prefetch(store: CacheStore, keys: string[]): Promise<Map<string, CacheItem>> {
  return store.getMany([...new Set(keys)]);
}

/**
 * Apply the cache policy to one lookup, given the stored copy (if any) from
 * prefetch(). Searches call this per course so results can stream as soon as
 * each course is ready.
 */
export async function resolveLookup(l: Lookup, copy: CacheItem | undefined, policy: CachePolicy): Promise<LookupOutcome> {
  const { now, freshMs, timeoutMs, ttlSeconds, emit } = settings(policy);
  const age = (item: CacheItem) => Math.max(0, Math.round((now() - item.fetchedAt) / 1000));

  // 4. Stale-if-error: serve the stored copy with its age, or report unavailable.
  const fallback = (error: string, latencyMs: number | null, timedOut: boolean): LookupOutcome => {
    const called = latencyMs !== null;
    if (copy) {
      emit({ provider: l.provider, freshness: 'stale', called, latencyMs, timedOut });
      return { key: l.key, freshness: 'stale', payload: copy.payload, ageSeconds: age(copy), error };
    }
    emit({ provider: l.provider, freshness: 'unavailable', called, latencyMs, timedOut });
    return { key: l.key, freshness: 'unavailable', payload: null, ageSeconds: null, error };
  };

  // 1. Fresh hit: no provider call at all.
  if (copy && !l.forceRefresh && now() - copy.fetchedAt < freshMs) {
    emit({ provider: l.provider, freshness: 'cached', called: false, latencyMs: null, timedOut: false });
    return { key: l.key, freshness: 'cached', payload: copy.payload, ageSeconds: age(copy) };
  }

  // 2. Budget exhausted: behave like a failed call (old copy or nothing).
  if (l.spendsBudget && policy.budget) {
    if (policy.budget.remaining <= 0) return fallback('live lookup budget exhausted', null, false);
    policy.budget.remaining--;
  }

  // 3. Ask the provider, bounded by the timeout.
  const started = now();
  try {
    const payload = await withTimeout(l.call(), timeoutMs);
    const fetchedAt = now();
    try {
      await policy.store.put(l.key, { payload, fetchedAt }, Math.floor(fetchedAt / 1000) + ttlSeconds);
    } catch (err) {
      // A failed cache write must not fail the search; the user still gets live data.
      policy.onWriteError?.(l.key, err);
    }
    emit({ provider: l.provider, freshness: 'live', called: true, latencyMs: fetchedAt - started, timedOut: false });
    return { key: l.key, freshness: 'live', payload, ageSeconds: 0 };
  } catch (err) {
    const timedOut = err instanceof Error && err.message === TIMEOUT_MESSAGE;
    return fallback(String(err instanceof Error ? err.message : err), now() - started, timedOut);
  }
}

/** Resolve many lookups: one batched read, then the policy per lookup. */
export async function resolveLookups(lookups: Lookup[], policy: CachePolicy): Promise<LookupOutcome[]> {
  const stored = await prefetch(policy.store, lookups.map((l) => l.key));
  return Promise.all(lookups.map((l) => resolveLookup(l, stored.get(l.key), policy)));
}

/** In-process store for local runs and tests (no AWS needed). */
export class MemoryStore implements CacheStore {
  readonly items = new Map<string, CacheItem & { expiresAt: number }>();
  async getMany(keys: string[]) {
    const out = new Map<string, CacheItem>();
    for (const k of keys) {
      const it = this.items.get(k);
      if (it) out.set(k, { payload: it.payload, fetchedAt: it.fetchedAt });
    }
    return out;
  }
  async put(key: string, item: CacheItem, expiresAtSec: number) {
    this.items.set(key, { ...item, expiresAt: expiresAtSec });
  }
}
