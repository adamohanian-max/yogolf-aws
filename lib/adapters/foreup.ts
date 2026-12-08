import { foreupLogin } from '../credentials';
import { makeForeupAdapter } from './foreup-core';

/**
 * ForeUp online booking API adapter. Implementation lives in ./foreup-core;
 * this module wires in the local credentials file for login-gated courses.
 */
export const foreupAdapter = makeForeupAdapter(foreupLogin);
