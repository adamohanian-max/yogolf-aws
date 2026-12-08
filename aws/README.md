# YoGolf on AWS

A self-contained AWS backend for the YoGolf tee-time search, built with the AWS CDK
(TypeScript). One command deploys it and one command removes it. It reuses the search,
filtering and provider-adapter code from the main app (`../lib`) and replaces its
SQLite catalog, in-memory cache and Vercel hosting with Lambda, DynamoDB and S3.

```
aws/
  bin/app.ts              CDK app entry (stack YoGolfAws, region us-east-2)
  lib/yogolf-stack.ts     every AWS resource
  lambda/src/             search Lambda: handler, cache policy, DynamoDB store, adapters registry, mock, metrics
  lambda/data/courses.json  course catalog (1,670 public courses), bundled into the Lambda
  site/                   static search page (index.html, app.js, style.css, zips.json)
  scripts/                build-catalog.ts, build-zips.ts, smoke.sh, verify-clean.sh
  test/                   vitest unit + stack assertion tests
```

## Architecture

```mermaid
flowchart LR
  user([Browser]) -->|GET index.html, app.js,<br/>config.json, zips.json| s3[(S3 static website<br/>SiteBucket)]
  user -->|GET ?lat&lng&radius&date&players<br/>CORS: site origin only| url[Lambda function URL<br/>HTTPS, public]
  url --> fn[Search Lambda<br/>Node 22, 512 MB, 30 s]
  fn -->|BatchGetItem / PutItem| ddb[(DynamoDB TeeTimeCache<br/>on-demand, TTL expiresAt)]
  fn -->|6 s timeout per call| prov{{Provider adapters<br/>mock, or real if in LIVE_PROVIDERS}}
  fn -->|stdout: logs + EMF metric lines| logs[CloudWatch Logs<br/>1-week retention]
  logs -->|EMF extraction| cw[CloudWatch metrics<br/>namespace YoGolf]
  cw --> dash[Dashboard]
  cw --> alarm[Timeout-rate alarm]
  deploy[[BucketDeployment<br/>CDK helper Lambda]] -->|uploads site/ + config.json with ApiUrl| s3
```

| Piece | What it does | Why this choice |
|---|---|---|
| **Search Lambda** (`lambda/src/handler.ts`) | Parses the same query parameters as the Next.js `/api/search` route, finds courses in the radius, resolves tee times through the cache, returns one buffered JSON response. | Stateless and pay-per-request; no servers, no VPC, deploys in seconds. Bundled with esbuild (about 650 KB); the AWS SDK comes from the runtime. |
| **Function URL** | Public HTTPS endpoint for the Lambda. | Simplest way to expose one function; no API Gateway needed. CORS allows only the site's origin, GET only. |
| **Course catalog** (`lambda/data/courses.json`) | 1,670 public courses, loaded once per Lambda container. Radius search = bounding-box prefilter, then exact haversine distance (`lib/distance.ts`). | The main app's SQLite database uses a native module that can't be bundled; the catalog is small (668 KB) and read-only, so JSON in the bundle is the cheapest store. |
| **DynamoDB table** `TeeTimeCache` | Shared tee-time cache. Partition key `pk` = `tt:{courseId}:{date}:{players}:{holes}`; attributes `payload` (JSON), `fetchedAt` (ms), `expiresAt` (TTL, s). | All Lambda instances share one cache. On-demand billing costs nothing while idle. |
| **Cache policy** (`lambda/src/tee-cache.ts`) | Fresh (< 2 min) → serve, no provider call. Otherwise call the provider with a 6 s timeout and write the result with a 6 h TTL. On timeout/error → serve the stored copy flagged **stale** with its age; only with no stored copy is a course unavailable. | Stale-if-error keeps results on screen when a provider is slow or down. Freshness is checked in code from `fetchedAt`; DynamoDB TTL deletion can lag, so it is only cleanup. |
| **DynamoDB store** (`lambda/src/dynamo-store.ts`) | `BatchGetItem` in chunks of 100 keys (the API limit), retries `UnprocessedKeys` with exponential backoff (5 attempts), `PutItem` per refreshed entry. | One round trip per 100 lookups instead of one per lookup. |
| **Adapters** (`lambda/src/registry.ts`, `mock-adapter.ts`) | Real provider adapters from `../lib/adapters` for providers listed in `LIVE_PROVIDERS`; a deterministic mock for everything else. Max 24 concurrent provider calls per instance, 6 per provider. | Default is mock only: safe to demo, no load on real booking sites. ForeUp is built with no logins, so the local credentials reader is never bundled (a test enforces this). |
| **S3 website** | Serves the search page. `config.json` (holding the function URL) is generated during the deploy; `zips.json` resolves ZIP codes in the browser from the repo's ZIP centroid file. | Static hosting with no server; nothing is hardcoded in the page. |
| **CloudWatch** | Explicit log group (1-week retention). EMF metrics per lookup: `LatencyMs`, `Timeout`, `CacheHit`, `StaleServed`, dimension `Provider`. Dashboard and an alarm on the timeout rate. | EMF turns log lines into metrics with no extra API calls or permissions. |

