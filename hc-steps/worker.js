// hc-steps — receives step counts from the "Health Connect Webhook" Android app
// (Samsung Health -> Health Connect -> this Worker) and serves daily totals for
// the Weight_App site (liornim.github.io/Weight_App/v2/).
//
// POST /hc        body = the app's JSON payload; header Authorization: Bearer <secret>
//                 (only the secret's SHA-256 is stored here, in wrangler.toml)
// GET  /steps     {"tz":"Asia/Jerusalem","days":{"2026-12-24":8421,...},"updated":"..."}
// GET  /last      the steps part of the newest payload, for debugging
//
// Storage: one Durable Object with SQLite, one row per day: the newest
// midnight-to-now total the app has sent for that day.

const TZ = 'Asia/Jerusalem';

function localDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

function localTime(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return null;
  return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
}

async function sha256hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS },
  });
}

export class StepsStore {
  constructor(state) {
    this.sql = state.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS steps (
      start TEXT PRIMARY KEY, end TEXT, day TEXT, count INTEGER, whole INTEGER, received TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS daytotals (day TEXT PRIMARY KEY, count INTEGER, end_ms INTEGER, received TEXT)`);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/ingest') {
      const body = await request.json();
      const now = new Date().toISOString();
      let n = 0;
      for (const r of Array.isArray(body.steps) ? body.steps : []) {
        // The app sends aggregates over a rolling window: [yesterday hh:mm -> midnight] and
        // [today 00:00 -> now]. Only a record that starts at local midnight is a day's total
        // (so far); the one with the latest end wins. Everything else is a partial tail and
        // is ignored, as are raw records from other apps (the "Test Webhook" rows).
        const count = Math.round(Number(r && r.count));
        const start = r && r.start_time, end = r && r.end_time;
        if (!start || !end || !Number.isFinite(count) || count < 0) continue;
        if (r.metadata) {
          // a raw record: kept only if Samsung Health wrote it, keyed by its own interval so a
          // resend replaces it; the day's raw total is the sum of these
          const origin = r.metadata.data_origin || '';
          if (!/^com\.sec\.android/.test(origin)) continue;
          const rday = localDate(start);
          if (!rday) continue;
          const key = new Date(start).toISOString() + '|' + new Date(end).toISOString() + '|' + origin;
          // Samsung Health writes one record per day (00:00 -> 23:59:59) holding the day's total
          const wholeDay = (new Date(end) - new Date(start)) >= 23 * 3600e3 ? 1 : 0;
          this.sql.exec(`INSERT INTO steps (start, end, day, count, whole, received) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(start) DO UPDATE SET count = excluded.count, whole = excluded.whole, received = excluded.received`,
            key, end, rday, count, wholeDay, now);
          n++;
          continue;
        }
        if (localTime(start) !== '00:00') continue;
        const day = localDate(start);
        const endMs = new Date(end).getTime();
        if (!day || !(endMs > new Date(start).getTime())) continue;
        this.sql.exec(`INSERT INTO daytotals (day, count, end_ms, received) VALUES (?, ?, ?, ?)
          ON CONFLICT(day) DO UPDATE SET count = excluded.count, end_ms = excluded.end_ms, received = excluded.received
          WHERE excluded.end_ms >= daytotals.end_ms`, day, count, endMs, now);
        n++;
      }
      const last = JSON.stringify({ received: now, timestamp: body.timestamp, timezone: body.timezone,
        app_version: body.app_version, steps_total: (body.steps || []).length, steps: (body.steps || []).slice(0, 40) });
      this.sql.exec(`INSERT INTO meta (k, v) VALUES ('last', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, last);
      this.sql.exec(`INSERT INTO meta (k, v) VALUES ('updated', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, now);
      return json({ ok: true, records: n });
    }
    if (url.pathname === '/reset') {
      this.sql.exec(`DELETE FROM steps`);
      this.sql.exec(`DELETE FROM daytotals`);
      return json({ ok: true, reset: true });
    }
    if (url.pathname === '/steps') {
      const days = {};
      for (const row of this.sql.exec(`SELECT day, count, end_ms FROM daytotals ORDER BY day`)) days[row.day] = row.count;
      // raw Samsung records, summed per day; a day shows the larger of the two totals
      // a whole-day Samsung record is the day's total; shorter records are summed only for days without one
      for (const row of this.sql.exec(`SELECT day, MAX(CASE WHEN whole = 1 THEN count END) AS w,
          SUM(CASE WHEN whole = 0 THEN count ELSE 0 END) AS p FROM steps GROUP BY day`)) {
        const c = row.w !== null && row.w !== undefined ? row.w : row.p;
        if (!(days[row.day] >= c)) days[row.day] = c;
      }
      const ends = {};
      for (const row of this.sql.exec(`SELECT day, end_ms FROM daytotals ORDER BY day`)) ends[row.day] = new Date(row.end_ms).toISOString();
      const upd = [...this.sql.exec(`SELECT v FROM meta WHERE k = 'updated'`)][0];
      return json({ tz: TZ, updated: upd ? upd.v : null, days, until: ends });
    }
    if (url.pathname === '/last') {
      const row = [...this.sql.exec(`SELECT v FROM meta WHERE k = 'last'`)][0];
      let v = null;
      try { v = row ? JSON.parse(row.v) : null; } catch { v = { broken: true }; }
      return json(v);
    }
    return json({ error: 'not found' }, 404);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const stub = env.STEPS.get(env.STEPS.idFromName('lior'));

    if ((url.pathname === '/hc' || url.pathname === '/hc/reset') && request.method === 'POST') {
      const auth = request.headers.get('Authorization') || '';
      const token = auth.replace(/^Bearer\s+/i, '').trim() || url.searchParams.get('k') || '';
      if (!token || (await sha256hex(token)) !== env.HC_SECRET_SHA256) return json({ error: 'unauthorized' }, 401);
      if (url.pathname === '/hc/reset') return stub.fetch('https://do/reset', { method: 'POST' });
      let body;
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      return stub.fetch('https://do/ingest', { method: 'POST', body: JSON.stringify(body) });
    }
    if ((url.pathname === '/steps' || url.pathname === '/last') && request.method === 'GET') {
      return stub.fetch('https://do' + url.pathname);
    }
    if (url.pathname === '/') return json({ ok: true, routes: ['POST /hc', 'GET /steps', 'GET /last'] });
    return json({ error: 'not found' }, 404);
  },
};
