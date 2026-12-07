import { describe, expect, it } from 'vitest';
import { BatchGetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoStore, type DocSender } from '../lambda/src/dynamo-store';

const TABLE = 'TeeTimeCache';
const row = (pk: string) => ({ pk, payload: JSON.stringify([{ time: 't', price: 1 }]), fetchedAt: 1000 });

/** Fake DocumentClient: records requests, answers from a scripted handler. */
function fakeDoc(respond: (keys: string[], call: number) => unknown): DocSender & { batches: string[][]; puts: unknown[] } {
  const batches: string[][] = [];
  const puts: unknown[] = [];
  return {
    batches,
    puts,
    async send(cmd) {
      if (cmd instanceof PutCommand) {
        puts.push(cmd.input);
        return {};
      }
      const keys = ((cmd as BatchGetCommand).input.RequestItems![TABLE].Keys as { pk: string }[]).map((k) => k.pk);
      batches.push(keys);
      return respond(keys, batches.length);
    },
  };
}

const noSleep = async () => {};

describe('DynamoStore', () => {
  it('splits reads into BatchGetItem calls of at most 100 keys', async () => {
    const doc = fakeDoc((keys) => ({ Responses: { [TABLE]: keys.map(row) } }));
    const keys = Array.from({ length: 250 }, (_, i) => `tt:c${i}:2026-12-10:2:0`);
    const out = await new DynamoStore(TABLE, doc, noSleep).getMany(keys);
    expect(doc.batches.map((b) => b.length).sort((a, b) => a - b)).toEqual([50, 100, 100]);
    expect(out.size).toBe(250);
    expect(out.get(keys[0])).toEqual({ payload: [{ time: 't', price: 1 }], fetchedAt: 1000 });
  });

  it('retries UnprocessedKeys until every key is read', async () => {
    // First call: DynamoDB returns 1 item and throttles the other 2.
    const doc = fakeDoc((keys, call) =>
      call === 1
        ? { Responses: { [TABLE]: [row(keys[0])] }, UnprocessedKeys: { [TABLE]: { Keys: keys.slice(1).map((pk) => ({ pk })) } } }
        : { Responses: { [TABLE]: keys.map(row) } }
    );
    const out = await new DynamoStore(TABLE, doc, noSleep).getMany(['a', 'b', 'c']);
    expect(doc.batches).toEqual([['a', 'b', 'c'], ['b', 'c']]);
    expect([...out.keys()].sort()).toEqual(['a', 'b', 'c']);
  });

  it('gives up after 5 attempts and treats leftovers as cache misses', async () => {
    const doc = fakeDoc((keys) => ({ Responses: { [TABLE]: [] }, UnprocessedKeys: { [TABLE]: { Keys: keys.map((pk) => ({ pk })) } } }));
    const logs: string[] = [];
    const out = await new DynamoStore(TABLE, doc, noSleep, (m) => logs.push(m)).getMany(['a']);
    expect(doc.batches).toHaveLength(5);
    expect(out.size).toBe(0);
    expect(logs[0]).toMatch(/1 keys unprocessed/);
  });

  it('writes payload as JSON with fetchedAt and the expiresAt TTL attribute', async () => {
    const doc = fakeDoc(() => ({}));
    await new DynamoStore(TABLE, doc, noSleep).put('tt:x:2026-12-10:2:0', { payload: { unavailable: true, bookingUrl: 'u' }, fetchedAt: 5000 }, 99);
    expect(doc.puts).toEqual([
      { TableName: TABLE, Item: { pk: 'tt:x:2026-12-10:2:0', payload: '{"unavailable":true,"bookingUrl":"u"}', fetchedAt: 5000, expiresAt: 99 } },
    ]);
  });
});
