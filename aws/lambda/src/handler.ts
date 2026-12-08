import type { LambdaFunctionURLEvent } from 'aws-lambda';
import type { Writable } from 'stream';
import { routeRequest, type ApiContext, type ResponseWriter } from './api';
import { DynamoStore } from './dynamo-store';
import { logLookup } from './metrics';
import { parseLiveProviders } from './registry';
import { MemoryStore } from './tee-cache';

/**
 * Lambda entry for the function URL (InvokeMode RESPONSE_STREAM), so
 * /api/search can stream NDJSON like the website does.
 *
 * Module scope is created once per container and reused by warm invocations.
 * Without TABLE_NAME (local runs) the cache lives in memory instead of DynamoDB.
 */
export const context: ApiContext = {
  store: process.env.TABLE_NAME ? new DynamoStore(process.env.TABLE_NAME) : new MemoryStore(),
  liveProviders: parseLiveProviders(process.env.LIVE_PROVIDERS),
  maxLiveLookups: Number(process.env.MAX_LIVE_LOOKUPS ?? 420),
  onEvent: logLookup,
};

// The Node.js Lambda runtime provides `awslambda` as a global for streaming.
// Read it defensively: outside Lambda (local runs, tests) it is absent or partial.
interface AwsLambdaGlobal {
  streamifyResponse(
    fn: (event: LambdaFunctionURLEvent, responseStream: Writable) => Promise<void>
  ): unknown;
  HttpResponseStream: {
    from(stream: Writable, meta: { statusCode: number; headers: Record<string, string> }): Writable;
  };
}
const awslambda = (globalThis as { awslambda?: Partial<AwsLambdaGlobal> }).awslambda;
const streaming = typeof awslambda?.streamifyResponse === 'function' ? (awslambda as AwsLambdaGlobal) : null;

/** ResponseWriter over the Lambda response stream. */
function lambdaWriter(raw: Writable): ResponseWriter {
  let stream: Writable | null = null;
  return {
    start(statusCode, headers) {
      stream = streaming!.HttpResponseStream.from(raw, { statusCode, headers });
    },
    write(chunk) {
      stream!.write(chunk);
    },
    end() {
      stream!.end();
    },
  };
}

async function handle(event: LambdaFunctionURLEvent, responseStream: Writable): Promise<void> {
  const started = Date.now();
  const w = lambdaWriter(responseStream);
  let status = 0;
  const tracked: ResponseWriter = {
    start: (s, h) => {
      status = s;
      w.start(s, h);
    },
    write: (c) => w.write(c),
    end: () => w.end(),
  };
  try {
    await routeRequest(event.requestContext.http.method, event.rawPath, event.rawQueryString ?? '', tracked, context);
  } catch (err) {
    console.error('unhandled', err);
    if (!status) {
      tracked.start(500, { 'content-type': 'application/json' });
      tracked.write(JSON.stringify({ error: 'internal error' }));
    }
    tracked.end();
  }
  console.log(JSON.stringify({ path: event.rawPath, status, ms: Date.now() - started }));
}

export const handler = streaming ? streaming.streamifyResponse(handle) : handle;
