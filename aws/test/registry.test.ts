import { describe, expect, it } from 'vitest';
import { REAL_ADAPTERS, adapterFor, parseLiveProviders } from '../lambda/src/registry';

describe('LIVE_PROVIDERS allowlist', () => {
  it('defaults to mock only', () => {
    expect(parseLiveProviders(undefined).size).toBe(0);
    expect(parseLiveProviders('').size).toBe(0);
    expect(adapterFor('chronogolf', parseLiveProviders(''), 'ok').source).toBe('mock');
  });

  it('enables only listed, known providers', () => {
    const live = parseLiveProviders(' Chronogolf, foreup ,nope,');
    expect([...live].sort()).toEqual(['chronogolf', 'foreup']);
    expect(adapterFor('chronogolf', live, 'ok')).toMatchObject({ source: 'live', adapter: REAL_ADAPTERS.chronogolf });
    expect(adapterFor('teeitup', live, 'ok').source).toBe('mock');
    expect(adapterFor('unknown-provider', live, 'ok').source).toBe('mock');
  });

  it('login-gated ForeUp courses fall back to the booking link (no logins on AWS)', async () => {
    const course = { provider_config: { courseId: 123, requiresAuth: true }, booking_url: 'https://book.example' };
    const r = await REAL_ADAPTERS.foreup.fetchTeeTimes(course as never, { date: '2026-12-10', players: 2, holes: 0 });
    expect(r).toEqual({ unavailable: true, bookingUrl: 'https://book.example' });
  });
});
