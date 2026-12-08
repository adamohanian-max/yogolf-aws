# YoGolf on AWS

The full YoGolf tee-time website running on AWS, built with the AWS CDK (TypeScript). One
command deploys it and one command removes it.

- **Website:** the real Next.js UI (town/address/ZIP search with typeahead, course-name
  search, streaming results, drive times, filters, course refresh) is exported as static
  files and served from **S3**.
- **API:** the site's five API routes are ported to one **Lambda** behind a function URL.
- **Cache:** tee times are cached in **DynamoDB**, shared by every Lambda instance, with
  stale-if-error.
- **Monitoring:** **CloudWatch** logs, metrics, a dashboard and an alarm.
- **Shared code:** the search, filtering, geocoding and provider-adapter code is shared
  with the Vercel app (`../lib`).

```
aws/
  bin/app.ts              CDK app entry: builds the website, then the stack (YoGolfAws, us-east-2)
  lib/yogolf-stack.ts     every AWS resource
  lambda/src/             API Lambda: handler (streaming), api (5 routes), resolve, cache policy,
                          DynamoDB store, adapter registry, mock, metrics
  lambda/data/            courses.json (1,670 courses), places.json (41,882 places), zips.json
  site-placeholder/       page deployed when synthesizing without building the site (CI)
  scripts/                build-catalog.ts, local-site.ts, smoke.sh, verify-clean.sh
  test/                   vitest unit, API and stack assertion tests
```

## Architecture

```mermaid
flowchart LR
  user([Browser]) -->|HTML, JS, CSS,<br/>config.json| s3[(S3 static website<br/>Next.js export)]
  user -->|/api/search · course · courses<br/>· geocode · places<br/>CORS: site origin only| url[Lambda function URL<br/>HTTPS, response streaming]
  url --> fn[API Lambda<br/>Node 22, 1024 MB, 60 s]
  fn -->|BatchGetItem / PutItem| ddb[(DynamoDB TeeTimeCache<br/>on-demand, TTL expiresAt)]
  fn -->|6 s timeout per call| prov{{Booking-platform APIs<br/>TeeItUp, ForeUp, Chronogolf, ...}}
  fn -->|drive times| osrm{{OSRM public router}}
  fn -->|stdout: logs + EMF metric lines| logs[CloudWatch Logs<br/>1-week retention]
  logs -->|EMF extraction| cw[CloudWatch metrics<br/>namespace YoGolf]
  cw --> dash[Dashboard]
  cw --> alarm[Timeout-rate alarm]
  deploy[[BucketDeployment<br/>CDK helper Lambda]] -->|uploads site + config.json with ApiUrl| s3
```

