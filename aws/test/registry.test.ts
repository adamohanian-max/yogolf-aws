import { describe, expect, it } from 'vitest';
import { REAL_ADAPTERS, adapterFor, parseLiveProviders } from '../lambda/src/registry';

describe('LIVE_PROVIDERS allowlist', () => {
  it('defaults to every real provider (the working site)', () => {
    expect([...parseLiveProviders(undefined)].sort()).toEqual(Object.keys(REAL_ADAPTERS).sort());
    expect(parseLiveProviders('*').size).toBe(Object.keys(REAL_ADAPTERS).length);
    expect(adapterFor('chronogolf', parseLiveProviders(undefined), 'ok').source).toBe('live');
  });

  it('"none" (or empty) means mock only', () => {
    expect(parseLiveProviders('none').size).toBe(0);
    expect(parseLiveProviders('').size).toBe(0);
    expect(adapterFor('chronogolf', parseLiveProviders('none'), 'ok').source).toBe('mock');
  });

  it('demo outage: mockMode=fail|slow routes even live providers to the mock', () => {
    const live = parseLiveProviders('*');
    expect(adapterFor('chronogolf', live, 'fail').source).toBe('mock');
    expect(adapterFor('chronogolf', live, 'slow').source).toBe('mock');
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
