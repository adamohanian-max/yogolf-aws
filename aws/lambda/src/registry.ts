import type { Adapter } from '../../../lib/types';
// Individual adapter modules, NOT lib/adapters/index.ts: the index imports
// ./foreup, which wires in lib/credentials.ts (a local logins file reader).
// The Lambda builds ForeUp from the factory with no logins instead.
import { makeForeupAdapter } from '../../../lib/adapters/foreup-core';
import { chronogolfAdapter } from '../../../lib/adapters/chronogolf';
import { teeitupAdapter } from '../../../lib/adapters/teeitup';
import { cpsAdapter } from '../../../lib/adapters/cps';
import { clubcaddieAdapter } from '../../../lib/adapters/clubcaddie';
import { teesnapAdapter } from '../../../lib/adapters/teesnap';
import { teequestAdapter } from '../../../lib/adapters/teequest';
import { webtracAdapter } from '../../../lib/adapters/webtrac';
import { golfrevAdapter } from '../../../lib/adapters/golfrev';
import { teeonAdapter } from '../../../lib/adapters/teeon';
import { quick18Adapter } from '../../../lib/adapters/quick18';
import { eagleclubAdapter } from '../../../lib/adapters/eagleclub';
import { golfnowAdapter } from '../../../lib/adapters/golfnow';
import { easyteegolfAdapter } from '../../../lib/adapters/easyteegolf';
import { makeMockAdapter, type MockMode } from './mock-adapter';

/** Real provider adapters available to the Lambda (login-gated ForeUp courses -> booking link). */
export const REAL_ADAPTERS: Record<string, Adapter> = {
  foreup: makeForeupAdapter(() => null),
  chronogolf: chronogolfAdapter,
  teeitup: teeitupAdapter,
  cps: cpsAdapter,
  clubcaddie: clubcaddieAdapter,
  teesnap: teesnapAdapter,
  teequest: teequestAdapter,
  webtrac: webtracAdapter,
  golfrev: golfrevAdapter,
  teeon: teeonAdapter,
  quick18: quick18Adapter,
  eagleclub: eagleclubAdapter,
  golfnow: golfnowAdapter,
  easyteegolf: easyteegolfAdapter,
};

/**
 * LIVE_PROVIDERS allowlist: unset or "*" = every real adapter (the default:
 * this is the working site); "chronogolf,foreup" = just those; "none" = mock only.
 */
export function parseLiveProviders(raw: string | undefined): Set<string> {
  const v = (raw ?? '*').trim().toLowerCase();
  if (v === '*' || v === 'all') return new Set(Object.keys(REAL_ADAPTERS));
  return new Set(
    (raw ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s && s in REAL_ADAPTERS)
  );
}

export interface AdapterChoice {
  adapter: Adapter;
  source: 'mock' | 'live';
}

/**
 * A provider uses its real adapter if it is on the LIVE_PROVIDERS allowlist;
 * everything else (including unknown providers) gets the mock. The demo
 * control `mockMode=slow|fail` sends the request to the failing/slow mock
 * instead, simulating a provider outage over real cached data.
 */
export function adapterFor(provider: string, live: Set<string>, mockMode: MockMode): AdapterChoice {
  const real = REAL_ADAPTERS[provider];
  if (real && live.has(provider) && mockMode === 'ok') return { adapter: real, source: 'live' };
  return { adapter: makeMockAdapter(mockMode), source: 'mock' };
}