| Piece | What it does | Why this choice |
|---|---|---|
| **Website on S3** | `next build` with `output: 'export'` turns the real UI into static files (`../out`). The page reads `config.json`, which the deploy writes with the function URL, and sends every `/api/...` call there (`lib/api-base.ts`). | The UI is fully client-side, so it needs no server. Static hosting is cheap and nothing is hardcoded. |
| **API Lambda** (`lambda/src/api.ts`) | The website's 5 routes with the same paths, parameters, JSON and status codes, so the UI works unchanged. `/api/search` streams NDJSON course by course, like the Vercel route. | One stateless function, pay per request, deploys in seconds. Bundled by esbuild (≈ 3.9 MB with the data tables). |
| **Function URL** (`RESPONSE_STREAM`) | Public HTTPS endpoint. CORS allows only the site's origin, GET only. | Simplest way to expose one function, and it supports response streaming. No API Gateway needed. |
| **Course catalog** (`lambda/data/courses.json`) | 1,670 public courses. Radius search = bounding box, then exact haversine distance. Course-name search ports the SQL `LIKE` query. | The Vercel app's SQLite uses a native module that can't be bundled. The catalog is read-only and small. |
| **Geocoder** (`lib/geo-core.ts` + `places.json`, `zips.json`) | The same resolver code as the website (town, "City, ST", street address, ZIP, state; ambiguity handling; typeahead) over a JSON copy of the 41,882-row places table. | Checked identical to the SQLite version: the 34 fixtures in `scripts/verify_geocode.ts --json`, plus 3,011 random queries with 0 differences. |
| **DynamoDB table** `TeeTimeCache` | Shared tee-time cache. Partition key `pk` = `tt:{courseId}:{date}:{players}:{holes}`. Attributes: `payload` (JSON), `fetchedAt` (ms), `expiresAt` (TTL, s). | Every Lambda instance shares one cache. On-demand billing costs nothing while idle. |
| **Cache policy** (`lambda/src/tee-cache.ts`) | Fresh (< 2 min): serve without calling the provider. Otherwise call the provider with a 6 s timeout and write the result with a 6 h TTL. On timeout or error: serve the stored copy flagged **stale** with its age. Only with no stored copy is a course unavailable. | Stale-if-error keeps results on screen when a provider is slow or down. Freshness is checked in code from `fetchedAt`; DynamoDB TTL deletion can lag, so TTL is only cleanup. |
| **DynamoDB store** (`lambda/src/dynamo-store.ts`) | One `BatchGetItem` pass per search, in chunks of 100 keys (the API limit). Retries `UnprocessedKeys` with exponential backoff (5 attempts). One `PutItem` per refreshed entry. | One round trip per 100 lookups, then each course streams as soon as its dates resolve. |
| **Providers** (`lambda/src/registry.ts`) | All real booking-platform adapters from `../lib/adapters` by default. Max 24 provider calls in flight per instance, 6 per provider, and at most 420 per search (60 courses × 7 dates, the same fan-out as the website). | ForeUp is built without logins, so the local credentials reader is never bundled (a test enforces this). |
| **Outage demo** (`?mockMode=fail\|slow`) | Add it to the page URL. That search goes to a failing or slow mock instead of the providers, so the cached **real** results are served marked **Stale** with their age. | Shows stale-if-error live without breaking a real provider. |
| **CloudWatch** | Explicit log group (1-week retention). EMF metrics per lookup: `LatencyMs`, `Timeout`, `CacheHit`, `StaleServed`, dimension `Provider`. Dashboard, plus an alarm on the timeout rate. | EMF turns log lines into metrics with no extra API calls or permissions. |

### What a search does

1. Parse and bound the query with the website's own parser (`lib/criteria.ts`): radius 1–100 mi, up to 7 dates, 1–4 players. Bad input gets HTTP 400.
2. Stream a `meta` line, then every course beyond the nearest 60 as a booking-link listing (up to 300 in total).
3. Read every cache key for the nearest 60 courses from DynamoDB in batches of 100.
4. Resolve each course's dates: serve fresh copies, call providers for the rest (6 s timeout), write successes back, fall back to stale copies on failure. Stream each course as soon as it's done. Courses carry `freshness`, `checkedAgeSeconds` and `source`, and the UI shows them as **Live**, **Cached · 40s ago** or **Stale · 5 min ago**.
5. Stream a `drive` line with OSRM drive times (fetched in parallel), then `done`.

## Prerequisites

- **Node.js 22** and npm. Run `npm ci` in the repo root (to build the website) and in `aws/`.
- **AWS CLI v2**, signed in to your **personal** account under the CLI profile `personal`.
  - `cdk.json` sets `"profile": "personal"` and the scripts default to it, so nothing can land in another account (for example a shared class account) by accident.
  - Sign in with your normal console login in the browser. No access keys are stored in this repo:
  ```bash
  aws login --profile personal --region us-east-2
  aws sts get-caller-identity --profile personal   # confirm it's your personal account ID
  ```
- **CDK bootstrap in us-east-2**, done once per account and region:
  `npx cdk bootstrap aws://$(aws sts get-caller-identity --profile personal --query Account --output text)/us-east-2`
- **S3 public access.** The site bucket needs a public-read bucket policy. If your account-level Block Public Access blocks bucket policies, the deploy fails on `SiteBucketPolicy`. Fix it with one command:
  ```bash
  aws s3control put-public-access-block --profile personal --account-id $(aws sts get-caller-identity --profile personal --query Account --output text) --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=false,RestrictPublicBuckets=false
  ```
  This keeps ACLs blocked account-wide and only allows bucket policies to grant public read. Check first with `aws s3control get-public-access-block --profile personal --account-id <id>`; a `NoSuchPublicAccessBlockConfiguration` error means nothing is blocked.
- **Region.** The stack is pinned to **us-east-2** in `bin/app.ts`.
  - The personal account is an AWS "new experience" free-plan project. An organization service control policy denies Lambda, DynamoDB and CloudFormation outside its assigned Region (us-east-2), so us-east-1 is not an option there.
  - The scripts pass `--region us-east-2` explicitly and print the profile and account they are using.

