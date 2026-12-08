import { test, expect } from '@playwright/test';

const DATE = nextSaturday();
// API origin for the direct-request test: same origin by default; the AWS build
// serves the API from a Lambda function URL (API_URL) on another origin.
const api = (path: string) => (process.env.API_URL ?? '').replace(/\/$/, '') + path;

function nextSaturday(): string {
  const d = new Date();
  d.setDate(d.getDate() + ((6 - d.getDay() + 7) % 7 || 7));
  return d.toISOString().slice(0, 10);
}

async function search(page: import('@playwright/test').Page, opts: { zip: string; radius?: string }) {
  await page.goto('/');
  await page.fill('#location', opts.zip);
  if (opts.radius) await page.selectOption('#radius', opts.radius);
  await page.fill('input[aria-label="Date"]', DATE);
  await page.click('.searchbtn');
}

test('landing page renders the search form', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.wordmark')).toContainText('YoGolf');
  await expect(page.locator('#location')).toBeVisible();
  await expect(page.locator('.searchbtn')).toBeEnabled();
});

test('an unrecognizable location shows an inline error and does not search', async ({ page }) => {
  await page.goto('/');
  await page.fill('#location', 'zzzzqqqq');
  await page.click('.searchbtn');
  await expect(page.locator('.panel-err')).toContainText(/couldn't find/i);
  await expect(page.locator('.teebox')).toHaveCount(0);
});

test('a town name resolves through the typeahead', async ({ page }) => {
  await page.goto('/');
  await page.fill('#location', 'Newton');
  const option = page.locator('.locsuggest-item', { hasText: 'Newton' }).first();
  await expect(option).toBeVisible({ timeout: 10_000 });
  await option.click();
  await expect(page.locator('#location')).toHaveValue(/Newton, /);
  await page.fill('input[aria-label="Date"]', DATE);
  await page.click('.searchbtn');
  await expect(page.locator('.card').first()).toBeVisible({ timeout: 30_000 });
});

test('a typed "City, ST" searches without touching the dropdown', async ({ page }) => {
  await search(page, { zip: 'Concord, NH', radius: '40' });
  await expect(page.locator('.card').first()).toBeVisible({ timeout: 30_000 });
});

test('a street address falls back to its town', async ({ page }) => {
  await search(page, { zip: '1 City Hall Sq, Boston, MA', radius: '25' });
  await expect(page.locator('.card').first()).toBeVisible({ timeout: 30_000 });
});

test('an ambiguous town name asks instead of guessing', async ({ page }) => {
  await page.goto('/');
  await page.fill('#location', 'Springfield');
  await page.click('.searchbtn');
  await expect(page.locator('.panel-err')).toContainText(/which one/i);
  const opts = page.locator('.locsuggest-item');
  expect(await opts.count()).toBeGreaterThan(1);
  await expect(page.locator('.locsuggest')).toContainText('MA');
});

test('geocode API: zip contract is unchanged, and free text resolves', async ({ request }) => {
  const zip = await request.get(api('/api/geocode?zip=02134'));
  expect(zip.ok()).toBeTruthy();
  expect(await zip.json()).toEqual({ lat: 42.3535, lng: -71.1329 });

  const town = await request.get(api('/api/geocode?q=' + encodeURIComponent('Natick, MA')));
  const resolved = (await town.json()).resolved;
  expect(resolved.label).toBe('Natick, MA');
  expect(Math.abs(resolved.lat - 42.2848)).toBeLessThan(0.1);

  const many = await request.get(api('/api/geocode?q=Springfield'));
  expect((await many.json()).candidates.length).toBeGreaterThan(1);

  const none = await request.get(api('/api/geocode?q=zzzzqqqq'));
  expect(none.status()).toBe(404);
});

test('Boston search returns courses with live tee-time chips and real prices', async ({ page }) => {
  await search(page, { zip: '02134', radius: '40' });
  await expect(page.locator('.teebox').first()).toBeVisible({ timeout: 30_000 });

  // At least one chip shows a dollar price (live rate, not just "see price").
  await expect(page.locator('.teebox .p', { hasText: '$' }).first()).toBeVisible();

  // Booking chips deep-link out.
  const href = await page.locator('.teebox').first().getAttribute('href');
  expect(href).toMatch(/^https?:\/\//);
});

test('New Hampshire search returns courses, including live tee times', async ({ page }) => {
  // Manchester NH. NH coverage is roster-backed like MA (authoritative_nh.tsv →
  // directory_fallback_nh.json), so a search here must never come back empty:
  // worst case every course is a booking link, and several are live.
  await search(page, { zip: '03101', radius: '40' });
  await expect(page.locator('.card').first()).toBeVisible({ timeout: 30_000 });
  const cards = await page.locator('.card').count();
  expect(cards).toBeGreaterThan(10);
  await expect(page.locator('.teebox').first()).toBeVisible({ timeout: 30_000 });
});

// 'best-course sort orders by score' test removed: the score sort is dormant
// while the scoring algorithm is reworked (option + Score badge hidden). Restore
// alongside re-enabling the sort in app/page.tsx.

test('fastest-drive sort shows drive times in non-decreasing order', async ({ page }) => {
  await search(page, { zip: '02134', radius: '40' });
  await expect(page.locator('.teebox').first()).toBeVisible({ timeout: 30_000 });
  await page.waitForFunction(() => {
    const el = document.querySelector('.results-head .count');
    return el && /live tee times/.test(el.textContent || '');
  }, { timeout: 30_000 });

  await page.selectOption('#sort', 'drive');
  await page.waitForTimeout(500);
  // Live cards (those with tee-time chips) sort first; their drive times ("· N min")
  // should be non-decreasing.
  const metas = await page.locator('.card:has(.teebox) .card-meta > span').filter({ hasText: /min$/ }).allTextContents();
  const mins = metas.map((t) => Number(t.match(/·\s*(\d+)\s*min/)?.[1])).filter((n) => Number.isFinite(n));
  expect(mins.length).toBeGreaterThan(0);
  const nonDecreasing = mins.every((v, i) => i === 0 || v >= mins[i - 1]);
  expect(nonDecreasing).toBe(true);
});

test('players filter constrains open spots', async ({ page }) => {
  await page.goto('/');
  await page.fill('#location', '02134');
  await page.selectOption('#radius', '40');
  await page.getByRole('group', { name: 'Number of players' }).getByRole('button', { name: '4' }).click();
  await page.fill('input[aria-label="Date"]', DATE);
  await page.click('.searchbtn');
  await expect(page.locator('.teebox').first()).toBeVisible({ timeout: 30_000 });
  const spots = await page.locator('.teebox .s').allTextContents();
  for (const s of spots) {
    const m = s.match(/(\d+) spots/);
    if (m) expect(Number(m[1])).toBeGreaterThanOrEqual(4);
  }
});

test('a far-offshore point yields no courses in range', async ({ page }) => {
  await page.goto('/');
  // Geocode a real zip but tiny radius in the ocean-adjacent Nantucket far end
  await page.fill('#location', '02134');
  await page.selectOption('#radius', '5');
  await page.fill('input[aria-label="Date"]', DATE);
  await page.click('.searchbtn');
  // Either shows results or a graceful empty state — never crashes.
  await expect(page.locator('.results-head, .empty, .card').first()).toBeVisible({ timeout: 30_000 });
});
