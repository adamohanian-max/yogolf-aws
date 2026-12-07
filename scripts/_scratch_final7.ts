import Database from 'better-sqlite3';
import path from 'path';
import { getAdapter } from '../lib/adapters/index';

const db = new Database(path.join(process.cwd(), 'data', 'courses.db'), { readonly: true });
const rows = db.prepare("SELECT * FROM courses WHERE state IN ('RI','CT')").all() as any[];

(async () => {
  for (const r of rows) {
    r.provider_config = JSON.parse(r.provider_config);
    const res = await getAdapter(r.provider).fetchTeeTimes(r, { date: '2026-07-11', players: 2, holes: 0 } as any);
    console.log(r.name, r.state, r.provider, '->', Array.isArray(res) ? `${res.length} slots` : res);
  }
})();