## Deploy and destroy

```bash
cd aws
npx cdk deploy --require-approval never  # builds the website, then deploys; measured 116 s from scratch
./scripts/smoke.sh                       # 17 checks: site, streaming search, cache, outage, every route, CORS
npx cdk destroy --force                  # measured 40 s; removes everything the stack created
./scripts/verify-clean.sh                # confirms nothing from YoGolfAws is left
```

`--require-approval never` skips the IAM-changes prompt and `--force` skips the destroy prompt, so neither stalls a live demo. Drop them to review changes interactively.

Optional deploy-time settings (CDK context, no code changes):

```bash
npx cdk deploy -c liveProviders=none              # mock only (no calls to booking sites)
npx cdk deploy -c liveProviders=chronogolf,foreup # just these providers live
npx cdk deploy -c maxLiveLookups=60               # lower the per-search cap on real-provider calls (default 420)
```

Run the AWS version locally, with an in-memory cache instead of DynamoDB:

```bash
npm run build:static          # repo root: website -> out/
cd aws && npm run local       # http://localhost:8787 (site + the Lambda's API router)
```

Regenerate data, only when the main app's seed files change:

```bash
npm run catalog   # from aws/: rebuilds ../data/courses.db the existing way, writes lambda/data/*.json
```

### What `cdk destroy` removes

Every stateful resource has `RemovalPolicy.DESTROY` (enforced by `test/stack.test.ts`):

- **Everything:** the DynamoDB table, the log groups, the S3 bucket, the dashboard, the alarm, the Lambda functions and the IAM roles.
- **The site bucket** has `autoDeleteObjects: true`: a CDK helper Lambda empties it right before CloudFormation deletes it.
  - BucketDeployment's `retainOnDelete: false` does not do this for a bucket in the same stack.
  - An early dry run left the bucket behind, which is why the stack tests now check the delete path, not just the property.
- **Every Lambda logs to a log group the stack owns.** The API Lambda and the BucketDeployment helper do this via `logGroup`. The auto-delete helper uses a group named `/aws/lambda/<its function>`, which it waits for before running and which is deleted after its last run.
- **Late log delivery.** Lambda ships log lines asynchronously, so a line arriving after its group was deleted would recreate the group; an earlier dry run showed exactly that.
  - The API role was never granted `logs:CreateLogGroup`.
  - Both CDK helper roles get an explicit `Deny` on it, so late lines are dropped instead.

Only the CDK bootstrap stack (`CDKToolkit`) and its asset bucket remain. `verify-clean.sh` checks stacks, tables, log groups, buckets, dashboards and alarms with a `YoGolfAws` prefix. It lists resources from other projects in the account without flagging them.

## Security

### API Lambda role (`SearchRole`)

The role has no AWS managed policies, in particular not `AWSLambdaBasicExecutionRole`, which allows log writes to every log group in the account. It has two inline statements:

| Sid | Actions | Resource | Why |
|---|---|---|---|
| `TeeTimeCacheAccess` | `dynamodb:GetItem`, `dynamodb:BatchGetItem`, `dynamodb:PutItem` | this table's ARN only | Read cached tee times in batches and write refreshed ones. No `Scan`, `Query`, `DeleteItem`, `UpdateItem` or table management. |
| `OwnLogGroupWrites` | `logs:CreateLogStream`, `logs:PutLogEvents` | `arn:aws:logs:us-east-2:<acct>:log-group:<this group>` and `…:<this group>:log-stream:*` | Write its own logs. No `CreateLogGroup`: the stack creates the group. The only wildcard is the stream name, which Lambda generates at runtime, scoped inside this one group. |

- **Metrics need no extra permission.** EMF lines are ordinary log events that CloudWatch Logs converts to metrics.
- **Outbound calls need no IAM permission either.** Calls to booking platforms and OSRM are plain HTTPS from a Lambda outside any VPC.
- **Tests** assert the exact actions, no `"*"` resources and no managed policies.

**CDK-generated helper roles.** `BucketDeployment` (uploads the site) and `autoDeleteObjects` (empties the bucket on destroy) each create a helper Lambda that runs only during deploy and destroy.
- CDK gives them `AWSLambdaBasicExecutionRole` plus S3 access to the site bucket, and for the deployment helper the CDK asset bucket.
- The stack adds an explicit `Deny logs:CreateLogGroup` to both.
- They are CDK-managed and never handle user requests.