### What a search does

1. Parse and bound the query (radius 1–100 mi, up to 7 dates, 1–4 players). Reject bad input with HTTP 400.
2. Find courses in range (up to 300). The nearest 60 with a booking platform get a tee-time lookup per date; the rest are listed with their booking link (same limits as the Next.js app).
3. Read every lookup key from DynamoDB in batches of 100.
4. For each lookup: serve fresh copies, call providers for the rest (6 s timeout), write successes back, fall back to stale copies on failure.
5. Merge, filter (time window, price, holes, players) and sort with the same functions the website uses (`lib/search-core.ts`).
6. Return JSON. Each course carries `freshness` (`live`, `cached`, `stale`, `unavailable`), `checkedAgeSeconds` and `source` (`mock`, `live`); the response carries lookup counts and `elapsedMs`.

## Prerequisites

- **Node.js 22** and npm.
- **AWS CLI v2**, signed in to your **personal** account under the CLI profile `personal`. `cdk.json` sets `"profile": "personal"` and the scripts default to it, so nothing can land in another account (for example a shared class account) by accident. Sign in with your normal console login in the browser; no access keys are stored in this repo:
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
  This keeps ACLs blocked account-wide and only allows bucket policies to grant public read. Check first with `aws s3control get-public-access-block --profile personal --account-id <id>` (a `NoSuchPublicAccessBlockConfiguration` error means nothing is blocked).
- The stack is pinned to **us-east-2** in `bin/app.ts`. The personal account is an AWS "new experience" free-plan project: an organization service control policy denies Lambda, DynamoDB and CloudFormation outside its assigned Region (us-east-2), so us-east-1 is not an option there. The scripts pass `--region us-east-2` explicitly and print the profile and account they are using.

## Deploy and destroy

```bash
cd aws
npm ci                                   # once
npx cdk deploy --require-approval never  # measured 97 s; prints SiteUrl, ApiUrl, DashboardUrl
./scripts/smoke.sh                       # optional: checks the live API
npx cdk destroy --force                  # measured 35 s; removes everything the stack created
./scripts/verify-clean.sh                # confirms nothing from YoGolfAws is left
```

`--require-approval never` skips the IAM-changes prompt and `--force` skips the destroy prompt, so neither stalls a live demo. Drop them to review changes interactively.

Optional deploy-time settings (CDK context, no code changes):

```bash
npx cdk deploy -c liveProviders=chronogolf,foreup   # real adapters for these providers; default: mock only
npx cdk deploy -c maxLiveLookups=10                 # per-search cap on real-provider calls; default 20
```

