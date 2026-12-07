import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchGetCommand, DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import type { CacheItem, CacheStore } from './tee-cache';

/** The slice of DynamoDBDocumentClient we use; lets tests inject a fake. */
export interface DocSender {
  send(command: BatchGetCommand | PutCommand): Promise<unknown>;
}

const BATCH_LIMIT = 100; // DynamoDB BatchGetItem maximum keys per request
const MAX_ATTEMPTS = 5;

interface Row {
  pk: string;
  payload: string; // JSON-encoded AdapterResult
  fetchedAt: number;
}

/**
 * DynamoDB-backed cache store. Item layout:
 *   pk        tt:{courseId}:{date}:{players}:{holes}   (partition key)
 *   payload   JSON string of the adapter result
 *   fetchedAt epoch ms
 *   expiresAt epoch s (TTL attribute, cleanup only)
 */
export class DynamoStore implements CacheStore {
  constructor(
    private readonly tableName: string,
    private readonly doc: DocSender = DynamoDBDocumentClient.from(new DynamoDBClient({})),
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    private readonly log: (msg: string) => void = (m) => console.warn(m)
  ) {}

  async getMany(keys: string[]): Promise<Map<string, CacheItem>> {
    const out = new Map<string, CacheItem>();
    const chunks: string[][] = [];
    for (let i = 0; i < keys.length; i += BATCH_LIMIT) chunks.push(keys.slice(i, i + BATCH_LIMIT));
    await Promise.all(chunks.map((chunk) => this.getChunk(chunk, out)));
    return out;
  }

  private async getChunk(chunk: string[], out: Map<string, CacheItem>) {
    let pending: Record<string, unknown>[] = chunk.map((pk) => ({ pk }));
    for (let attempt = 0; pending.length && attempt < MAX_ATTEMPTS; attempt++) {
      // Exponential backoff before retrying throttled (unprocessed) keys.
      if (attempt > 0) await this.sleep(25 * 2 ** attempt);
      const res = (await this.doc.send(
        new BatchGetCommand({
          RequestItems: {
            [this.tableName]: {
              Keys: pending,
              ProjectionExpression: '#pk, #payload, #fetchedAt',
              ExpressionAttributeNames: { '#pk': 'pk', '#payload': 'payload', '#fetchedAt': 'fetchedAt' },
            },
          },
        })
      )) as {
        Responses?: Record<string, Row[]>;
        UnprocessedKeys?: Record<string, { Keys?: Record<string, unknown>[] }>;
      };
      for (const row of res.Responses?.[this.tableName] ?? []) {
        try {
          out.set(row.pk, { payload: JSON.parse(row.payload), fetchedAt: Number(row.fetchedAt) });
        } catch {
          // Corrupt row: treat as a miss.
        }
      }
      pending = res.UnprocessedKeys?.[this.tableName]?.Keys ?? [];
    }
    // Still unprocessed after retries: treat as misses rather than fail the search.
    if (pending.length) this.log(`BatchGetItem: ${pending.length} keys unprocessed after ${MAX_ATTEMPTS} attempts`);
  }

  async put(key: string, item: CacheItem, expiresAtSec: number): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { pk: key, payload: JSON.stringify(item.payload), fetchedAt: item.fetchedAt, expiresAt: expiresAtSec },
      })
    );
  }
}