### The public function URL and how it is limited

The function URL uses `AuthType NONE`, as the website's API is public too: anyone with the URL can call it while the stack is up. Limits:

- **Per-search provider budget.** At most `MAX_LIVE_LOOKUPS` (420) real-provider calls per search, and at most 24 in flight (6 per provider) per instance. Cache hits don't count. Repeat searches within 2 minutes cause no provider calls at all.
- **Bounded input.** Radius ≤ 100 mi, ≤ 7 dates, ≤ 4 players, ≤ 300 courses listed, ≤ 60 resolved. Invalid input returns 400 before any work.
- **Bounded cost per request.** 60 s timeout, 1024 MB, provider calls capped at 6 s each.
- **CORS** allows only the site origin, GET only. CORS stops other websites from using the API from a browser; it is not authentication (curl ignores it).
- **No secrets.** The bundle holds no credentials and no credentials-reading code (`test/bundle.test.ts`). Login-gated ForeUp courses show their booking link instead. Vercel Analytics and AdSense are left out of the AWS build.
- **Short-lived.** The stack exists for the demo and is destroyed afterwards.

Not done, deliberately:
- **Reserved concurrency.** This account's total concurrency quota is 10, and Lambda refuses a reservation that leaves fewer than 10 unreserved, so it would fail the deploy.
- **CloudFront + WAF.** In a production account, reserved concurrency plus CloudFront with AWS WAF rate limiting in front of the URL would be the next step. Not added: outside this project's service list.