Regenerating data (only when the main app's seed files change):

```bash
npm run catalog   # from aws/: rebuilds ../data/courses.db the existing way, writes lambda/data/courses.json (needs root npm ci)
npm run zips      # rewrites site/zips.json from ../data/zips.csv
```

### What `cdk destroy` removes

Every stateful resource has `RemovalPolicy.DESTROY` (enforced by `test/stack.test.ts`):

- DynamoDB table, both log groups, S3 bucket, dashboard, alarm, Lambda functions, IAM roles.
- The site bucket has `autoDeleteObjects: true`: a CDK helper Lambda empties it right before CloudFormation deletes it. (BucketDeployment's `retainOnDelete: false` does not do this for a bucket in the same stack. An early dry run left the bucket behind, which is why the stack tests now check the delete path, not just the property.)
- Every Lambda in the stack logs to a log group the stack owns: the search Lambda and the BucketDeployment helper via `logGroup`; the auto-delete helper via a group named `/aws/lambda/<its function>` that it waits for before running and that is deleted after its last run.
- **Late log delivery.** Lambda ships log lines asynchronously; a line arriving after its group was deleted would recreate the group, and an earlier dry run showed exactly that. The search role was never granted `logs:CreateLogGroup`, and both CDK helper roles get an explicit `Deny` on it, so late lines are dropped instead.

Only the CDK bootstrap stack (`CDKToolkit`) and its asset bucket remain. `verify-clean.sh` checks stacks, tables, log groups, buckets, dashboards and alarms with a `YoGolfAws` prefix and lists resources from other projects in the account without flagging them.

## Security

### Search Lambda role (`SearchRole`)

No AWS managed policies. In particular not `AWSLambdaBasicExecutionRole`, which allows log writes to every log group in the account. Two inline statements:

| Sid | Actions | Resource | Why |
|---|---|---|---|
| `TeeTimeCacheAccess` | `dynamodb:GetItem`, `dynamodb:BatchGetItem`, `dynamodb:PutItem` | this table's ARN only | Read cached tee times in batches, write refreshed ones. No `Scan`, `Query`, `DeleteItem`, `UpdateItem` or table management. |
| `OwnLogGroupWrites` | `logs:CreateLogStream`, `logs:PutLogEvents` | `arn:aws:logs:us-east-2:<acct>:log-group:<this group>` and `…:<this group>:log-stream:*` | Write its own logs. No `CreateLogGroup`: the stack creates the group. The only wildcard is the stream name, which Lambda generates at runtime, scoped inside this one group. |

Metrics need no extra permission: EMF lines are ordinary log events that CloudWatch Logs converts to metrics. Tests assert the exact actions, no `"*"` resources and no managed policies.

**CDK-generated helper roles.** `BucketDeployment` (uploads the site) and `autoDeleteObjects` (empties the bucket on destroy) each create a helper Lambda that runs only during deploy/destroy. CDK gives them `AWSLambdaBasicExecutionRole` plus S3 access to the site bucket (and, for the deployment, the CDK asset bucket). The stack adds an explicit `Deny logs:CreateLogGroup` to both. They are CDK-managed and never handle user requests.

### The public function URL and how it is limited

The function URL uses `AuthType NONE`: anyone with the URL can call it while the stack is up. Limits:

- **Mock by default.** With no `LIVE_PROVIDERS`, no request causes outbound calls to real booking sites.
- **Live lookup budget.** At most `MAX_LIVE_LOOKUPS` (default 20) real-provider calls per search. Cache hits and the mock don't count.
- **Bounded input.** Radius ≤ 100 mi, ≤ 7 dates, ≤ 4 players, ≤ 300 courses listed, ≤ 60 resolved. Invalid input returns 400 before any work.
- **Bounded cost per request.** 30 s timeout, 512 MB, provider calls capped at 6 s each and 24 in flight.
- **CORS** allows only the site origin, GET only. CORS stops other websites from using the API from a browser; it is not authentication (curl ignores it).
- **No secrets.** The bundle holds no credentials and no credentials-reading code (`test/bundle.test.ts`). Login-gated ForeUp courses show their booking link instead.
- **Short-lived.** The stack exists for the demo and is destroyed afterwards.

Not done, deliberately: reserved concurrency. New accounts can have a total concurrency quota as low as 10, and Lambda refuses a reservation that leaves fewer than 10 unreserved, so it would fail the deploy. In a production account, reserved concurrency plus CloudFront with AWS WAF rate limiting in front of the URL would be the next step (not added: outside this project's service list).

The S3 website endpoint is HTTP-only. Public read is granted by a bucket policy (`s3:GetObject` on this bucket's objects); ACLs stay blocked.

## Scalability

- **Stateless compute.** Each Lambda instance serves one request at a time; Lambda adds instances as traffic grows (up to 1,000 more concurrent executions every 10 seconds per function, within the account's concurrency quota). The catalog is read-only and loaded per instance, so instances never coordinate.
- **Shared cache.** All instances read and write the same DynamoDB table, so a tee time fetched by one instance is a cache hit for all others for 2 minutes. More traffic for the same area means a higher hit rate, not more provider calls.
- **On-demand table.** No capacity planning: DynamoDB on-demand serves up to double the previous traffic peak right away and adapts beyond that. Each search costs about one `BatchGetItem` per 100 lookups plus one `PutItem` per refreshed entry.

**Under 10x load:**

- Lambda scales out horizontally. Latency per search stays roughly flat: it is dominated by provider calls, or about 1–20 ms of cache reads when warm.
- Popular searches become mostly cache hits. Provider calls grow with the number of distinct course/date/players/holes combinations searched per 2-minute window, not with request count.
- DynamoDB on-demand absorbs the read/write increase. A sudden jump far beyond double the previous peak can briefly throttle; the store retries unprocessed batch keys, and a failed write never fails a search.

**Limits:**

- **Provider rate limits are the real ceiling.** The 24/6 in-flight caps are per Lambda instance, so 50 instances could send 300 concurrent requests to one provider. With real providers enabled, heavy traffic risks being rate-limited or blocked. When that happens the stale path keeps serving stored results, and the timeout alarm fires. A per-provider circuit breaker or a shared rate limiter would be the next step.
- **Thundering herd.** When a popular entry goes stale, several instances may refresh it at once (no cross-instance request coalescing).
- **Lambda concurrency quota.** The account-wide limit (default 1,000; lower on some new accounts) caps simultaneous searches; beyond it requests are throttled (HTTP 429).
- **Response size.** Function URL responses are buffered and capped at 6 MB. A 300-course, 7-date search is well under that, but it is why the search lists at most 300 courses.
- **Catalog in the bundle.** Fine at 1,670 courses (668 KB). At tens of thousands it would move to DynamoDB with a geohash index, or S3.

## Cost

Approximate us-east-2 list prices. Check the AWS pricing pages before relying on them. Nothing in the stack bills by the hour except the dashboard and alarm, which bill per month, prorated.

| Service | Pricing basis | Demo (≈ 1 hour, a few hundred searches) |
|---|---|---|
| Lambda (arm64) | per request + per GB-second; large monthly free tier | ~$0 (inside free tier) |
| DynamoDB on-demand | per read/write request unit + storage | well under $0.01 |
| S3 | storage + requests (site ≈ 1.1 MB) | ~$0 |
| CloudWatch Logs | ingestion per GB, storage per GB-month (1-week retention) | ~$0 (a few MB) |
| CloudWatch metrics (EMF) | per custom metric per month, prorated hourly; free tier covers the first 10 | 4 metrics × (providers + 1 total); mock-only ≈ 8 metrics → ~$0 for an hour |
| Dashboard / alarm | per dashboard / per alarm metric per month; first 3 dashboards and 10 alarms free | ~$0 |

Estimated total for a deploy, demo and destroy: **under $0.10**. Left running and idle: no request charges; metric, dashboard and alarm charges at most a few dollars per month if past the free tier. Destroying the stack stops all of it.

## 10-minute demo script

Before class: `npm ci`, a successful dry run the day before, `aws sts get-caller-identity --profile personal` shows your personal account (sign-ins last about 12 hours, so sign in again that morning), two terminal tabs in `aws/`, browser ready.

| Time | Do | Say |
|---|---|---|
| 0:00 | Tab 1: `npx cdk deploy --require-approval never` | "One command builds everything from code: no console clicks. CDK synthesizes a CloudFormation template; CloudFormation creates resources in dependency order." |
| 0:30–1:40 | While it deploys, show the Mermaid diagram above and `lib/yogolf-stack.ts` | Walk the request path: S3 page → function URL → Lambda → DynamoDB cache → providers. Then the IAM role: 3 DynamoDB actions on one table, log writes to one log group, no managed policies. Why no VPC/NAT/RDS: deploy speed and zero idle cost. |
| ~1:40 | Deploy finishes (measured 97 s); open **SiteUrl** | Point out the three outputs: SiteUrl, ApiUrl, DashboardUrl. "The page found the API through config.json, written during the deploy." |
| 3:30 | Search `02108`, 10 mi, tomorrow, 2 players | "Every course shows **Live**: the Lambda called the provider adapter and wrote results to DynamoDB. Note the round-trip time." (≈ 1 s, mostly simulated provider latency.) |
| 4:15 | Click **Search** again | "Same search: **Cached**, checked a few seconds ago, and the round trip dropped to tens of milliseconds. No provider was called: fresh means under 2 minutes old." |
| 5:00 | Set **Mock provider → fail (errors)**, search again | "The provider is now failing. Instead of an empty page we serve the stored copy marked **Stale**, with its age. That's stale-if-error. With no stored copy, the course would show unavailable." Optional: **slow** shows the 6 s timeout path. |
| 6:00 | Open **DashboardUrl** | Latency by provider, cache hits vs stale served, the timeout alarm, Lambda invocations and duration, DynamoDB capacity, recent lookups from Logs Insights. "Metrics come from structured log lines (EMF): no extra permissions." EMF data takes 1–2 minutes to appear; if a graph is empty, show the Logs Insights widget first. |
| 7:30 | Tab 2: `./scripts/smoke.sh` (optional) | "Automated check against the live API: 200, valid JSON, cache hit on repeat, 400 on bad input, CORS limited to the site." |
| 8:00 | Tab 1: `npx cdk destroy --force` | "Every resource has a DESTROY removal policy; autoDeleteObjects empties the bucket first so it can be deleted, and every log group belongs to the stack." (measured 35 s) |
| 9:30 | `./scripts/verify-clean.sh` | "Nothing named YoGolfAws remains; only the CDK bootstrap stack. Tests and CDK synth run on every push in GitHub Actions." |

## Tests and CI

`npm test` runs 35 vitest tests:

- **`tee-cache.test.ts`**: fresh hit (no provider call); miss then write (fetchedAt + TTL stored); refresh after 2 min; timeout with a stored copy → stale with age; timeout with no copy → unavailable; provider error → stale, not counted as a timeout; demo forced refresh; live lookup budget; failed cache write still returns live data.
- **`dynamo-store.test.ts`**: 100-key batching, `UnprocessedKeys` retry, give-up after 5 attempts, item layout.
- **`registry.test.ts`**: `LIVE_PROVIDERS` allowlist; login-gated ForeUp falls back to the booking link.
- **`metrics.test.ts`**: EMF record shape and validity.
- **`bundle.test.ts`**: the Lambda bundle has no SQLite, no credentials code, no drive-time code.
- **`stack.test.ts`**: DESTROY on every stateful resource, bucket auto-delete and its ordering, a stack-owned log group for every Lambda, no role able to recreate a deleted log group, 7-day log retention, on-demand table with TTL, Lambda settings, CORS, alarm and dashboard, least-privilege role with no `"*"` and no managed policies.

`.github/workflows/aws.yml` runs type-check, tests and `cdk synth` on every push or pull request touching `aws/` or `lib/`, and uploads the synthesized template. It has no AWS credentials and never deploys.

## Changes outside `aws/`

This copy shares `lib/` with the Next.js app. Code needed by both was moved, not changed, so the website behaves the same:

- `lib/search-core.ts`: pure helpers moved out of `lib/search.ts` (which imports SQLite), re-exported from `lib/search.ts`.
- `lib/criteria.ts`: query parsing moved out of `app/api/search/route.ts`; the route calls it.
- `lib/adapters/foreup-core.ts`: ForeUp adapter as a factory taking a login lookup; `lib/adapters/foreup.ts` passes the local credentials reader as before.
- Root `tsconfig.json`, `eslint.config.mjs` and `.vercelignore` exclude `aws/`.

## AI usage

This project was built with **Claude Code** (Anthropic's coding agent, model Claude Opus 5.5) working in my repository under my direction.

- **I decided:** the project requirements, architecture and grading constraints; the AWS services allowed; the cache rules; the demo flow. I also made the design choices Claude asked about: keep the ForeUp login code out of the bundle; have the demo switch force a refresh; commit the catalog JSON; keep the AWS version in a separate copy of the repo; deploy to my personal account instead of the shared class account.
- **Claude Code did:**
  - read the existing codebase and proposed the implementation plan;
  - wrote the CDK stack, the Lambda code, the `lib/` extractions, the mock adapter, the static page, the scripts, the tests, the CI workflow and this README;
  - ran type-checks, tests, `cdk synth`, local handler and headless-browser runs, and a CI simulation, and fixed the problems those found;
  - with my permission, bootstrapped CDK in my personal account and ran full dry runs (deploy, smoke test, browser demo, alarm test, destroy, verify-clean). The first dry run's destroy left the site bucket and a log group behind; Claude found both causes from the stack events and logs, fixed them, and a second dry run came back clean.
- **Review:** _(fill in before submitting: what you reviewed, tested or changed yourself)_
