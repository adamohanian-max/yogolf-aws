/**
 * Where the browser sends API calls.
 *
 * On Vercel / `next dev` the API lives on the same origin, so paths stay
 * relative. In the AWS build the page is static files on S3 and the API is a
 * Lambda function URL on another origin; the deploy writes that URL into
 * /config.json next to the page. We fetch it once and prefix every call.
 */
let basePromise: Promise<string> | null = null;

function apiBase(): Promise<string> {
  if (!basePromise) {
    basePromise = fetch('/config.json', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((c: { apiUrl?: string } | null) => (c?.apiUrl ? c.apiUrl.replace(/\/$/, '') : ''))
      .catch(() => '');
  }
  return basePromise;
}

/**
 * Demo control for the AWS build: `?mockMode=fail` (or `slow`) on the page URL
 * is forwarded to search and course lookups, which then simulate a provider
 * outage and serve cached results marked stale. Ignored everywhere else.
 */
function withDemoParams(path: string): string {
  if (typeof window === 'undefined' || !/^\/api\/(search|course)\?/.test(path)) return path;
  const mode = new URLSearchParams(window.location.search).get('mockMode');
  return mode === 'fail' || mode === 'slow' ? `${path}&mockMode=${mode}` : path;
}

/** fetch() for an `/api/...` path, routed to wherever the API is deployed. */
export async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetch((await apiBase()) + withDemoParams(path), init);
}