**HTTP-only site.** The S3 website endpoint serves plain HTTP. Public read is granted by a bucket policy (`s3:GetObject` on this bucket's objects), and ACLs stay blocked. The API itself is HTTPS. Serving the page over HTTPS would need CloudFront.

## Scalability

- **Stateless compute.** Each Lambda instance serves one request at a time. Lambda adds instances as traffic grows, up to 1,000 more concurrent executions every 10 seconds per function, within the account's concurrency quota. The data tables are read-only and loaded per instance, so instances never coordinate.
- **Shared cache.** All instances read and write the same DynamoDB table, so a tee time fetched by one instance is a cache hit for all others for 2 minutes. More traffic for the same area means a higher hit rate, not more provider calls.
- **On-demand table.** No capacity planning: DynamoDB on-demand serves up to double the previous traffic peak right away and adapts beyond that.
- **Static site.** S3 serves the website with no compute at all.

**Under 10x load:**

- Lambda scales out horizontally. A cached search takes about 1–2 s end to end; a search with provider calls takes 2–5 s, dominated by the booking platforms.
- Popular searches become mostly cache hits. Provider calls grow with the number of distinct course/date/players/holes combinations searched per 2-minute window, not with request count.
- DynamoDB on-demand absorbs the read/write increase. A sudden jump far beyond double the previous peak can briefly throttle; the store retries unprocessed batch keys, and a failed write never fails a search.

**Limits:**

- **This account's concurrency quota is 10.** A search holds one Lambda execution for about 1–5 s (up to the 6 s provider timeout), so about 10 searches can run at the same moment. More get HTTP 429 until a slot frees. A quota increase is the fix in a real deployment.
- **Provider rate limits are the real ceiling.** The 24/6 in-flight caps are per instance, so many instances can multiply load on one platform.
  - When a platform throttles, the stale path keeps serving stored results and the timeout alarm fires.
  - A per-provider circuit breaker or a shared rate limiter would be the next step.
- **Some platforms treat cloud IPs differently.** In the dry run GolfRev (1 course) returned 403 to AWS but not to a home connection. CPS and TeeSnap failed from both, which is an adapter issue shared with the Vercel site.
- **Thundering herd.** When a popular entry goes stale, several instances may refresh it at once; there is no cross-instance request coalescing.
- **Data in the bundle.** Fine at 1,670 courses and 41,882 places (≈ 3.9 MB). At much larger sizes these would move to DynamoDB (geohash index) or S3.

## Cost

Approximate us-east-2 list prices; check the AWS pricing pages before relying on them. Nothing in the stack bills by the hour except the dashboard and alarm, which bill per month, prorated.

| Service | Pricing basis | Demo (≈ 1 hour, a few hundred searches) |
|---|---|---|
| Lambda (arm64, 1 GB) | per request + per GB-second; large monthly free tier | ~$0 (inside free tier) |
| DynamoDB on-demand | per read/write request unit + storage | well under $0.01 |
| S3 | storage + requests (site ≈ 2 MB) | ~$0 |
| CloudWatch Logs | ingestion per GB, storage per GB-month (1-week retention) | ~$0 (a few MB) |
| CloudWatch metrics (EMF) | per custom metric per month, prorated hourly; free tier covers the first 10 | 4 metrics × (providers + 1 total) ≈ 60 metrics → cents for an hour |
| Dashboard / alarm | per dashboard / per alarm metric per month; first 3 dashboards and 10 alarms free | ~$0 |

Estimated total for a deploy, demo and destroy: **under $0.10**. Left running and idle, there are no request charges; metric, dashboard and alarm charges come to a few dollars per month at most. Destroying the stack stops all of it.

## 10-minute demo script

**Before class:**
- A successful dry run the day before.
- `aws sts get-caller-identity --profile personal` shows your personal account. Sign-ins last about 12 hours, so sign in again that morning.
- Two terminal tabs open in `aws/`, and the browser ready.

| Time | Do | Say |
|---|---|---|
| 0:00 | Tab 1: `npx cdk deploy --require-approval never` | "One command builds the website and every AWS resource from code. No console clicks. CDK synthesizes a CloudFormation template; CloudFormation creates resources in dependency order." |
| 0:15–2:00 | While it deploys, show the Mermaid diagram above and `lib/yogolf-stack.ts` | Walk the request path: S3 serves the real UI → it reads `config.json` → calls the Lambda function URL → DynamoDB cache → booking platforms. Then the IAM role: 3 DynamoDB actions on one table, log writes to one log group, no managed policies. Why no VPC/NAT/RDS: deploy speed and zero idle cost. |
| ~2:00 | Deploy finishes (measured 116 s); open **SiteUrl** | "This is the actual YoGolf site, now static files on S3. The page found its API through config.json, written during the deploy." |
| 2:30 | Type `Boston` and pick "Boston, MA" from the typeahead; set a date; search | "Town search and typeahead run in Lambda over the same geocoder as the website. Results stream in course by course: these are real tee times from the booking platforms, marked **Live**." |
| 3:30 | Click **Search** again | "Same search: every course now says **Cached · a few seconds ago**. No booking site was called; fresh means under 2 minutes old, shared by every Lambda instance through DynamoDB." |
| 4:15 | Add `?mockMode=fail` to the page URL, search again | "Now I simulate every provider failing. Instead of an empty page we serve the stored copies marked **Stale**, with their age. That's stale-if-error. With nothing stored, a course would show 'Check availability'." |
| 5:30 | Open **DashboardUrl** | Latency by provider, cache hits vs stale served, the timeout alarm, Lambda invocations and duration, DynamoDB capacity, recent lookups from Logs Insights. EMF data takes 1–2 minutes to appear; if a graph is empty, show the Logs Insights widget first. |
| 7:00 | Tab 2: `./scripts/smoke.sh` | "Automated checks against the live stack: the site, streaming search, cache hit, outage, all five API routes, CORS limited to the site." |
| 8:00 | Tab 1: `npx cdk destroy --force` | "Every resource has a DESTROY removal policy; autoDeleteObjects empties the bucket first, and every log group belongs to the stack." (measured 40 s) |
| 9:00 | `./scripts/verify-clean.sh` | "Nothing named YoGolfAws remains; only the CDK bootstrap stack. Tests and CDK synth run on every push in GitHub Actions." |

## Tests and CI

`npm test` runs 48 vitest tests:

- **`api.test.ts`**:
  - router 404 and 405;
  - search streams `meta`, one line per course, `drive`, `done`;
  - repeat search is cached, then `mockMode=fail` serves stale;
  - `/api/course` validation and result;
  - `/api/courses` ranking and shape;
  - geocode zip contract, resolved / ambiguous / not found;
  - typeahead.
- **`tee-cache.test.ts`**:
  - fresh hit (no provider call);
  - miss then write (`fetchedAt` + TTL stored);
  - refresh after 2 min;
  - timeout with a stored copy → stale with age;
  - timeout with no copy → unavailable;
  - provider error → stale, not counted as a timeout;
  - forced refresh;
  - live lookup budget;
  - a failed cache write still returns live data.
- **`dynamo-store.test.ts`**: 100-key batching, `UnprocessedKeys` retry, give-up after 5 attempts, item layout.
- **`registry.test.ts`**: all providers live by default, `none`, outage routing, login-gated ForeUp falls back to the booking link.
- **`metrics.test.ts`**: EMF record shape and validity.
- **`bundle.test.ts`**: the Lambda bundle has no SQLite and no credentials code.
- **`stack.test.ts`**:
  - DESTROY on every stateful resource;
  - bucket auto-delete and its ordering;
  - a stack-owned log group for every Lambda;
  - no role able to recreate a deleted log group;
  - 7-day log retention;
  - on-demand table with TTL;
  - Lambda settings;
  - streaming function URL with CORS;
  - alarm and dashboard;
  - a least-privilege role with no `"*"` and no managed policies.

The website's own **Playwright suite** (12 end-to-end tests in `../tests/e2e.spec.ts`) runs against any deployment:
```bash
BASE_URL=<SiteUrl> API_URL=<ApiUrl> npx playwright test   # from the repo root
```
It passed 12/12 against the deployed AWS site, against the local AWS build (`npm run local`), and against `next dev`.

`.github/workflows/aws.yml` runs type-check, tests and `cdk synth` on every push or pull request touching `aws/` or `lib/`, and uploads the synthesized template. In CI the site is a placeholder (`YOGOLF_SKIP_SITE_BUILD=1`). It has no AWS credentials and never deploys.

## Changes outside `aws/`

This copy shares `lib/` and `app/` with the Next.js app. Code needed by both was moved rather than rewritten, and the website's Playwright suite still passes on `next dev`.

**Shared code (`lib/`):**
- `lib/search-core.ts`, `lib/criteria.ts`: pure search helpers and query parsing (search and course routes), moved out of SQLite-dependent modules and re-exported.
- `lib/geo-core.ts`, `lib/places-core.ts`: the location resolver with its data lookups injected, so the Lambda can run it over JSON. `lib/geo.ts` and `lib/places.ts` wire in `zips.csv` and SQLite as before.
- `lib/adapters/foreup-core.ts`: the ForeUp adapter as a factory taking a login lookup.

**Website (`app/`):**
- `lib/api-base.ts`: the page finds its API from `/config.json`, falling back to the same origin. On the AWS build it also forwards `?mockMode`.
- `app/page.tsx`: the five fetches go through `apiFetch`, and the Live badge shows Cached / Stale with age when the API reports it.
- `app/layout.tsx`: Vercel Analytics and AdSense only outside the static build.
- `app/robots.ts`, `app/sitemap.ts`: `force-static`.

**Build and test configuration:**
- `next.config.ts` + `scripts/build_static.ts`: `STATIC_EXPORT=1` builds the static site; `app/api` is set aside during that build.
- `playwright.config.ts` / `tests/e2e.spec.ts`: `BASE_URL` / `API_URL` overrides.
- `scripts/verify_geocode.ts --json`: runs the geocoder fixtures against the Lambda's data.
- Root `tsconfig.json`, `eslint.config.mjs` and `.vercelignore` exclude `aws/`.

## AI usage

This project was built with **Claude Code** (Anthropic's coding agent, model Claude Opus 5.5), working in my repository under my direction.

**I decided:**
- the project requirements, architecture and grading constraints; the AWS services allowed; the cache rules; the demo flow;
- the design choices Claude asked about:
  - keep the ForeUp login code out of the bundle;
  - have the demo switch force a refresh;
  - commit the catalog JSON;
  - keep the AWS version in a separate copy of the repo;
  - deploy to my personal account instead of the shared class account;
  - run the full website on AWS (S3 + Lambda, real providers on, no CloudFront).

**Claude Code did:**
- read the existing codebase and proposed the implementation plans;
- wrote the CDK stack, the Lambda API, the `lib/` extractions, the static-export setup, the mock adapter, the scripts, the tests, the CI workflow and this README;
- ran type-checks, unit tests, `cdk synth`, geocoder parity checks, the website's Playwright suite, headless-browser demo runs and a CI simulation, and fixed the problems those found;
- with my permission, bootstrapped CDK in my personal account and ran full dry runs: deploy, smoke test, browser demo, alarm test, destroy, verify-clean.
  - The first dry run's destroy left the site bucket and a log group behind.
  - Claude found both causes from the stack events and logs and fixed them; later dry runs came back clean.

**Review:** _(fill in before submitting: what you reviewed, tested or changed yourself)_
