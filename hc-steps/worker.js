// hc-steps — receives step counts from the "Health Connect Webhook" Android app
// (Samsung Health -> Health Connect -> this Worker) and serves daily totals for
// the Weight_App site (liornim.github.io/Weight_App/v2/).
//
// POST /hc        body = the app's JSON payload; header Authorization: Bearer <secret>
//                 (only the secret's SHA-256 is stored here, in wrangler.toml)
// GET  /steps     {"tz":"Asia/Jerusalem","days":{"2026-12-24":8421,...},"updated":"..."}
// GET  /last      the steps part of the newest payload, for debugging
//
// Storage: one Durable Object with SQLite. Each record is keyed by its start time,
// so a resent or edited record replaces the old one instead of adding to it.
// A day's total is its whole-day record when the app sent one, else the sum of
// the shorter records of that day.

const TZ = 'Asia/Jerusalem';

function localDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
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
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/ingest') {
      const body = await request.json();
      const now = new Date().toISOString();
      let n = 0;
      for (const r of Array.isArray(body.steps) ? body.steps : []) {
        // only Samsung Health's own records (or records with no origin, such as aggregates);
        // the app's "Test Webhook" sends made-up Google Fit / Pixel Watch rows, which must not count
        const origin = r && r.metadata && r.metadata.data_origin;
        if (origin && !/^com\.sec\.android/.test(origin)) continue;
        const count = Math.round(Number(r.count));
        const start = r.start_time, end = r.end_time;
        if (!start || !end || !Number.isFinite(count) || count < 0) continue;
        const ms = new Date(end) - new Date(start);
        if (!(ms > 0)) continue;
        const whole = ms >= 23 * 3600e3 ? 1 : 0;
        // a whole-day record belongs to the day it starts in; a short one to its own start
        const day = localDate(start);
        if (!day) continue;
        const key = new Date(start).toISOString() + (whole ? '|day' : '');
        this.sql.exec(`INSERT INTO steps (start, end, day, count, whole, received) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(start) DO UPDATE SET end = excluded.end, day = excluded.day, count = excluded.count,
          whole = excluded.whole, received = excluded.received`, key, end, day, count, whole, now);
        n++;
      }
      const last = JSON.stringify({ received: now, timestamp: body.timestamp, timezone: body.timezone,
        app_version: body.app_version, steps: (body.steps || []).slice(0, 200) });
      this.sql.exec(`INSERT INTO meta (k, v) VALUES ('last', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, last.slice(0, 60000));
      this.sql.exec(`INSERT INTO meta (k, v) VALUES ('updated', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, now);
      return json({ ok: true, records: n });
    }
    if (url.pathname === '/reset') {
      this.sql.exec(`DELETE FROM steps`);
      return json({ ok: true, reset: true });
    }
    if (url.pathname === '/steps') {
      const days = {};
      const whole = {};
      for (const row of this.sql.exec(`SELECT day, count, whole FROM steps`)) {
        if (row.whole) whole[row.day] = Math.max(whole[row.day] || 0, row.count);
        else days[row.day] = (days[row.day] || 0) + row.count;
      }
      for (const d in whole) days[d] = whole[d];
      const sorted = {};
      for (const d of Object.keys(days).sort()) sorted[d] = days[d];
      const upd = [...this.sql.exec(`SELECT v FROM meta WHERE k = 'updated'`)][0];
      return json({ tz: TZ, updated: upd ? upd.v : null, days: sorted });
    }
    if (url.pathname === '/last') {
      const row = [...this.sql.exec(`SELECT v FROM meta WHERE k = 'last'`)][0];
      return json(row ? JSON.parse(row.v) : null);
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
