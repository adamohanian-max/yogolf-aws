import Database from 'better-sqlite3';
import path from 'path';
import { getAdapter } from '../lib/adapters/index';

const db = new Database(path.join(process.cwd(), 'data', 'courses.db'), { readonly: true });
const ids = ['ca-santa-teresa-golf-club','ca-swenson-park-golf-course','ca-wild-wings-golf-club','ca-escalon-golf-course','ca-dryden-park-golf-course','ca-creekside-golf-course','ca-the-club-at-crazy-horse-ranch','ca-twin-creeks-golf-course','ca-lincoln-hills-golf-club','ca-greenhorn-creek-resort-golf-club','ca-beyond-golf-chico','ca-paradise-valley-golf-course'];
const rows = db.prepare(`SELECT * FROM courses WHERE id IN (${ids.map(()=>'?').join(',')})`).all(...ids) as any[];

(async () => {
  for (const r of rows) {
    r.provider_config = JSON.parse(r.provider_config);
    const res = await getAdapter(r.provider).fetchTeeTimes(r, { date: '2026-07-16', players: 2, holes: 0 } as any);
    console.log(r.name, '->', Array.isArray(res) ? `${res.length} slots` : res);
  }
})();
