// bars-vault — persistent 1-minute bar archive
// Cloudflare Worker + D1 (SQLite) + Cron Trigger
//
// Every bar ever fetched is stored permanently in D1. Reads come from the
// database, never from Yahoo, so an upstream outage does not lose history.
//
// Designed around the Workers Free plan limits, which are enforced as hard
// failures since 2026-09-01:
//   - 50 subrequests per invocation (every D1 call counts, not just fetch)
//   - 100,000 D1 rows written / day
//   - 5,000,000 D1 rows read / day
// So: one fetch + one D1 batch per symbol, bars are written only when they
// actually changed, and /status never scans the bars table.
//
// Routes (GET):
//   /                          health, tracked symbols, last run
//   /view/NVDA[/2026-08-31]    phone-first page: chart, table, freshness
//   /radar                     market radar: all tracked symbols by attention
//   /db                        what is stored: counts per symbol and per day
//   /data                      browse the database: bars by symbol/day, and the small tables
//   /table/:name               read-only rows from a whitelisted table
//   /log                       system log from KV — answers even when D1 is down
//   /book/NVDA                 top-5 bids/asks from the four Cboe venues
//   /bookprobe/NVDA            which Cboe JSON path answered (diagnostic)
//   /selfcheck                 per-subsystem health, to locate a failure
//   /status                    per-symbol freshness, counts, recent runs (cheap)
//   /days/NVDA                 stored dates with bar counts
//   /board                     every tracked symbol in one request (?since= for new bars only)
//   /day/NVDA                  CSV of today (tops up from Yahoo if stale)
//   /day/NVDA/2026-08-31       CSV of a specific day     (?format=json)
//   /sync          [key]       incremental pull, all tracked symbols
//   /sync/NVDA     [key]       incremental pull, one symbol (adds to tracking)
//   /backfill/NVDA [key]       full 5-day pull, one symbol
//
// [key] = if the API_KEY secret is set, these need ?key=... or X-Api-Key.
// Reads of stored data are always open. Until API_KEY is set, everything is open.
//
// Bindings: D1 as DB.  Secret (optional): API_KEY.
// Cron:  */5 13-21 * * 1-5   intraday, all symbols, incremental
//        */5 22-23 * * 1-5   nightly, ONE symbol per run, full 5-day backfill

import { makeArchiveRoutes } from './archive_routes.js';
import { VIEW_HTML, RADAR_HTML, DB_HTML, DATA_HTML, SCAN_HTML, BARS_HTML, ARCHIVE_BARS_HTML, DB_CHECK_HTML, REPLAY_HTML, TRADER_V2_HTML, TRADER_V2_QA_HTML, TRADER_V2_LIVE_HTML, TRADER_V2_RADAR_HTML, CORE_HTML, TODAY_HTML, BUILD } from './view.js';
import { handleV2 } from './v2_routes.js';
import { tick as v2Tick, sweep as v2Sweep } from './v2_pipeline.js';
import { candidateScore } from './candidate.cjs';

const DEFAULT_SYMBOLS = 'NVDA,GOOGL,AAPL,MSFT,AMZN,AVGO,META,TSLA,BRK-B,JPM,VOO,SPMO,TQQQ';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const TZ = 'America/New_York';
const STALE_LIMIT = 180;        // seconds before data is flagged stale
const TOPUP_AFTER = 120;        // /day/today re-pulls if last bar older than this
const OVERLAP_BARS = 15;        // incremental pulls re-check this many trailing bars
const BATCH = 100;              // statements per D1 batch call
const COLS = 'symbol,date,time,open,high,low,close,volume,dir,body_pct,upper_wick_pct,lower_wick_pct,range,vol_x';

const rnd = (n, d) => Math.round(n * 10 ** d) / 10 ** d;
const nowSec = () => Math.floor(Date.now() / 1000);

// ---------------------------------------------------------------- schema

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS bars (
     symbol TEXT NOT NULL, unix INTEGER NOT NULL,
     date TEXT NOT NULL, time TEXT NOT NULL,
     open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
     volume INTEGER NOT NULL,
     first_seen INTEGER NOT NULL, updated_at INTEGER NOT NULL,
     revisions INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (symbol, unix))`,
  // (symbol, date) alone is not enough: the read orders by unix, so SQLite
  // preferred the primary key (symbol, unix) and scanned EVERY bar for the
  // symbol across every stored day. The composite index that fixes it is in
  // HEAVY_INDEXES, not here: creating it writes a row per existing bar.
  // Per-day counters so /status and /days never scan bars.
  `CREATE TABLE IF NOT EXISTS days (
     symbol TEXT NOT NULL, date TEXT NOT NULL,
     bars INTEGER NOT NULL, revisions INTEGER NOT NULL DEFAULT 0,
     first TEXT, last TEXT, PRIMARY KEY (symbol, date))`,
  `CREATE TABLE IF NOT EXISTS universe_extra (
     symbol TEXT PRIMARY KEY, added_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS symbols (
     symbol TEXT PRIMARY KEY, added_at INTEGER NOT NULL,
     last_fetch_at INTEGER, last_bar_unix INTEGER, last_error TEXT,
     last_backfill_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`,
  `CREATE TABLE IF NOT EXISTS usage (day TEXT PRIMARY KEY, reads INTEGER NOT NULL DEFAULT 0, writes INTEGER NOT NULL DEFAULT 0, queries INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS usage_route (day TEXT NOT NULL, route TEXT NOT NULL, hits INTEGER NOT NULL DEFAULT 0, reads INTEGER NOT NULL DEFAULT 0, writes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, route))`,
  `CREATE TABLE IF NOT EXISTS runs (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     started_at INTEGER NOT NULL, finished_at INTEGER,
     kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running',
     symbols INTEGER NOT NULL, rows_written INTEGER NOT NULL DEFAULT 0,
     errors TEXT, d1_reads INTEGER, d1_writes INTEGER)`
];

// Bump this whenever SCHEMA changes. Forgetting to is what left an existing
// database without the usage_route table: the version matched, so ensureSchema
// short-circuited and the CREATE never ran. A test now guards it.
const SCHEMA_VERSION = '8';   // 8: runs.d1_reads / runs.d1_writes — what each run cost in D1

// Index builds are deliberately separated from table creation. Creating an
// index writes one row per existing bar; doing that inside whichever request
// happened to be first after a deploy cost 46,821 writes in a single page load
// and froze the day's budget.
// The provider's own daily candles. These are the authoritative OHLCV for a
// completed session: they carry the opening and closing auction prints and the
// full consolidated volume, none of which the 1-minute feed contains. Measured
// on WMT, aggregating minutes understated volume by 16-48% every single day and
// missed the official close on every day whose last bar was 15:59.
const DAILY_SCHEMA = `CREATE TABLE IF NOT EXISTS daily_bars (
  symbol TEXT NOT NULL, date TEXT NOT NULL,
  open REAL, high REAL, low REAL, close REAL, volume INTEGER,
  adjclose REAL, fetched_at INTEGER,
  PRIMARY KEY (symbol, date))`;

async function fetchDaily(sym, range) {
  const u = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(sym)
    + '?interval=1d&range=' + (range || '1mo');
  const res = await fetch(u, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (res.status !== 200) throw new Error('upstream HTTP ' + res.status);
  const j = await res.json();
  const r = j?.chart?.result?.[0];
  if (!r) throw new Error(j?.chart?.error?.description || 'no result');
  const ts = r.timestamp || [], q = r.indicators?.quote?.[0] || {};
  const adj = r.indicators?.adjclose?.[0]?.adjclose || [];
  const today = todayLocal();
  const out = [];
  for (let i = 0; i < ts.length; i++) {
    if (q.close?.[i] == null || q.open?.[i] == null) continue;
    const date = localDateTime(ts[i]).date;
    // Today's daily candle is still forming; it is not an authoritative close.
    if (date >= today) continue;
    out.push({ date, open: rnd(q.open[i], 4), high: rnd(q.high[i], 4), low: rnd(q.low[i], 4),
      close: rnd(q.close[i], 4), volume: q.volume?.[i] ?? 0,
      adjclose: adj[i] != null ? rnd(adj[i], 4) : null });
  }
  return out;
}

async function storeDaily(db, sym, bars) {
  if (!bars.length) return 0;
  const t = nowSec();
  const stmts = bars.map(b => db.prepare(
    'INSERT OR REPLACE INTO daily_bars (symbol, date, open, high, low, close, volume, adjclose, fetched_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .bind(sym, b.date, b.open, b.high, b.low, b.close, b.volume, b.adjclose, t));
  for (let i = 0; i < stmts.length; i += 40) await db.batch(stmts.slice(i, i + 40));
  return bars.length;
}

const HEAVY_INDEXES = [
  { name: 'bars_symbol_date_unix', sql: 'CREATE INDEX IF NOT EXISTS bars_symbol_date_unix ON bars (symbol, date, unix)' }
];
const INDEX_BUDGET = 0.40;          // only build when the day is under this
let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  // One indexed single-row lookup. Everything below runs once in the database's
  // lifetime, not once per cold isolate: the previous version ran
  // COUNT(*) FROM bars here, which scanned the whole table on every request and
  // is what exhausted the daily row-read budget.
  let existing = null;
  try {
    const v = await db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").first();
    if (v && v.value === SCHEMA_VERSION) { schemaReady = true; return; }
    existing = v ? v.value : null;
  } catch (e) { /* meta does not exist yet: fall through and build it */ }
  // A database that already works keeps working if the upgrade is refused --
  // which is what happens when a deploy lands after D1's daily write budget is
  // spent. Every request would otherwise fail until midnight UTC. The upgrade
  // is retried by the next request, and the code that needs the new columns
  // falls back while they are missing.
  if (existing) {
    try { await migrate(db); schemaReady = true; }
    catch (e) { schemaUpgradeError = String((e && e.message) || e).slice(0, 200); }
    return;
  }
  await migrate(db);
  schemaReady = true;
}

let schemaUpgradeError = null;
async function migrate(db) {
  await db.batch(SCHEMA.map(s => db.prepare(s)));
  try { await db.prepare(DAILY_SCHEMA).run(); } catch (e) { /* already there */ }
  // Migrations for a database created by v1.
  try { await db.prepare('ALTER TABLE symbols ADD COLUMN last_backfill_at INTEGER').run(); } catch (e) { /* already there */ }
  try { await db.prepare('ALTER TABLE runs ADD COLUMN finished_at INTEGER').run(); } catch (e) { /* already there */ }
  try { await db.prepare("ALTER TABLE runs ADD COLUMN status TEXT NOT NULL DEFAULT 'ok'").run(); } catch (e) { /* already there */ }
  try { await db.prepare('ALTER TABLE runs ADD COLUMN d1_reads INTEGER').run(); } catch (e) { /* already there */ }
  try { await db.prepare('ALTER TABLE runs ADD COLUMN d1_writes INTEGER').run(); } catch (e) { /* already there */ }
  // v1 stored bars but had no days table. Probe with LIMIT 1 on each side —
  // constant cost — and only then pay for the one-time rebuild.
  const anyDay = await db.prepare('SELECT 1 AS x FROM days LIMIT 1').first();
  const anyBar = await db.prepare('SELECT 1 AS x FROM bars LIMIT 1').first();
  if (!anyDay && anyBar) {
    await db.prepare(`INSERT OR REPLACE INTO days (symbol, date, bars, revisions, first, last)
      SELECT symbol, date, COUNT(*), SUM(revisions), MIN(time), MAX(time) FROM bars GROUP BY symbol, date`).run();
  }
  // Index work is NOT done here. It writes a row per existing bar, and doing
  // that inside whichever request happens to be first after a deploy is what
  // spent a whole day's write budget in one page load.
  await db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").bind(SCHEMA_VERSION).run();
  schemaUpgradeError = null;
}

// Runs the outstanding index builds if today can afford them. Called from cron
// and from an explicit route, never from an ordinary request: creating an index
// writes one row per existing bar, which on this database was 46,821 writes in
// a single page load.
async function buildIndexes(db, env, force) {
  const built = [];
  const have = new Set((await db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all()).results.map(r => r.name));
  const missing = HEAVY_INDEXES.filter(x => !have.has(x.name));
  if (!missing.length) {
    if (have.has('bars_symbol_date')) {
      try { await db.prepare('DROP INDEX IF EXISTS bars_symbol_date').run(); built.push('dropped superseded bars_symbol_date'); } catch (e) {}
    }
    return { done: true, built: built, note: 'all indexes present' };
  }
  const u = await usageToday(db);
  if (!force && u.writes > WRITE_LIMIT * INDEX_BUDGET) {
    await logEvent(env, 'warn', 'index_deferred',
      missing.map(x => x.name).join(',') + ' deferred: writes already at ' + u.write_pct + '%', { writes: u.writes });
    return { done: false, built: [], deferred: missing.map(x => x.name), reason: 'writes at ' + u.write_pct + '% of the daily budget' };
  }
  for (const ix of missing) {
    try {
      await db.prepare(ix.sql).run();
      built.push(ix.name);
      await logEvent(env, 'info', 'index_built', ix.name + ' created');
    } catch (e) {
      await logEvent(env, 'error', 'index_failed', ix.name + ': ' + ((e && e.message) || e));
    }
  }
  try { await db.prepare('DROP INDEX IF EXISTS bars_symbol_date').run(); } catch (e) {}
  return { done: true, built: built };
}

// A Worker invocation may make 50 external subrequests. The live pass spends
// one per symbol, so at 118 tracked symbols it dies at roughly the 50th and
// every symbol after it fails -- and because the list is ORDER BY symbol, it is
// always the same tail that is never served. That is the whole reason TSLA, VOO
// and WFC sat two weeks stale while AAPL stayed current.
//
// So the pass stops being "all of them" and becomes "the ones that must be
// fresh, plus a slice of the rest". The 30 below are the most liquid names and
// are fetched every minute; the other 88 come round on a rotating window, about
// once every nine minutes. 30 + 10 = 40 subrequests, inside the ceiling with
// room for the mirror.
const LIVE_SYMBOLS = new Set(['NVDA', 'AAPL', 'MSFT', 'META', 'AMZN', 'GOOGL', 'TSLA', 'AMD', 'AVGO', 'SPY',
  'QQQ', 'SMH', 'TQQQ', 'VOO', 'XLK', 'PLTR', 'MU', 'COIN', 'MRVL', 'SMCI',
  'ARM', 'NFLX', 'JPM', 'ORCL', 'CRM', 'QCOM', 'MSTR', 'INTC', 'SPMO', 'XLY']);
const LIVE_ROTATION_SLICE = 10;

// Where the rotating window has got to. Kept in D1 rather than memory because
// every invocation is a fresh isolate: an in-memory cursor would restart at
// zero each minute and the window would never leave the first ten symbols.
async function liveRotationCursor(db, set) {
  if (set != null) {
    await db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('live_rotation_cursor', ?)").bind(String(set)).run();
    return set;
  }
  const r = await db.prepare("SELECT value FROM meta WHERE key = 'live_rotation_cursor'").first();
  return r ? parseInt(r.value, 10) || 0 : 0;
}

// The symbols this invocation will fetch: every live name, plus the next slice
// of the rest. Returns the whole list unchanged when it already fits, so a
// smaller universe behaves exactly as it did before.
async function livePassSlice(db, tracked) {
  if (tracked.length <= LIVE_SYMBOLS.size + LIVE_ROTATION_SLICE) return tracked;
  const live = tracked.filter(e => LIVE_SYMBOLS.has(e.symbol));
  const rest = tracked.filter(e => !LIVE_SYMBOLS.has(e.symbol));
  if (!rest.length) return live;
  let cur = await liveRotationCursor(db);
  if (!(cur >= 0) || cur >= rest.length) cur = 0;
  const window = rest.slice(cur, cur + LIVE_ROTATION_SLICE);
  // Wrap, so the last few symbols of the list are served as often as the first.
  if (window.length < LIVE_ROTATION_SLICE) window.push(...rest.slice(0, LIVE_ROTATION_SLICE - window.length));
  const next = (cur + LIVE_ROTATION_SLICE) % rest.length;
  await liveRotationCursor(db, next);
  return live.concat(window);
}

// One cron run a minute through the session is ~390 live runs a day, plus the
// nightly ones; 1,600 covers a full day with room, at a fixed read cost.
const RUN_USAGE_SCAN = 1600;
async function runUsageToday(db) {
  try { return await runUsageTodayInner(db); }
  catch (e) { return { unavailable: String((e && e.message) || e).slice(0, 160), schema_upgrade_error: schemaUpgradeError }; }
}
async function runUsageTodayInner(db) {
  const now = nowSec();
  const midnight = now - (now % 86400);                     // 00:00 UTC, when D1's budget resets
  const { results } = await db.prepare(
    `SELECT id, started_at, status, d1_reads, d1_writes FROM runs ORDER BY id DESC LIMIT ${RUN_USAGE_SCAN}`).all();
  const today = results.filter(r => r.started_at >= midnight);
  const measured = today.filter(r => r.d1_reads != null);
  return {
    since: new Date(midnight * 1000).toISOString(),
    runs: today.length,
    measured_runs: measured.length,
    unmeasured_runs: today.length - measured.length,
    d1_reads: measured.reduce((a, r) => a + r.d1_reads, 0),
    d1_writes: measured.reduce((a, r) => a + (r.d1_writes || 0), 0),
    max_reads_one_run: measured.reduce((m, r) => Math.max(m, r.d1_reads), 0),
    truncated: results.length === RUN_USAGE_SCAN && results[results.length - 1].started_at >= midnight,
    note: 'unmeasured = still running, failed before closing, or refused because the write budget was spent'
  };
}

// The summaries already frozen by that rule are healed from the bars
// themselves, one symbol per live minute: ~10,000 rows read and a few dozen
// written per step, about two trading hours for the whole universe, then done.
// No key and no manual step -- it simply runs after the deploy and stops.
async function healDaySummaries(db, tracked, today) {
  const DAYS_HEAL_REBUILD = `INSERT INTO days (symbol, date, bars, revisions, first, last)
    SELECT symbol, date, COUNT(*), SUM(revisions), MIN(time), MAX(time)
    FROM bars WHERE symbol = ? AND date < ? AND ${CANON_SQL} GROUP BY symbol, date
    ON CONFLICT(symbol, date) DO UPDATE SET
      bars = excluded.bars, revisions = excluded.revisions, first = excluded.first, last = excluded.last`;
  const done = await db.prepare("SELECT value FROM meta WHERE key = 'days_heal_done'").first();
  if (done) return { done: true };
  const syms = tracked.map(e => e.symbol).sort();
  const c = await db.prepare("SELECT value FROM meta WHERE key = 'days_heal_cursor'").first();
  const i = c ? parseInt(c.value, 10) || 0 : 0;
  if (i >= syms.length) {
    await db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('days_heal_done', ?)").bind(String(nowSec())).run();
    return { done: true };
  }
  await db.prepare(DAYS_HEAL_REBUILD).bind(syms[i], today).run();
  await db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('days_heal_cursor', ?)").bind(String(i + 1)).run();
  return { healed: syms[i], step: i + 1, of: syms.length };
}

async function trackedSymbols(db, env) {
  const { results } = await db.prepare('SELECT symbol, last_bar_unix FROM symbols ORDER BY symbol').all();
  if (results.length) return results;
  const seed = String(env?.SYMBOLS || DEFAULT_SYMBOLS).split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  const t = nowSec();
  await db.batch(seed.map(s => db.prepare('INSERT OR IGNORE INTO symbols (symbol, added_at) VALUES (?, ?)').bind(s, t)));
  return seed.map(symbol => ({ symbol, last_bar_unix: null }));
}

// ---------------------------------------------------------------- time

const fmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false
});
function localDateTime(unix) {
  const p = fmt.formatToParts(new Date(unix * 1000)).reduce((a, x) => (a[x.type] = x.value, a), {});
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
const todayLocal = () => localDateTime(nowSec()).date;
// The most recent session that has certainly finished: today once the close has
// passed, otherwise the previous weekday. Holidays are not modelled, so the
// worst case is asking for a day the market never opened, which simply is not
// found — the safe direction.
function lastCompletedSession() {
  const now = localDateTime(nowSec());
  let d = new Date(now.date + 'T12:00:00Z');
  if (now.time < '16:00') d.setUTCDate(d.getUTCDate() - 1);
  for (let i = 0; i < 7; i++) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) break;
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return d.toISOString().slice(0, 10);
}

// Fetching upstream outside the session returns the same bars every time: no
// new data, but the bookkeeping rows are written anyway. Left running
// overnight that alone spent more than half a day's write budget.
function marketOpen(unix) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(new Date((unix || nowSec()) * 1000)).reduce((a, x) => (a[x.type] = x.value, a), {});
  if (p.weekday === 'Sat' || p.weekday === 'Sun') return false;
  const hm = p.hour + ':' + p.minute;
  return hm >= '09:30' && hm < '16:01';
}

// ---------------------------------------------------------------- upstream

// Canonical candle (docs/CANDLE_DATA_CONTRACT.md): the START of a regular-session
// minute, 09:30..15:59 America/New_York, so unix % 60 == 0. Anything else the
// provider sends — a mid-minute timestamp with null prices, the 16:00 closing
// stamp — is not a candle. Before v249 each became its own row, giving two rows
// for one minute and a 391st "16:00" candle (MEASURED in the published archive).
// ET offsets are whole hours, so the ET minute-of-day is the ET hour at the top
// of the UTC hour plus the minutes into it: one formatter call per hour, not per bar.
const _etHourBase = new Map();
function etMinuteOfDay(unix) {
  const hk = Math.floor(unix / 3600);
  let base = _etHourBase.get(hk);
  if (base === undefined) {
    const t = localDateTime(hk * 3600).time;
    base = +t.slice(0, 2) * 60 + +t.slice(3, 5);
    if (_etHourBase.size > 4096) _etHourBase.clear();
    _etHourBase.set(hk, base);
  }
  return base + Math.floor((unix % 3600) / 60);
}
function isSessionMinute(unix) {
  if (unix % 60 !== 0) return false;
  const m = etMinuteOfDay(unix);
  return m >= 570 && m < 960;          // 09:30 <= minute < 16:00
}
// The same predicate for rows already stored before v249. Rows are hidden, never deleted.
const CANON_SQL = "unix % 60 = 0 AND time >= '09:30' AND time <= '15:59'";

async function fetchYahoo(sym, range) {
  const u = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1m&range=${range}&includePrePost=false`;
  let r;
  try {
    const res = await fetch(u, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
    if (res.status !== 200) return { bars: [], error: `upstream HTTP ${res.status}` };
    const j = await res.json();
    r = j?.chart?.result?.[0];
    if (!r) return { bars: [], error: j?.chart?.error?.description || 'no result from upstream' };
  } catch (e) {
    return { bars: [], error: String(e?.message || e) };
  }
  const now = nowSec();
  const ts = r.timestamp || [];
  const q = r.indicators?.quote?.[0] || {};
  // A minute with no trade comes back with a timestamp and null OHLC. Dropping
  // it left a HOLE in the series — and a hole is a claim that data is missing,
  // which is not what happened: the market simply did not print. GOOGL lost 22
  // minutes inside its window this way, which then broke continuity for VWAP,
  // structure and the coverage gate.
  //
  // A no-trade minute is carried forward flat at the previous close with zero
  // volume, exactly as every charting package does, and marked so it can never
  // be mistaken for activity. analyze() already ignores flat zero-volume bars,
  // so no indicator is affected — the series is simply continuous again.
  const bars = [];
  let noTrade = 0, lastClose = null;
  for (let i = 0; i < ts.length; i++) {
    if (ts[i] + 60 > now) continue;                       // forming bar: never stored
    if (!isSessionMinute(ts[i])) continue;                // not a canonical candle (see isSessionMinute)
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
    if (o == null || h == null || l == null || c == null) {
      if (lastClose == null) continue;                    // nothing to carry forward yet
      noTrade++;
      bars.push({ unix: ts[i], o: lastClose, h: lastClose, l: lastClose, c: lastClose, v: 0, noTrade: true });
      continue;
    }
    lastClose = rnd(c, 4);
    bars.push({ unix: ts[i], o: rnd(o, 4), h: rnd(h, 4), l: rnd(l, 4), c: rnd(c, 4), v: q.volume?.[i] ?? 0 });
  }
  return { bars, error: null, noTrade: noTrade };
}




// ---------------------------------------------------------------- system log
//
// Deliberately NOT in D1. A log that lives inside the database it is supposed to
// report on goes dark exactly when it matters — which is what happened when the
// D1 read budget ran out and both the service and its own run history became
// unreadable at the same moment. This writes to Workers KV: separate product,
// separate quota, separate failure mode.
//
// KV free tier is 1,000 writes/day, so only notable events are recorded: errors,
// quota trouble, cron outcomes, migrations. A day is one key holding a capped
// array; reading it never touches D1.
const LOG_KEEP_DAYS = 30, LOG_MAX_PER_DAY = 300, LOG_WRITE_CAP = 400;
let logWrites = { day: null, n: 0 };

// Routine heartbeats that cost a KV put each and tell us nothing we cannot read
// from the runs table. Real problems (warn/error/quota) are still written.
const ROUTINE_LOG_CODES = new Set(['cron_fired', 'cron_skipped_closed', 'self_drive']);
async function logEvent(env, level, code, message, extra) {
  if (!env || !env.LOG) return false;                     // no KV bound: silently skip
  if (level === 'info' && ROUTINE_LOG_CODES.has(code)) return false;
  const day = new Date().toISOString().slice(0, 10);
  if (logWrites.day !== day) logWrites = { day: day, n: 0 };
  if (logWrites.n >= LOG_WRITE_CAP) return false;         // never burn the KV write budget
  const key = 'log:' + day;
  try {
    const cur = await env.LOG.get(key, 'json');
    const list = Array.isArray(cur) ? cur : [];
    // The per-isolate write cap above caps nothing globally — every isolate
    // starts at zero. What actually bounds the day is refusing to spend a put
    // on an event identical to the last one within ten minutes: a burst of the
    // same cron_skipped or read_guard becomes one entry with a count.
    const last = list[list.length - 1];
    if (last && last.code === code && last.message === String(message || '')
        && Date.now() - Date.parse(last.t) < 600000) {
      last.repeats = (last.repeats || 1) + 1; last.last_t = new Date().toISOString();
      // fold the repeat into the existing entry only every 10th time, so the
      // count is still recorded without a put per repeat
      if (last.repeats % 10 !== 0) return false;
    } else {
      list.push({ t: new Date().toISOString(), level: level, code: code, message: String(message || ''),
        extra: extra || null });
    }
    // newest kept, oldest dropped, so a noisy day cannot push out the whole file
    const trimmed = list.length > LOG_MAX_PER_DAY ? list.slice(list.length - LOG_MAX_PER_DAY) : list;
    await env.LOG.put(key, JSON.stringify(trimmed), { expirationTtl: LOG_KEEP_DAYS * 86400 });
    logWrites.n++;
    return true;
  } catch (e) { return false; }
}

// The last good payload per symbol/day, kept in KV. Written at most once a
// minute per symbol, and served when the budget is frozen or D1 fails, so the
// screen keeps showing real data instead of an error.
const SNAP_TTL = 3 * 86400;
// The KV free tier allows 1,000 puts a day. The throttle here was 60 seconds,
// which was fine while pages read the board incrementally and rarely triggered
// a full read — but the V2 radar now reads in full once a minute, so the
// throttle never blocked anything and the BOARD key alone wrote ~390 puts per
// session. Adding the per-symbol snapshots and the event log, the tier was
// exhausted twice.
//
// A snapshot is a FALLBACK copy, read only when the daily D1 budget is spent.
// It does not need to be a minute old; it needs to exist and to be roughly
// current. At fifteen minutes the board costs 26 puts a session and leaves 974
// for everything else, and a fallback answer is at most a quarter hour stale —
// which is stated on the payload when it is served.
const SNAP_MIN_GAP_MS = 15 * 60 * 1000;
// A hard ceiling as well as a rate, because a throttle is per isolate and
// Cloudflare may run many. This cannot be exact across isolates, but it stops
// one runaway isolate from spending the whole tier on its own.
const SNAP_MAX_PER_DAY = 400;
let snapWrote = {}, snapCount = 0, snapCountDay = '';
async function snapshotPut(env, sym, date, payload) {
  if (!env || !env.LOG) return;
  // Snapshots are a read-time fallback, not data. Their 15-minute throttle is
  // per isolate, and Cloudflare runs many, so a few open browser tabs polling
  // /day and /board spent the whole 1,000-put daily KV budget. Off unless
  // SNAPSHOTS=1 is set; nothing that stores candles depends on them.
  if (!env.SNAPSHOTS || String(env.SNAPSHOTS) !== '1') return;
  const k = sym + ':' + date, now = Date.now();
  const today = new Date().toISOString().slice(0, 10);
  if (snapCountDay !== today) { snapCountDay = today; snapCount = 0; }
  if (snapCount >= SNAP_MAX_PER_DAY) return;
  if (snapWrote[k] && now - snapWrote[k] < SNAP_MIN_GAP_MS) return;
  snapWrote[k] = now; snapCount++;
  try { await env.LOG.put('snap:' + k, JSON.stringify({ saved_at: new Date().toISOString(), payload: payload }),
    { expirationTtl: SNAP_TTL }); } catch (e) { /* best effort */ }
}
async function snapshotGet(env, sym, date) {
  if (!env || !env.LOG) return null;
  try { return await env.LOG.get('snap:' + sym + ':' + date, 'json'); } catch (e) { return null; }
}

async function readLog(env, days) {
  if (!env || !env.LOG) return { available: false, reason: 'KV binding "LOG" is not configured', entries: [] };
  const out = [];
  const today = new Date();
  for (let i = 0; i < (days || 7); i++) {
    const d = new Date(today.getTime() - i * 86400000).toISOString().slice(0, 10);
    try {
      const list = await env.LOG.get('log:' + d, 'json');
      if (Array.isArray(list)) list.forEach(e => out.push(e));
    } catch (e) { /* a missing day is normal */ }
  }
  out.sort((a, b) => (a.t < b.t ? 1 : -1));
  return { available: true, days: days || 7, count: out.length, entries: out };
}

// ---------------------------------------------------------------- usage meter
//
// D1 free tier: 5,000,000 rows READ and 100,000 rows WRITTEN per day, resetting
// at 00:00 UTC. Every D1 result carries meta.rows_read / meta.rows_written, so
// the Worker measures its own consumption instead of guessing, records the
// daily total, and refuses expensive work before it hits the wall.
const READ_LIMIT = 5000000, WRITE_LIMIT = 100000;
// Tiers, not a single switch. The old guard only covered /sync and /backfill,
// so a client looping /day could still drain the day unopposed.
//   normal   < 55%   everything
//   warn     < 75%   everything, but the response says so and it is logged
//   frugal   < 90%   expensive work refused; incremental reads still served
//   frozen  >= 90%   no D1 at all; reads answered from the KV snapshot
const TIER_WARN = 0.55, TIER_FRUGAL = 0.75, TIER_FROZEN = 0.90;
const RATE_PER_MIN_DEFAULT = 240;    // per-isolate ceiling on D1-backed requests
let meter = { day: null, reads: 0, writes: 0, queries: 0, dirty: 0, lastFlush: 0 };
// Per-request accounting, so every response can state its own cost, and a
// per-route tally so an expensive endpoint cannot hide inside a daily total.
let reqMeter = { reads: 0, writes: 0, queries: 0, top: [] };
// Never reset, never flushed. The daily meter above is zeroed every time it is
// written out, so a run cannot take its own cost as "meter after minus meter
// before". This one only ever grows, so the difference across a run is exactly
// what that run spent -- and it is recorded on the run's own row, by the UPDATE
// that closes it anyway, which is how the cron finally gets measured without a
// single extra write. (Before this, the cron's reads were counted in memory and
// discarded with the isolate: the usage table saw only HTTP traffic.)
let lifetime = { reads: 0, writes: 0 };
function reqStart() { reqMeter = { reads: 0, writes: 0, queries: 0, top: [] }; }

function utcDay() { return new Date().toISOString().slice(0, 10); }
// /day/NVDA/2026-09-01 -> /day/:sym/:date, so the tally groups by shape.
function routeOf(pathname) {
  const p = pathname.split('/').filter(Boolean);
  if (!p.length) return '/';
  const head = '/' + p[0];
  if (p.length === 1) return head;
  const rest = p.slice(1).map(x => /^\d{4}-\d{2}-\d{2}$/.test(x) ? ':date' : ':sym');
  return head + '/' + rest.join('/');
}
function grade(fraction) {
  return fraction >= TIER_FROZEN ? 'frozen' : fraction >= TIER_FRUGAL ? 'frugal' : fraction >= TIER_WARN ? 'warn' : 'normal';
}
// Reads and writes are separate budgets and must be graded separately. Grading
// on the worse of the two meant a spent WRITE budget also froze reading, so
// stored history became unviewable for no reason. Reading is governed by the
// read budget; anything that writes is governed by the write budget.
function tierFor(reads, writes) {
  return grade(Math.max(reads / READ_LIMIT, writes / WRITE_LIMIT));   // overall, for display
}

// A runaway loop is the realistic way to burn a day's budget in minutes, so
// D1-backed requests are also capped per minute inside each isolate.
let rate = { minute: null, n: 0 };
function rateExceeded(env) {
  const cap = Number((env && env.RATE_PER_MIN) || RATE_PER_MIN_DEFAULT);
  const m = Math.floor(Date.now() / 60000);
  if (rate.minute !== m) rate = { minute: m, n: 0 };
  rate.n++;
  return rate.n > cap;
}
function count(res) {
  const d = utcDay();
  if (meter.day !== d) meter = { day: d, reads: 0, writes: 0, queries: 0, dirty: 0, lastFlush: 0 };
  const list = Array.isArray(res) ? res : [res];
  list.forEach(r => {
    const m = r && r.meta;
    if (!m) return;
    const rd = m.rows_read || 0, wr = m.rows_written || 0;
    meter.reads += rd; meter.writes += wr; meter.queries++;
    lifetime.reads += rd; lifetime.writes += wr;
    meter.dirty += rd + wr;
    reqMeter.reads += rd; reqMeter.writes += wr; reqMeter.queries++;
    if (rd >= 200) reqMeter.top.push({ rows: rd, sql: String(r._sql || '').replace(/\s+/g, ' ').slice(0, 110) });
  });
  return res;
}
// Wraps a D1 binding so every query is metered without touching call sites.
function tag(res, sql) { if (res && typeof res === 'object') { try { res._sql = sql; } catch (e) {} } return res; }
function metered(db) {
  return {
    prepare(sql) {
      const st = db.prepare(sql);
      const wrap = (s) => ({
        _sql: sql,
        bind: (...a) => wrap(s.bind(...a)),
        all: async () => count(tag(await s.all(), sql)),
        first: async (...a) => { const r = await s.all(); count(tag(r, sql)); const rows = r.results || []; return rows.length ? rows[0] : null; },
        run: async () => count(tag(await s.run(), sql)),
        raw: s.raw ? (...a) => s.raw(...a) : undefined,
        _inner: s
      });
      return wrap(st);
    },
    batch: async (stmts) => count((await db.batch(stmts.map(s => s._inner || s))).map((r, i) => tag(r, 'batch:' + (stmts[i] && stmts[i]._sql || '')))),
    _raw: db
  };
}
// The running total is persisted only when a request actually consumed a
// meaningful number of rows, so the meter itself stays cheap.
// Accumulated in memory and flushed at most once a minute. Writing a tally row
// per request made the accounting itself one of the biggest writers: a night of
// polling would have spent thousands of writes describing the polling.
let routeMeter = { day: null, map: {}, lastFlush: 0 };
function tallyRoute(route, r) {
  if (!r || (r.reads + r.writes) < 50) return;      // ignore trivial requests
  const d = utcDay();
  if (routeMeter.day !== d) routeMeter = { day: d, map: {}, lastFlush: 0 };
  const e = routeMeter.map[route] || (routeMeter.map[route] = { hits: 0, reads: 0, writes: 0 });
  e.hits++; e.reads += r.reads; e.writes += r.writes;
}
async function flushRoute(db) {
  const routes = Object.keys(routeMeter.map);
  if (!routes.length) return;
  const now = Date.now();
  if (now - routeMeter.lastFlush < 60000) return;
  routeMeter.lastFlush = now;
  const pending = routeMeter.map;
  routeMeter.map = {};
  try {
    await db.batch(routes.map(rt => db.prepare(
      `INSERT INTO usage_route (day, route, hits, reads, writes) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(day, route) DO UPDATE SET hits = hits + excluded.hits, reads = reads + excluded.reads, writes = writes + excluded.writes`)
      .bind(routeMeter.day, rt, pending[rt].hits, pending[rt].reads, pending[rt].writes)));
  } catch (e) { /* accounting must never break a request */ }
}

async function flushUsage(db) {
  // Time-based as well as size-based: a stream of 390-row reads crosses the
  // size threshold on every request, which made the meter write once per read.
  const now = Date.now();
  // Two conditions, not one. The minute timer alone meant an isolate that did a
  // lot of work and was then evicted took its whole tally with it — which is
  // why this meter read 57% while Cloudflare's own counter said 75%. A large
  // amount of unrecorded work is flushed immediately, whatever the clock says.
  // High enough that ordinary traffic never triggers it — the guarantee that a
  // read-only request writes nothing is worth keeping — but low enough to catch
  // the case that actually loses counts: one isolate doing a lot of work and
  // then being evicted.
  const URGENT = 50000;
  if (meter.dirty >= URGENT) { /* fall through and flush now */ }
  else if (meter.dirty < 200 || now - (meter.lastFlush || 0) < 60000) return;
  meter.lastFlush = now;
  meter.dirty = 0;
  try {
    await db.prepare(`INSERT INTO usage (day, reads, writes, queries) VALUES (?, ?, ?, ?)
      ON CONFLICT(day) DO UPDATE SET reads = reads + excluded.reads, writes = writes + excluded.writes, queries = queries + excluded.queries`)
      .bind(meter.day, meter.reads, meter.writes, meter.queries).run();
    meter.reads = 0; meter.writes = 0; meter.queries = 0;
  } catch (e) { /* never let bookkeeping break a request */ }
}
async function usageToday(db) {
  try {
    const r = await db.prepare('SELECT reads, writes, queries FROM usage WHERE day = ?').bind(utcDay()).first();
    const reads = (r ? r.reads : 0) + meter.reads, writes = (r ? r.writes : 0) + meter.writes;
    return { day: utcDay(), reads, writes, queries: (r ? r.queries : 0) + meter.queries,
      read_limit: READ_LIMIT, write_limit: WRITE_LIMIT,
      read_pct: Math.round(reads / READ_LIMIT * 1000) / 10,
    // This is a LOWER BOUND. Counts live in memory and are flushed
    // periodically, so work done by an isolate that is evicted before its flush
    // is never recorded. Cloudflare's own dashboard is authoritative.
    accounting: 'lower bound — flushed periodically from memory; the account dashboard is authoritative',
      write_pct: Math.round(writes / WRITE_LIMIT * 1000) / 10,
      tier: tierFor(reads, writes),
      read_tier: grade(reads / READ_LIMIT),
      write_tier: grade(writes / WRITE_LIMIT),
      over_read_guard: reads > READ_LIMIT * TIER_FRUGAL };
  } catch (e) { return { day: utcDay(), error: String((e && e.message) || e) }; }
}


// ---------------------------------------------------------------- mirror
//
// A second copy of every bar, in a database that has nothing to do with
// Cloudflare. D1 stays the fast local store the radar reads from; this is the
// one you can open from a phone, query yourself, and keep if this Worker is
// deleted tomorrow.
//
// Off unless SUPABASE_URL and SUPABASE_KEY are set, so the Worker deploys and
// runs normally without it.
function mirrorOn(env) { return !!(env && env.SUPABASE_URL && env.SUPABASE_KEY); }

function mirrorRows(sym, bars) {
  return bars.map(b => {
    const { date, time } = localDateTime(b.unix);
    // revisions / first_seen / updated_at cannot be recomputed from OHLCV, so a
    // mirror without them is a copy of the prices but not of the history.
    return { symbol: sym, unix: b.unix, date: date, time: time,
      open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v,
      revisions: b.revisions == null ? 0 : b.revisions,
      first_seen: b.first_seen == null ? null : b.first_seen,
      updated_at: b.updated_at == null ? null : b.updated_at };
  });
}

async function mirrorPost(env, rows) {
  try {
    const res = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/bars?on_conflict=symbol,unix', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: env.SUPABASE_KEY,
        Authorization: 'Bearer ' + env.SUPABASE_KEY,
        Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(rows)
    });
    if (res.status >= 300) return { error: 'HTTP ' + res.status + ' ' + (await res.text()).slice(0, 160) };
    return { mirrored: rows.length };
  } catch (e) { return { error: String((e && e.message) || e) }; }
}

async function mirrorBars(env, sym, bars) {
  if (!mirrorOn(env) || !bars || !bars.length) return { skipped: true };
  return mirrorPost(env, mirrorRows(sym, bars));
}

// The queue a sync leaves behind, sent as few requests as possible. Every row
// carries its own symbol, so nothing requires one POST per symbol -- yet that
// is what the live pass did: 40 Yahoo fetches followed by up to 40 Supabase
// POSTs, against a ceiling of 50 subrequests per invocation. Roughly the first
// ten symbols reached the mirror and the rest never did, silently. Batched, a
// normal minute is a single POST.
const MIRROR_BATCH_ROWS = 5000;
async function mirrorFlush(env, q) {
  const out = { symbols: 0, of_rows: 0, sent_rows: 0, unsent_rows: 0, posts: 0, error: null };
  if (!mirrorOn(env) || !q || !q.length) return out;
  let rows = [];
  for (const item of q) {
    if (!item || !item.bars || !item.bars.length) continue;
    out.symbols++;
    rows = rows.concat(mirrorRows(item.sym, item.bars));
  }
  out.of_rows = rows.length;
  for (let i = 0; i < rows.length; i += MIRROR_BATCH_ROWS) {
    const chunk = rows.slice(i, i + MIRROR_BATCH_ROWS);
    out.posts++;
    const r = await mirrorPost(env, chunk);
    if (r && r.error) {
      // Whatever is left fails the same way once subrequests run out, and a
      // rejected chunk says nothing good about the next one either.
      out.error = r.error;
      out.unsent_rows = rows.length - i;
      break;
    }
    out.sent_rows += chunk.length;
  }
  return out;
}

// Reads straight from the mirror, so the answer proves the copy is real and
// readable without touching D1 at all.
async function mirrorRead(env, sym, date, limit) {
  if (!mirrorOn(env)) return { available: false, reason: 'SUPABASE_URL / SUPABASE_KEY are not set' };
  const q = new URLSearchParams({ select: '*', symbol: 'eq.' + sym, order: 'unix.asc', limit: String(limit || 500) });
  if (date) q.set('date', 'eq.' + date);
  try {
    const res = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/bars?' + q.toString(), {
      headers: { apikey: env.SUPABASE_KEY, Authorization: 'Bearer ' + env.SUPABASE_KEY }
    });
    const txt = await res.text();
    if (res.status >= 300) return { available: true, error: 'HTTP ' + res.status + ' ' + txt.slice(0, 200) };
    return { available: true, rows: JSON.parse(txt) };
  } catch (e) { return { available: true, error: String((e && e.message) || e) }; }
}

// The SQL to run once in the Supabase editor. Served rather than documented so
// it cannot drift from the columns actually written.
const MIRROR_SCHEMA = `create table if not exists bars (
  symbol text not null,
  unix   bigint not null,
  date   text not null,
  time   text not null,
  open   double precision,
  high   double precision,
  low    double precision,
  close  double precision,
  volume bigint,
  revisions   integer default 0,
  first_seen  bigint,
  updated_at  bigint,
  primary key (symbol, unix)
);
create index if not exists bars_symbol_date_unix on bars (symbol, date, unix);

-- read-only access for the anon key, so a phone can read but not change
alter table bars enable row level security;
drop policy if exists "read bars" on bars;
create policy "read bars" on bars for select to anon using (true);`;


// ---------------------------------------------------------------- archive
//
// The long-term store for many symbols, in Supabase. Separate from the mirror:
// the mirror is a like-for-like copy of what D1 holds for the radar's handful
// of symbols; this is a narrow, high-volume archive built to hold a hundred
// symbols for a rolling two months without approaching the 500 MB ceiling.
//
// The schema is deliberately lean. Every byte is multiplied by 1.6 million:
//   - symbol_id  a small integer, not the text symbol (a lookup table holds it)
//   - unix       one integer; date and time are derived, never stored
//   - o/h/l/c    integers at 1/10000 of a currency unit, not floats
// That takes a bar from roughly 139 bytes in the current wide schema to ~70.
// The starting universe: the 100 largest US listings by market capitalisation.
// Held here rather than fetched, because a list that changes under you silently
// is worse than one you can see and edit. Roughly 110 MB at a rolling two
// months, about a fifth of the free Supabase tier.
const ARCHIVE_UNIVERSE = [
  'NVDA','MSFT','AAPL','GOOGL','AMZN','META','AVGO','TSLA','BRK-B','JPM',
  'WMT','LLY','V','ORCL','MA','NFLX','XOM','COST','JNJ','HD',
  'PG','PLTR','ABBV','BAC','KO','UNH','CVX','TMUS','CRM','CSCO',
  'WFC','PM','IBM','ABT','MCD','LIN','GE','MRK','AXP','DIS',
  'NOW','MS','ISRG','PEP','T','GS','AMD','RTX','INTU','QCOM',
  'BKNG','TXN','ADBE','CAT','SPGI','VZ','BSX','PGR','BLK','SCHW',
  'AMGN','HON','NEE','TJX','SYK','UNP','ETN','C','LOW','BX',
  'DE','ADP','COP','FISV','PANW','MDT','GILD','VRTX','LMT','ADI',
  'MU','BMY','CB','SBUX','PLD','MRSH','KKR','ANET','MDLZ','SO',
  'INTC','CRWD','ICE','AMT','DUK','APH','KLAC','WM','ELV','CME'
];
const ARCHIVE_DAYS = 42;             // a rolling two months of trading days
// D1 keeps a rolling window too. Anything older is in the mirror and the
// archive; leaving it in D1 grew the live store by ~300 MB a year against a
// 500 MB ceiling, with nothing ever removing a row.
const D1_KEEP_DAYS = 60;             // trading days of 1-minute bars kept live
const UNIVERSE_MAX = 200;            // ~1.2 MB per symbol for 42 days; 200 keeps the archive under ~250 MB
const PRICE_SCALE = 10000;

const ARCHIVE_SCHEMA = `-- run once in the Supabase SQL editor
create table if not exists archive_symbols (
  id         bigint generated by default as identity primary key,
  symbol     text not null unique,
  bars       bigint not null default 0,
  first_unix bigint,
  last_unix  bigint
);
alter table archive_symbols add column if not exists bars bigint not null default 0;
alter table archive_symbols add column if not exists first_unix bigint;
alter table archive_symbols add column if not exists last_unix bigint;

create table if not exists archive_bars (
  symbol_id smallint not null references archive_symbols(id),
  unix      integer  not null,
  o integer not null, h integer not null, l integer not null, c integer not null,
  v integer not null,
  primary key (symbol_id, unix)
);

-- the archive is read by symbol and time range, which the primary key already
-- serves; no second index, because an index on 1.6M rows is not free either

alter table archive_bars    enable row level security;
alter table archive_symbols enable row level security;

-- dropped first so the whole script can be re-run safely; Postgres has no
-- an "if not exists" form for policies, and a half-applied script is worse than none
drop policy if exists "read bars"    on archive_bars;
drop policy if exists "read symbols" on archive_symbols;
create policy "read bars"    on archive_bars    for select to anon using (true);
create policy "read symbols" on archive_symbols for select to anon using (true);`;

function encodeBar(b) {
  return { unix: b.unix,
    o: Math.round(b.o * PRICE_SCALE), h: Math.round(b.h * PRICE_SCALE),
    l: Math.round(b.l * PRICE_SCALE), c: Math.round(b.c * PRICE_SCALE),
    v: Math.round(b.v || 0) };
}
function decodeBar(r, sym) {
  const { date, time } = localDateTime(r.unix);
  return { symbol: sym, unix: r.unix, date, time,
    open: r.o / PRICE_SCALE, high: r.h / PRICE_SCALE,
    low: r.l / PRICE_SCALE, close: r.c / PRICE_SCALE, volume: r.v };
}

async function sb(env, path, opts) {
  // The options are spread FIRST and the headers built afterwards. Doing it the
  // other way round let an opts.headers containing Prefer or Range replace the
  // whole header object, apikey included — which reads as "No API key found".
  const o = Object.assign({}, opts || {});
  o.headers = Object.assign({ apikey: env.SUPABASE_KEY,
    Authorization: 'Bearer ' + env.SUPABASE_KEY, 'Content-Type': 'application/json' },
    (opts && opts.headers) || {});
  const res = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/' + path, o);
  const txt = await res.text();
  if (res.status >= 300) throw new Error('supabase HTTP ' + res.status + ': ' + txt.slice(0, 200));
  return { status: res.status, text: txt, headers: res.headers };
}

// The archive universe is the fixed 100 largest plus whatever has been added
// by hand. Extras go to the ARCHIVE only — never to D1's live tracking — so
// adding one costs a Yahoo fetch per pass and nothing against the D1 budget.
async function universeList(db) {
  let extra = [];
  try { extra = (await db.prepare('SELECT symbol FROM universe_extra ORDER BY symbol').all()).results.map(r => r.symbol); }
  catch (e) { extra = []; }
  const seen = new Set(ARCHIVE_UNIVERSE);
  return ARCHIVE_UNIVERSE.concat(extra.filter(s => !seen.has(s) && seen.add(s)));
}

// ---------------------------------------------------------------- publish
// The archive is published to GitHub so it can be read from anywhere that can
// reach GitHub — including the analysis sandbox, which cannot reach this
// Worker at all. One CSV per symbol, the last PUBLISH_DAYS sessions, on a
// dedicated branch. Every publish is an ORPHAN commit that inherits the
// previous tree and force-moves the branch: the branch always holds exactly
// one commit, unreachable blobs are collected by GitHub, and the repo does not
// grow by a full copy every night. Cost per shard: 5 subrequests whatever the
// number of files, because the Git Data API takes tree entries inline.
// The publish used to carry 7 days, which was fine when it existed to let the
// analysis side see recent bars. It is now the only channel that side has —
// D1 and Supabase both answer 403 from there — so a 7-day window silently
// capped every piece of research at a week while the app itself could export
// back to the first collected session. Publish everything the archive keeps.
const PUBLISH_DAYS = ARCHIVE_DAYS, PUBLISH_BRANCH = 'data';
// A byte budget rather than a symbol count: at 7 days a shard of five symbols
// was under a megabyte, but at full archive depth the same five would be five,
// and one oversized request fails the whole shard. Symbols that do not fit are
// simply left for the next cursor.
const PUBLISH_MAX_BYTES = 3 * 1024 * 1024;
function ghOn(env) { return !!(env && env.GH_TOKEN && env.GH_REPO); }
// Read one file under core/ of the public repository. The GitHub API with the token first
// (no CDN delay); when the token is missing, expired or rejected (401/403) or the API fails,
// fall back to raw.githubusercontent.com, which needs no token while the repo is public.
async function coreFetch(env, name) {
  let tokenRejected = false;
  if (ghOn(env)) {
    try {
      const r = await fetch('https://api.github.com/repos/' + env.GH_REPO + '/contents/core/' + name + '?ref=main', { headers: { Authorization: 'Bearer ' + env.GH_TOKEN, Accept: 'application/vnd.github.raw', 'User-Agent': 'bars-vault' } });
      if (r.status === 200 || r.status === 404) return r;
      tokenRejected = r.status === 401 || r.status === 403;
    } catch (e) { /* fall through to raw */ }
  }
  const r = await fetch('https://raw.githubusercontent.com/Liornim/spmo-market-bridge/main/core/' + name + '?t=' + Math.floor(Date.now() / 60000), { headers: { 'User-Agent': 'spmo-market-bridge' } });
  r.tokenRejected = tokenRejected;
  return r;
}
async function gh(env, path, init) {
  const r = await fetch('https://api.github.com/repos/' + env.GH_REPO + path, Object.assign({
    headers: { Authorization: 'Bearer ' + env.GH_TOKEN, Accept: 'application/vnd.github+json',
      'User-Agent': 'bars-vault', 'Content-Type': 'application/json' } }, init || {}));
  const text = await r.text();
  let j2 = null; try { j2 = JSON.parse(text); } catch (e) { j2 = { raw: text }; }
  if (!r.ok && r.status !== 404) throw new Error('github ' + r.status + ' ' + path + ': ' + (j2.message || text).slice(0, 160));
  return { status: r.status, json: j2 };
}
async function publishFiles(env, files, message, db) {
  // files: [{ path, content }]
  //
  // The base tree is the one WE last wrote, remembered in D1 — never read
  // back from the branch ref. After a forced update GitHub can serve the
  // previous commit for a moment, and a publish that inherited that stale
  // tree silently dropped the shard before it: four shards of five vanished
  // from the branch this way, at positions that followed no pattern.
  let baseTree = null;
  try { const m = await db.prepare('SELECT value FROM meta WHERE key = ?').bind('publish_tree').first(); baseTree = m && m.value || null; } catch (e) { baseTree = null; }
  let refExists = true;
  if (!baseTree) {
    const ref = await gh(env, '/git/ref/heads/' + PUBLISH_BRANCH);
    refExists = ref.status === 200;
    if (refExists) { const c = await gh(env, '/git/commits/' + ref.json.object.sha); baseTree = c.json.tree.sha; }
  }
  const tree = await gh(env, '/git/trees', { method: 'POST', body: JSON.stringify(Object.assign(
    { tree: files.map(f => ({ path: f.path, mode: '100644', type: 'blob', content: f.content })) },
    baseTree ? { base_tree: baseTree } : {})) });
  const commit = await gh(env, '/git/commits', { method: 'POST',
    body: JSON.stringify({ message: message, tree: tree.json.sha, parents: [] }) });
  const upd = await gh(env, '/git/refs/heads/' + PUBLISH_BRANCH, { method: 'PATCH',
    body: JSON.stringify({ sha: commit.json.sha, force: true }) });
  if (upd.status === 404 || upd.status === 422) {
    await gh(env, '/git/refs', { method: 'POST',
      body: JSON.stringify({ ref: 'refs/heads/' + PUBLISH_BRANCH, sha: commit.json.sha }) });
  }
  try { await db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').bind('publish_tree', tree.json.sha).run(); } catch (e) { /* next publish reads the ref */ }
  return { commit: commit.json.sha, tree: tree.json.sha, files: files.length };
}
function barsCsv(sym, rows) {
  const lines = ['symbol,date,time,open,high,low,close,volume'];
  rows.forEach(r => lines.push([sym, r.date, r.time, r.open, r.high, r.low, r.close, r.volume].join(',')));
  return lines.join('\n') + '\n';
}
// Publish the whole operating state — everything the analysis side would
// otherwise have to ask a person for. One JSON per view, all under data/state/.
// The Worker can see every store; the sandbox can see only GitHub; this is the
// bridge. Cost: a handful of D1 reads and one archive summary read.
async function publishState(env, db) {
  if (!ghOn(env)) return { skipped: 'GH not configured' };
  const files = [];
  const put = (name, obj) => files.push({ path: 'data/state/' + name + '.json', content: JSON.stringify(obj, null, 1) });
  const now = new Date().toISOString();
  // coverage: bars per symbol per store — the honest table
  const d1 = (await db.prepare('SELECT symbol, COUNT(*) AS days, SUM(bars) AS bars, MIN(date) AS first, MAX(date) AS last FROM days GROUP BY symbol').all()).results;
  const tracked = (await trackedSymbols(db, env)).map(s => s.symbol);
  const UNI = await universeList(db);
  let archiveSyms = [], archiveNote = 'summary columns present';
  if (mirrorOn(env)) {
    // The summary columns may not exist yet on this deployment. Fall back to
    // the bare registry rather than publishing an error where a list belongs,
    // and say so, so the missing migration is visible in the state itself.
    try { archiveSyms = JSON.parse((await sb(env, 'archive_symbols?select=id,symbol,bars,first_unix,last_unix&order=symbol.asc')).text); }
    catch (e) {
      archiveNote = 'summary columns missing — run the ALTER TABLE lines from /archive/schema once; per-symbol bar counts unavailable until then';
      try { archiveSyms = JSON.parse((await sb(env, 'archive_symbols?select=id,symbol&order=symbol.asc')).text); }
      catch (e2) { archiveSyms = []; archiveNote = 'archive read failed: ' + String(e2 && e2.message || e2); }
    }
  }
  put('coverage', { generated: now, d1, tracked, universe: UNI, archive_symbols: archiveSyms, archive_note: archiveNote });
  put('universe', { generated: now, fixed: ARCHIVE_UNIVERSE, extra: UNI.slice(ARCHIVE_UNIVERSE.length), count: UNI.length });
  // storage: both stores against their ceilings
  // from the days table, never a scan of bars: the count is the same and the
  // read is a few dozen rows instead of every bar the store holds
  const d1c = (await db.prepare('SELECT SUM(bars) AS n, MIN(date) AS oldest, MAX(date) AS newest, COUNT(DISTINCT date) AS days FROM days').all()).results[0];
  put('storage', { generated: now, d1: { rows: d1c.n, sessions: d1c.days, oldest: d1c.oldest, newest: d1c.newest, est_mb: +(d1c.n * 139 / 1048576).toFixed(1), keep_days: D1_KEEP_DAYS },
    archive_symbols: archiveSyms.length, universe_max: UNIVERSE_MAX });
  // days: every session each D1 symbol holds, with bar counts
  put('days', { generated: now, rows: (await db.prepare('SELECT symbol, date, bars, revisions, first, last FROM days ORDER BY symbol, date').all()).results });
  // usage and runs: what the service has been doing
  try { put('usage', Object.assign({ generated: now }, await usageToday(db))); } catch (e) { put('usage', { error: String(e && e.message || e) }); }
  try { put('runs', { generated: now, rows: (await db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT 100').all()).results }); } catch (e) { put('runs', { error: String(e && e.message || e) }); }
  // the KV log for today and yesterday
  try { put('log', { generated: now, entries: await readLog(env, 2) }); } catch (e) { put('log', { error: String(e && e.message || e) }); }
  // build and schema
  put('build', { generated: now, build: BUILD, schema: SCHEMA_VERSION, nightly_shard: NIGHTLY_SHARD, publish_days: PUBLISH_DAYS });
  return publishFiles(env, files, 'state ' + now.slice(0, 16), db);
}

// Publish a slice of symbols: their last PUBLISH_DAYS sessions from the
// archive, plus a manifest describing what is there.
async function publishShard(env, db, syms) {
  if (!ghOn(env) || !mirrorOn(env)) return { skipped: 'GH_TOKEN/GH_REPO or archive not configured' };
  const files = [], manifest = { generated: new Date().toISOString(), days: PUBLISH_DAYS, symbols: {} };
  let bytes = 0, deferred = [];
  for (const s2 of syms) {
    if (bytes >= PUBLISH_MAX_BYTES) { deferred.push(s2); continue; }
    const rows = await archiveRead(env, s2, nowSec() - (PUBLISH_DAYS + 4) * 86400, nowSec(), 60000);
    const byDate = {}; rows.forEach(r => { (byDate[r.date] = byDate[r.date] || []).push(r); });
    const dates = Object.keys(byDate).sort().slice(-PUBLISH_DAYS);
    const kept = dates.flatMap(d => byDate[d]).sort((a, b) => a.unix - b.unix);
    const csv = barsCsv(s2, kept);
    bytes += csv.length;
    files.push({ path: 'data/bars/' + s2 + '.csv', content: csv });
    manifest.symbols[s2] = { rows: kept.length, dates: dates, bars_per_day: dates.map(d => byDate[d].length) };
  }
  manifest.deferred = deferred;
  manifest.bytes = bytes;
  // the manifest is per shard; the reader merges shards by symbol
  files.push({ path: 'data/manifest/' + syms[0] + '.json', content: JSON.stringify(manifest, null, 1) });
  return publishFiles(env, files, 'publish ' + syms.length + ' symbols ' + new Date().toISOString().slice(0, 16), db);
}

// GAP REPAIR.
//
// The live collector re-checks OVERLAP_BARS trailing bars. Yahoo's intraday
// feed intermittently omits a minute and supplies it in a later request; a
// minute that fills in beyond the overlap window is therefore never recovered
// during the session. The nightly 5-day backfill does recover it, which is why
// the archive reads 390/390 while D1 shows holes hours old.
//
// This closes the source rather than widening a guessed window: when a session
// is missing minutes, re-fetch that ONE symbol's day and write only the rows
// D1 does not have. One upstream call, one D1 batch, and nothing at all when
// there is no gap.
const GAP_REPAIR_MIN_AGE = 120;        // a minute younger than this is latency, not a gap
async function repairSessionGaps(db, env, sym, date, have) {
  // have: the times already stored for this session
  const isToday = date === todayLocal();
  const nowM = (() => { const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York',
    hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
    const o = {}; p.forEach(x => { o[x.type] = x.value; }); return +o.hour * 60 + +o.minute; })();
  const set = new Set(have);
  const first = have.length ? have[0] : null;
  if (!first || first > '15:59') return { repaired: 0, missing: 0 };
  const tm = s => +s.slice(0, 2) * 60 + +s.slice(3, 5);
  // only minutes BETWEEN the first stored bar and the last minute that is old
  // enough to be settled; a still-arriving tail is latency, not a hole
  const lastM = Math.min(tm(have[have.length - 1]), isToday ? nowM - Math.ceil(GAP_REPAIR_MIN_AGE / 60) : 16 * 60 - 1);
  const missing = [];
  for (let m = tm(first); m <= lastM; m++) {
    const s2 = String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
    if (!set.has(s2)) missing.push(s2);
  }
  if (!missing.length) return { repaired: 0, missing: 0, checked: true };

  // THE ARCHIVE FIRST. /day consults the archive only when D1 holds nothing at
  // all, so a session with 244 of 250 minutes never looked there — while the
  // archive, written by the universe walk and repaired nightly with a 5-day
  // pull, holds 390 of 390. The minutes were already on our own side of the
  // wire. Filling from it costs one Supabase read and no upstream call.
  let repaired = 0, from2 = 'archive';
  const t = nowSec(), stmts = [];
  const want = new Set(missing);
  if (mirrorOn(env)) {
    try {
      const dayFrom = Math.floor(Date.parse(date + 'T00:00:00Z') / 1000) - 86400;
      (await archiveRead(env, sym, dayFrom, dayFrom + 3 * 86400, 3000)).forEach(r2 => {
        if (r2.date !== date || !want.has(r2.time)) return;
        stmts.push(db.prepare(UPSERT).bind(sym, r2.unix, r2.date, r2.time, r2.open, r2.high, r2.low, r2.close, r2.volume, t, t));
        want.delete(r2.time); repaired++;
      });
    } catch (e) { /* the archive being unreachable just means we try upstream */ }
  }
  // Only what the archive could not supply goes upstream, and then from the
  // 5d series: the minutes are missing precisely because the 1d intraday feed
  // omitted them, so re-asking that feed returns the same holes.
  let error = null;
  if (want.size) {
    from2 = repaired ? 'archive+upstream' : 'upstream';
    const r3 = await fetchYahoo(sym, '5d');
    error = r3.error;
    if (!error) for (const bar of r3.bars) {
      const { date: d2, time } = localDateTime(bar.unix);
      if (d2 !== date || !want.has(time)) continue;
      stmts.push(db.prepare(UPSERT).bind(sym, bar.unix, d2, time, bar.o, bar.h, bar.l, bar.c, bar.v, t, t));
      want.delete(time); repaired++;
    }
  }
  if (!stmts.length) return { repaired: 0, missing: missing.length, source: from2,
    note: error ? 'upstream error: ' + error : 'neither the archive nor upstream has them' };
  stmts.push(db.prepare(DAYS_REFRESH).bind(sym, date));
  await db.batch(stmts);
  await logEvent(env, 'info', 'gap_repaired', sym + ' ' + date + ': ' + repaired + '/' + missing.length + ' minutes from ' + from2,
    { missing: missing.slice(0, 10), source: from2 });
  return { repaired, missing: missing.length, source: from2, minutes: missing.slice(0, 20) };
}
// One nightly shard: archive up to SHARD symbols (5 days each), advance the
// cursor, publish the same slice. Called by the cron and by /archive/run, so
// nobody has to wait for the night to fill the archive.
// Per symbol: 1 fetch + up to 2 id lookups + 2 chunk writes + 2 summary
// (count, patch) = 7. Five symbols is 35, plus 4 to publish = 39 of 50.
// 24 nightly runs cover 120 symbols; a universe grown past that takes two
// nights, and 'fill the archive now' covers any size on demand.
const NIGHTLY_SHARD = 5;
async function archiveNightlyShard(env, db, ctx, cursorOverride) {
  if (!mirrorOn(env)) return null;
  const UNI = await universeList(db);
  let cursor = cursorOverride != null ? cursorOverride : await archiveCursor(db);
  if (cursor >= UNI.length) {
    cursor = 0;
    if (cursorOverride == null) {
      const pruned = await archivePrune(env);
      await logEvent(env, 'info', 'archive_pruned', 'window trimmed', pruned);
      try { const p2 = await d1Prune(db); await logEvent(env, 'info', 'd1_pruned', p2.pruned_days + ' sessions beyond ' + D1_KEEP_DAYS + ' trading days', p2); }
      catch (e) { await logEvent(env, 'warn', 'd1_prune_failed', String((e && e.message) || e)); }
    }
  }
  const slice = UNI.slice(cursor, cursor + NIGHTLY_SHARD);
  let ok = 0; const failed = [], written = {};
  for (const s2 of slice) {
    try {
      const { bars, error: fe } = await fetchYahoo(s2, '5d');
      if (fe) throw new Error(fe);
      const wr = await archiveWrite(env, s2, bars);
      written[s2] = wr.written; ok++;
    } catch (e) { failed.push(s2 + ': ' + ((e && e.message) || e)); }
  }
  if (cursorOverride == null) await archiveCursor(db, cursor + NIGHTLY_SHARD);
  // once per pass, at the wrap, the whole state goes out too
  if (cursor === 0 && ghOn(env)) { try { await publishState(env, db); } catch (e) { await logEvent(env, 'warn', 'publish_state_failed', String((e && e.message) || e)); } }
  let pub = null;
  if (ghOn(env)) {
    try { pub = await publishShard(env, db, slice); await logEvent(env, 'info', 'publish_shard', slice.length + ' symbols -> github', pub); }
    catch (e) { pub = { error: String((e && e.message) || e) }; await logEvent(env, 'warn', 'publish_failed', pub.error, { slice }); }
  }
  await logEvent(env, failed.length ? 'warn' : 'info', 'archive_pass',
    ok + '/' + slice.length + ' symbols archived, cursor ' + (cursor + NIGHTLY_SHARD) + '/' + UNI.length,
    failed.length ? { failed: failed.slice(0, 5) } : null);
  return { cursor, next: cursor + NIGHTLY_SHARD, done: cursor + NIGHTLY_SHARD >= UNI.length, universe: UNI.length,
    slice, archived: ok, failed, written, published: pub };
}

// Where the nightly pass left off, so successive cron invocations continue
// through the universe instead of all starting at the top.
// The intraday walk is separate from the nightly one: they move at different
// speeds and must not overwrite each other's position.
async function archiveIntradayCursor(db, set) {
  if (set != null) {
    await db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('archive_intraday_cursor', ?)").bind(String(set)).run();
    return set;
  }
  const r = await db.prepare("SELECT value FROM meta WHERE key = 'archive_intraday_cursor'").first();
  return r ? parseInt(r.value, 10) || 0 : 0;
}

async function archiveCursor(db, set) {
  if (set != null) {
    await db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('archive_cursor', ?)").bind(String(set)).run();
    return set;
  }
  const r = await db.prepare("SELECT value FROM meta WHERE key = 'archive_cursor'").first();
  return r ? parseInt(r.value, 10) || 0 : 0;
}

// symbol -> small integer, cached for the life of the isolate
let archiveIds = null;
// A READ must never register a symbol. archiveRead used to call this with the
// default, so looking at any unknown symbol on any page minted it a row in
// archive_symbols — CRDO, ALAB, and a typed 'WORKED' all became phantom
// registrations that way. Only a WRITE may create; a read of an unregistered
// symbol returns null and the caller returns nothing.
// The cache expires. An isolate lives for hours, and one that filled its
// cache under the old id-guessing code kept serving a wrong id for a symbol
// long after the table was corrected — ABNB's day list showed another
// symbol's sessions for exactly that reason. Five minutes bounds the damage
// of any stale mapping to five minutes.
const ARCHIVE_ID_TTL = 5 * 60 * 1000;
let archiveIdsAt = 0;
async function archiveId(env, sym, create) {
  if (create === undefined) create = true;
  if (archiveIds && Date.now() - archiveIdsAt > ARCHIVE_ID_TTL) archiveIds = null;
  if (!archiveIds) {
    archiveIdsAt = Date.now();
    const r = await sb(env, 'archive_symbols?select=id,symbol');
    archiveIds = {};
    JSON.parse(r.text).forEach(x => { archiveIds[x.symbol] = x.id; });
  }
  if (archiveIds[sym] != null) return archiveIds[sym];
  // A miss may just mean this isolate's cache predates another isolate adding
  // the symbol. Re-read once before minting a new id, or two isolates race and
  // the archive ends up with the same symbol under two ids.
  const fresh = await sb(env, 'archive_symbols?select=id,symbol');
  archiveIds = {};
  JSON.parse(fresh.text).forEach(x => { archiveIds[x.symbol] = x.id; });
  if (archiveIds[sym] != null) return archiveIds[sym];
  if (!create) return null;
  // The id is minted by Postgres, never guessed here. max(id)+1 computed in
  // two isolates at once handed the same id to two different symbols, after
  // which /days for one symbol returned the other's bars — six sessions of
  // 390 for CRDO that had never been fetched. Insert WITHOUT an id and read
  // back what the sequence assigned; on a conflict (the other isolate won)
  // read the row the other isolate made.
  const ins = await sb(env, 'archive_symbols?on_conflict=symbol', { method: 'POST',
    headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
    body: JSON.stringify([{ symbol: sym }]) });
  let row = null;
  try { const arr = JSON.parse(ins.text); row = Array.isArray(arr) ? arr[0] : null; } catch (e) { row = null; }
  if (!row || row.id == null) {
    const again = JSON.parse((await sb(env, 'archive_symbols?select=id,symbol&symbol=eq.' + sym)).text);
    row = again[0] || null;
  }
  if (!row || row.id == null) throw new Error('archive_symbols: could not obtain an id for ' + sym);
  archiveIds[sym] = row.id;
  return row.id;
}

async function archiveWrite(env, sym, bars) {
  if (!mirrorOn(env) || !bars || !bars.length) return { written: 0 };
  const id = await archiveId(env, sym);
  let written = 0;
  for (let i = 0; i < bars.length; i += 1000) {
    const chunk = bars.slice(i, i + 1000).map(b => Object.assign({ symbol_id: id }, encodeBar(b)));
    // ignore-duplicates: the archive is synced from Alpaca every night
    // (tools/archive_sync.mjs). Yahoo may only fill a minute that is not there
    // yet; it must never overwrite an Alpaca minute (2026-10-09).
    await sb(env, 'archive_bars?on_conflict=symbol_id,unix', { method: 'POST',
      headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: JSON.stringify(chunk) });
    written += chunk.length;
  }
  // keep the per-symbol summary current, so coverage never has to count bars
  try {
    const cnt = await sb(env, 'archive_bars?select=unix&symbol_id=eq.' + id + '&limit=1', { headers: { Prefer: 'count=exact' } });
    const cr = cnt.headers.get('content-range') || ''; const n = cr.indexOf('/') >= 0 ? +cr.split('/')[1] : null;
    const lo = Math.min.apply(null, bars.map(b => b.unix)), hi = Math.max.apply(null, bars.map(b => b.unix));
    if (n != null) await sb(env, 'archive_symbols?id=eq.' + id, { method: 'PATCH',
      headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ bars: n, last_unix: hi, first_unix: lo }) });
  } catch (e) { /* the summary is a convenience; the bars are already written */ }
  return { written };
}

// PostgREST caps how many rows one response may carry — 1,000 by default — and
// silently returns that many rather than erroring. Asking for 5,000 and taking
// what came back made three days look like the whole archive, and a complete
// day look partial because it was cut at the page edge. Read in pages until a
// page comes back short.
const ARCHIVE_PAGE = 1000;
// unixOnly (2026-12-14, Supabase egress): callers that only count minutes per day ask for the
// timestamp column alone — about a fifth of the bytes of a full row. Rows then carry date/time only.
let _datesMemo = null;   // /archive/dates answer, per isolate, 5 minutes
const _sessionMemo = new Map();   // /board: a finished session's archive rows, per isolate, 30 minutes
async function archiveRead(env, sym, fromUnix, toUnix, limit, unixOnly) {
  const id = await archiveId(env, sym, false);
  if (id == null) return [];              // never registered: nothing to read, nothing to create
  const want = limit || 30000;
  const out = [];
  let offset = 0;
  while (out.length < want) {
    const q = new URLSearchParams({ select: unixOnly ? 'unix' : 'unix,o,h,l,c,v', symbol_id: 'eq.' + id,
      order: 'unix.asc', limit: String(Math.min(ARCHIVE_PAGE, want - out.length)),
      offset: String(offset) });
    if (fromUnix) q.append('unix', 'gte.' + fromUnix);
    if (toUnix) q.append('unix', 'lte.' + toUnix);
    const r = await sb(env, 'archive_bars?' + q.toString());
    const page = JSON.parse(r.text);
    page.forEach(x => { if (isSessionMinute(+x.unix)) out.push(unixOnly ? Object.assign({ symbol: sym, unix: +x.unix }, localDateTime(+x.unix)) : decodeBar(x, sym)); });   // canonical rows only (v249)
    if (page.length < ARCHIVE_PAGE) break;      // short page: nothing left
    offset += page.length;
    if (offset > 200000) break;                 // never loop forever
  }
  return out;
}

// Drops whatever has fallen out of the rolling window, so storage reaches a
// steady state instead of growing until the ceiling is hit.
async function d1Prune(db) {
  // sessions older than the window, by date — one statement, no scan of rows
  const { results } = await db.prepare('SELECT DISTINCT date FROM days ORDER BY date DESC').all();
  const keep = new Set(results.slice(0, D1_KEEP_DAYS).map(r => r.date));
  const old = results.map(r => r.date).filter(d => !keep.has(d));
  let bars = 0;
  for (const d of old) {
    const r = await db.prepare('DELETE FROM bars WHERE date = ?').bind(d).run();
    bars += (r.meta && r.meta.changes) || 0;
    await db.prepare('DELETE FROM days WHERE date = ?').bind(d).run();
  }
  return { pruned_days: old.length, pruned_bars: bars, oldest_kept: results.length ? results[Math.min(results.length, D1_KEEP_DAYS) - 1].date : null };
}
async function archivePrune(env) {
  const cutoff = nowSec() - ARCHIVE_DAYS * 86400 * (7 / 5);   // calendar days for 42 trading days
  const r = await sb(env, 'archive_bars?unix=lt.' + Math.floor(cutoff),
    { method: 'DELETE', headers: { Prefer: 'count=exact,return=minimal' } });
  const cr = r.headers.get('content-range') || '';
  return { cutoff: Math.floor(cutoff), deleted: cr.indexOf('/') >= 0 ? cr.split('/')[1] : 'unknown' };
}

// ---------------------------------------------------------------- order book (Cboe)
//
// The Cboe Book Viewer publishes the top five bids and asks for each of the four
// Cboe US equity venues. That is a REAL order book, but only Cboe's share of the
// tape — ARCA, NYSE and Nasdaq are not in it, and the books are shallow. Treat
// it as one window on the market, never as the NBBO.
//
// The viewer loads its data from a JSON endpoint. The exact path has moved
// between site versions, so several known shapes are tried in order and the
// first one that parses wins; /bookprobe reports what each one returned.
const BOOK_VENUES = ['bzx', 'byx', 'edgx', 'edga'];
const BOOK_URLS = [
  function (mkt, sym) { return 'https://www.cboe.com/json/' + mkt + '/book/' + sym; },
  function (mkt, sym) { return 'https://www.cboe.com/json/' + mkt + '/book/' + sym + '.json'; },
  function (mkt, sym) { return 'https://markets.cboe.com/json/' + mkt + '/book/' + sym; },
  function (mkt, sym) { return 'https://www.cboe.com/us/equities/market_statistics/book/' + mkt + '/json/' + sym; }
];
const BOOK_HEADERS = { 'User-Agent': UA, Accept: 'application/json,text/plain,*/*', Referer: 'https://www.cboe.com/us/equities/market_statistics/book_viewer/' };

// Cboe returns rows as [price, shares] or [shares, price] depending on version;
// the side is decided by magnitude, not by position, so both shapes work.
function parseLevels(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map(function (r) {
    if (Array.isArray(r)) {
      var a = Number(r[0]), b = Number(r[1]);
      if (!isFinite(a) || !isFinite(b)) return null;
      // price carries decimals, shares are whole. When both are whole the Cboe order holds: [shares, price].
      // (The old rule "the smaller one is the price" broke on stocks above $1,000: 20 shares at 1669.)
      var price = (a % 1 !== 0 && b % 1 === 0) ? a : (b % 1 !== 0 && a % 1 === 0) ? b : b;
      var shares = price === a ? b : a;
      return { price: price, shares: Math.round(shares) };
    }
    if (r && typeof r === 'object') {
      var p = Number(r.price != null ? r.price : r.p), s = Number(r.shares != null ? r.shares : r.size);
      if (!isFinite(p) || !isFinite(s)) return null;
      return { price: p, shares: Math.round(s) };
    }
    return null;
  }).filter(Boolean).slice(0, 5);
}

async function fetchVenueBook(mkt, sym) {
  var attempts = [];
  for (var i = 0; i < BOOK_URLS.length; i++) {
    var url = BOOK_URLS[i](mkt, sym);
    try {
      var res = await fetch(url, { headers: BOOK_HEADERS });
      if (res.status !== 200) { attempts.push({ url: url, why: 'HTTP ' + res.status }); continue; }
      var txt = await res.text();
      var j;
      try { j = JSON.parse(txt); }
      catch (e) {
        // The most useful thing here is what came back instead of JSON: an
        // HTML login page and an empty body are very different problems.
        attempts.push({ url: url, why: 'not JSON', body: txt.slice(0, 120).replace(/\s+/g, ' ') });
        continue;
      }
      var d = j.data || j;
      var bids = parseLevels(d.bids || d.bid), asks = parseLevels(d.asks || d.ask);
      if (!bids.length && !asks.length) {
        attempts.push({ url: url, why: 'parsed, but no levels', keys: Object.keys(d).slice(0, 8).join(',') });
        continue;
      }
      return { venue: mkt.toUpperCase(), url: url, bids: bids, asks: asks,
        volume: d.volume != null ? d.volume : null, last: d.last_price != null ? d.last_price : null };
    } catch (e) { attempts.push({ url: url, why: 'threw: ' + String((e && e.message) || e) }); }
  }
  // Every shape failed. Saying only "no usable response" hides whether this is
  // a 403, a 404, an HTML page, or a real but empty book outside market hours.
  return { venue: mkt.toUpperCase(), error: 'no usable response', attempts: attempts, bids: [], asks: [] };
}

function summariseBook(venues) {
  var bidShares = 0, askShares = 0, bestBid = null, bestAsk = null, ok = [];
  venues.forEach(function (v) {
    if (v.error) return;
    ok.push(v.venue);
    v.bids.forEach(function (l) { bidShares += l.shares; });
    v.asks.forEach(function (l) { askShares += l.shares; });
    if (v.bids[0] && (bestBid == null || v.bids[0].price > bestBid)) bestBid = v.bids[0].price;
    if (v.asks[0] && (bestAsk == null || v.asks[0].price < bestAsk)) bestAsk = v.asks[0].price;
  });
  var tot = bidShares + askShares;
  return {
    venues_ok: ok, venues_failed: venues.filter(function (v) { return v.error; }).map(function (v) { return v.venue; }),
    bid_shares: bidShares, ask_shares: askShares,
    bid_pct: tot > 0 ? Math.round(bidShares / tot * 100) : null,
    ask_pct: tot > 0 ? 100 - Math.round(bidShares / tot * 100) : null,
    imbalance: tot > 0 ? Math.round((bidShares - askShares) / tot * 100) : null,
    best_bid: bestBid, best_ask: bestAsk,
    spread: bestBid != null && bestAsk != null ? Math.round((bestAsk - bestBid) * 10000) / 10000 : null,
    depth_levels: 5,
    coverage: 'Cboe BZX/BYX/EDGX/EDGA only — not the consolidated book (no ARCA/NYSE/Nasdaq)'
  };
}

// ---------------------------------------------------------------- bid / ask
// Latest quote per symbol from Alpaca's IEX feed (the free plan's real-time feed: ONE venue, IEX, so its
// spread can be wider than the national best), plus, for a single symbol on request, the Cboe books
// (four more venues). best = the higher bid and the lower ask across what answered. Not the consolidated NBBO.
async function quoteRoute(env, url) {
  const sp = url.searchParams;
  const syms = String(sp.get('symbols') || sp.get('symbol') || '').toUpperCase().split(/[\s,;]+/).filter(x => validSym(x)).slice(0, 200);
  if (!syms.length) return json({ error: 'symbols= required (comma separated)' }, 400);
  const out = { fetched_at: new Date().toISOString(), feed: 'iex', note: 'IEX (Alpaca, real time) + Cboe books when book=1; not the consolidated NBBO', quotes: {} };
  syms.forEach(s => { out.quotes[s] = { iex: null, cboe: null, best: null }; });
  if (env.ALPACA_KEY_ID && env.ALPACA_SECRET_KEY) {
    try {
      const AH = { 'APCA-API-KEY-ID': env.ALPACA_KEY_ID, 'APCA-API-SECRET-KEY': env.ALPACA_SECRET_KEY };
      const r = await fetch('https://data.alpaca.markets/v2/stocks/quotes/latest?feed=iex&symbols=' + encodeURIComponent(syms.map(x => x.replace(/-/g, '.')).join(',')), { headers: AH });
      const j = r.status === 200 ? await r.json() : null;
      if (!j) out.iex_error = 'HTTP ' + r.status;
      const Q = (j && j.quotes) || {};
      syms.forEach(s => { const q = Q[s.replace(/-/g, '.')]; if (!q) return;
        out.quotes[s].iex = { bid: q.bp || null, ask: q.ap || null, bid_size: q.bs != null ? q.bs : null, ask_size: q.as != null ? q.as : null, time: q.t || null }; });
    } catch (e) { out.iex_error = String((e && e.message) || e); }
  } else out.iex_error = 'Alpaca keys are not set on the Worker';
  if (sp.get('book') === '1' && syms.length === 1) {
    const venues = await Promise.all(BOOK_VENUES.map(function (m) { return fetchVenueBook(m, syms[0]); }));
    const sm = summariseBook(venues);
    out.quotes[syms[0]].cboe = { best_bid: sm.best_bid, best_ask: sm.best_ask, venues_ok: sm.venues_ok, venues_failed: sm.venues_failed,
      bid_shares: sm.bid_shares, ask_shares: sm.ask_shares, levels: venues.filter(v => !v.error).map(v => ({ venue: v.venue, bids: v.bids.slice(0, 5), asks: v.asks.slice(0, 5) })) };
  }
  syms.forEach(s => { const o = out.quotes[s], c = [];
    if (o.iex && o.iex.bid && o.iex.ask) c.push({ bid: o.iex.bid, ask: o.iex.ask, src: 'IEX' });
    if (o.cboe && o.cboe.best_bid && o.cboe.best_ask) c.push({ bid: o.cboe.best_bid, ask: o.cboe.best_ask, src: 'Cboe' });
    if (!c.length) return;
    // a single venue can show a stale or far quote (IEX bid 1600 under a 1669 market): a source whose own spread is
    // over 1% does not take part when another source is tighter; if all are wide, the tightest one is shown, flagged
    c.forEach(x => { x.w = (x.ask - x.bid) / ((x.ask + x.bid) / 2); });
    let pool = c.filter(x => x.w >= 0 && x.w <= 0.01);
    const wide = !pool.length;
    if (wide) pool = [c.slice().sort((p, q) => Math.abs(p.w) - Math.abs(q.w))[0]];
    let bid = pool[0], ask = pool[0];
    pool.forEach(x => { if (x.bid > bid.bid) bid = x; if (x.ask < ask.ask) ask = x; });
    const mid = (bid.bid + ask.ask) / 2;
    o.best = { bid: bid.bid, ask: ask.ask, bid_src: bid.src, ask_src: ask.src, spread: Math.round((ask.ask - bid.bid) * 10000) / 10000,
      spread_pct: mid > 0 ? Math.round((ask.ask - bid.bid) / mid * 100000) / 1000 : null, crossed: ask.ask < bid.bid, wide: wide,
      left_out: c.filter(x => pool.indexOf(x) < 0).map(x => x.src + ' ' + x.bid + '/' + x.ask) };
  });
  return json(out, 200, { 'Cache-Control': 'no-store' });
}

// ---------------------------------------------------------------- write

// A row is written only when it is new or one of its values changed.
// Unchanged re-fetches cost zero writes, which is what keeps 13 symbols
// polled every 5 minutes at ~5k writes/day instead of ~50k.
const UPSERT = `INSERT INTO bars (symbol, unix, date, time, open, high, low, close, volume, first_seen, updated_at, revisions)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
  ON CONFLICT(symbol, unix) DO UPDATE SET
    open = excluded.open, high = excluded.high, low = excluded.low, close = excluded.close,
    volume = excluded.volume, updated_at = excluded.updated_at, revisions = revisions + 1
  WHERE open != excluded.open OR high != excluded.high OR low != excluded.low
     OR close != excluded.close OR volume != excluded.volume`;

const DAYS_REFRESH = `INSERT INTO days (symbol, date, bars, revisions, first, last)
  SELECT symbol, date, COUNT(*), SUM(revisions), MIN(time), MAX(time)
  FROM bars WHERE symbol = ? AND date = ? AND ${CANON_SQL} GROUP BY symbol, date
  ON CONFLICT(symbol, date) DO UPDATE SET
    bars = excluded.bars, revisions = excluded.revisions, first = excluded.first, last = excluded.last`;

// Subrequest budget per symbol: 1 fetch + ceil(stmts/BATCH) D1 batches.
// Incremental: ~20 rows -> 2 subrequests. Full 5-day: ~1950 rows -> ~21.
let mirrorQueue = [], env0 = null;
async function syncSymbol(db, sym, range, { incremental = false, lastBarUnix = null, backfill = false } = {}) {
  const t = nowSec();
  const { bars: all, error } = await fetchYahoo(sym, range);
  if (error) {
    // Never auto-track a symbol that has not succeeded once: a typo would
    // otherwise become a permanent cron failure.
    await db.prepare('UPDATE symbols SET last_fetch_at = ?, last_error = ? WHERE symbol = ?').bind(t, error, sym).run();
    return { symbol: sym, rows: 0, error };
  }
  let bars = all;
  if (incremental && lastBarUnix) bars = all.filter(b => b.unix > lastBarUnix - OVERLAP_BARS * 60);

  const dates = new Set();
  const stmts = bars.map(b => {
    const { date, time } = localDateTime(b.unix);
    dates.add(date);
    return db.prepare(UPSERT).bind(sym, b.unix, date, time, b.o, b.h, b.l, b.c, b.v, t, t);
  });
  // DAYS_REFRESH re-aggregates a whole symbol-day. Running it on every sync cost
  // 118 symbols x up to 390 rows x 390 minutes = ~17.9M row reads a day against
  // a 5M limit, which is what exhausted D1 and froze BOTH pipelines mid-session.
  // The summary is only ever read by /days, /coverage and the data page, so a
  // lag of up to ten minutes on today's row is harmless; any other date, and any
  // non-incremental sync, still refreshes immediately.
  const today = localDateTime(t).date;
  const summaryWindow = Math.floor(t / 600) !== Math.floor((t - 60) / 600);   // once per 10 minutes
  // Only the live names come round every minute, so only they can afford to
  // skip nine minutes in ten. A rotating symbol is served once in about nine
  // minutes; under the same rule it hit the one-minute window about one time in
  // ten, and its day summary -- the counts on the bars page -- froze for hours
  // while the bars kept arriving. ABNB's 2 October reads "10 bars, last 09:39"
  // although D1 holds it to 13:14.
  for (const d of dates) {
    if (d === today && incremental && !summaryWindow && LIVE_SYMBOLS.has(sym)) continue;
    stmts.push(db.prepare(DAYS_REFRESH).bind(sym, d));
  }
  const last = bars.length ? bars[bars.length - 1].unix : null;
  stmts.push(db.prepare(
    'INSERT INTO symbols (symbol, added_at, last_fetch_at, last_bar_unix, last_error, last_backfill_at) VALUES (?, ?, ?, ?, NULL, ?) ' +
    'ON CONFLICT(symbol) DO UPDATE SET last_fetch_at = excluded.last_fetch_at, last_error = NULL, ' +
    'last_bar_unix = NULLIF(MAX(COALESCE(symbols.last_bar_unix, 0), COALESCE(excluded.last_bar_unix, 0)), 0), ' +
    'last_backfill_at = COALESCE(excluded.last_backfill_at, symbols.last_backfill_at)')
    .bind(sym, t, t, last, backfill ? t : null));

  // The bars are written first. The day counters and the symbol bookkeeping
  // row are only touched if a bar actually changed, so a poll that finds
  // nothing new costs zero writes instead of two per symbol per call.
  let changes = 0;
  const barStmts = stmts.slice(0, bars.length);
  for (let i = 0; i < barStmts.length; i += BATCH) {
    const res = await db.batch(barStmts.slice(i, i + BATCH));
    for (const r of res) changes += r?.meta?.changes || 0;
  }
  const bookkeeping = stmts.slice(bars.length);
  const firstContact = !lastBarUnix;
  if (changes > 0 || firstContact) {
    for (let i = 0; i < bookkeeping.length; i += BATCH) {
      const res = await db.batch(bookkeeping.slice(i, i + BATCH));
      for (const r of res) changes += r?.meta?.changes || 0;
    }
  } else {
    // Nothing changed. Record that we looked, at most once every five minutes,
    // and always clear a stale error so a recovered symbol stops reading as
    // broken.
    await db.prepare('UPDATE symbols SET last_fetch_at = ?, last_error = NULL WHERE symbol = ? AND (last_error IS NOT NULL OR last_fetch_at IS NULL OR ? - last_fetch_at > 300)')
      .bind(t, sym, t).run();
  }
  // Send the same bars to the mirror. Only when something actually changed, so
  // a quiet poll costs no upstream call here either.
  if (changes > 0 && mirrorOn(env0)) {
    // re-read what was actually stored, so the mirror carries the bookkeeping
    // columns rather than just what came off the wire
    const { results: stored } = await db.prepare(
      'SELECT unix, open, high, low, close, volume, revisions, first_seen, updated_at FROM bars WHERE symbol = ? AND unix >= ? ORDER BY unix')
      .bind(sym, bars.length ? bars[0].unix : 0).all();
    mirrorQueue.push({ sym: sym, bars: stored.map(x => ({ unix: x.unix, o: x.open, h: x.high, l: x.low, c: x.close, v: x.volume,
      revisions: x.revisions, first_seen: x.first_seen, updated_at: x.updated_at })) });
  }

  // changes includes the day counters and the symbol row when they ran.
  const overhead = (changes > 0 || firstContact) ? 1 + dates.size : 0;
  return { symbol: sym, rows: bars.length, written: Math.max(0, changes - overhead), error: null };
}

// Logs the run BEFORE doing work, so a crash mid-way (e.g. a platform limit)
// still leaves a visible 'running' row instead of silence.
async function syncMany(db, entries, range, kind, opts = {}) {
  const started = nowSec();
  const base = { reads: lifetime.reads, writes: lifetime.writes };
  const run = await db.prepare('INSERT INTO runs (started_at, kind, symbols, rows_written, status) VALUES (?, ?, ?, 0, ?) RETURNING id')
    .bind(started, kind, entries.length, 'running').first();
  const results = [];
  for (const e of entries) {
    // Sequential on purpose: parallel hits on Yahoo from one IP get throttled.
    try {
      results.push(await syncSymbol(db, e.symbol, range, { ...opts, lastBarUnix: e.last_bar_unix }));
    } catch (err) {
      results.push({ symbol: e.symbol, rows: 0, error: 'exception: ' + String(err?.message || err) });
    }
  }
  const errors = results.filter(r => r.error).map(r => `${r.symbol}: ${r.error}`);
  const written = results.reduce((a, r) => a + (r.written || 0), 0);
  const status = results.length && errors.length === results.length ? 'failed' : errors.length ? 'partial' : 'ok';
  // The closing UPDATE is itself a write and is not in the figure; everything
  // the run did before it is. On a day the write budget is spent this UPDATE is
  // refused like any other write, so the cost goes unrecorded exactly when it
  // matters most -- the account dashboard remains the authority on those days.
  const d1Reads = lifetime.reads - base.reads, d1Writes = lifetime.writes - base.writes;
  const errText = errors.length ? errors.join(' | ') : null;
  const closeRun = db.prepare('UPDATE runs SET finished_at = ?, status = ?, rows_written = ?, errors = ?, d1_reads = ?, d1_writes = ? WHERE id = ?')
    .bind(nowSec(), status, written, errText, d1Reads, d1Writes, run.id);
  const closeRunPlain = () => db.prepare('UPDATE runs SET finished_at = ?, status = ?, rows_written = ?, errors = ? WHERE id = ?')
    .bind(nowSec(), status, written, errText, run.id).run();
  // And into the day's usage row, which is what every budget guard reads. The
  // daily meter is flushed only from the fetch handler, so the cron -- by far
  // the largest consumer -- never reached it: on 6 October the guard graded
  // the day "normal" at 11,963 reads while Cloudflare counted 6.1M reads and
  // 135k writes. Nothing stopped the cron at 75% or 90%; it ran into the wall,
  // and every read that tried to top up broke with it. One write per run puts
  // the cron's real cost where the guards look. The same rows are taken back
  // out of this isolate's in-memory meter so a later flush cannot count them
  // twice.
  // Sent in the same batch as the run's own UPDATE: no extra round trip.
  // Until the schema upgrade has gone through, the cost columns do not exist;
  // the run is then closed the old way rather than left 'running'.
  try {
    if (kind === 'cron') {
      await db.batch([closeRun, db.prepare(`INSERT INTO usage (day, reads, writes, queries) VALUES (?, ?, ?, 0)
        ON CONFLICT(day) DO UPDATE SET reads = reads + excluded.reads, writes = writes + excluded.writes`)
        .bind(utcDay(), d1Reads, d1Writes + 2)]);
      meter.reads = Math.max(0, meter.reads - d1Reads);
      meter.writes = Math.max(0, meter.writes - d1Writes);
      meter.dirty = Math.max(0, meter.dirty - d1Reads - d1Writes);
    } else {
      await closeRun.run();
    }
  } catch (e) {
    if (!/no such column/i.test(String((e && e.message) || e))) throw e;
    await closeRunPlain();
  }
  return { kind, run_id: run.id, status, started_at: started, rows_written: written, d1_reads: d1Reads, d1_writes: d1Writes, results };
}

// ---------------------------------------------------------------- read

function toCsvRows(sym, rows) {
  const avg = rows.length ? rows.reduce((s, r) => s + r.volume, 0) / rows.length : 0;
  return rows.map(r => {
    const range = r.high - r.low;
    const pct = x => (range > 0 ? rnd((x / range) * 100, 1) : 0);
    const dir = r.close > r.open ? 'BULL' : r.close < r.open ? 'BEAR' : 'FLAT';
    return [sym, r.date, r.time, r.open, r.high, r.low, r.close, r.volume, dir,
      pct(Math.abs(r.close - r.open)), pct(r.high - Math.max(r.open, r.close)),
      pct(Math.min(r.open, r.close) - r.low), rnd(range, 4), avg > 0 ? rnd(r.volume / avg, 2) : 0].join(',');
  });
}
// Reading a whole session costs ~390 row reads. The radar refreshes every
// minute, so it asks for `since` and gets only what it does not already hold.
// A read that also tops up. The top-up is a write, and a write can be refused --
// on 6 October D1's daily write limit was spent at 19:35 UTC while the usage
// meter, blind to the cron, still graded writes "normal". Every /day read of a
// stale symbol then threw, the whole request returned 500, and the bars page
// showed today as empty for every symbol although the bars were stored. A
// failed top-up now leaves the stored day to be served, and says why.
async function topUp(db, sym, opts) {
  try { return await syncSymbol(db, sym, '1d', opts); }
  catch (e) { return { symbol: sym, rows: 0, error: 'top-up refused: ' + String((e && e.message) || e).slice(0, 160) }; }
}

const readDay = async (db, sym, date, since) =>
  since
    ? (await db.prepare('SELECT * FROM bars WHERE symbol = ? AND date = ? AND unix > ? AND ' + CANON_SQL + ' ORDER BY unix').bind(sym, date, since).all()).results
    : (await db.prepare('SELECT * FROM bars WHERE symbol = ? AND date = ? AND ' + CANON_SQL + ' ORDER BY unix').bind(sym, date).all()).results;

// ---------------------------------------------------------------- http

const H = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', 'X-Build': BUILD };
const json = (o, status = 200, extra = {}) => new Response(JSON.stringify(o, null, 2), { status, headers: { ...H, 'Content-Type': 'application/json', ...extra } });
const text = (s, status = 200, extra = {}) => new Response(s, { status, headers: { ...H, 'Content-Type': 'text/plain; charset=utf-8', ...extra } });
const validSym = s => /^[A-Z0-9.\-]{1,10}$/.test(s);
// /archive-bars and its /xa/* data: the Supabase archive only, never D1.
const xaHandle = makeArchiveRoutes({ sb, json, H, validSym, isSessionMinute, localDateTime, authorized: (req, url, env) => authorized(req, url, env), ghOn: env => ghOn(env), gh: (env, path, init) => gh(env, path, init) });
const intParam = (params, name) => { const v = parseInt(params.get(name), 10); return Number.isFinite(v) && v > 0 ? v : null; };

function authorized(req, url, env) {
  if (!env?.API_KEY) return true;                       // not configured yet: open
  const k = url.searchParams.get('key') || req.headers.get('X-Api-Key');
  return k === env.API_KEY;
}

// exposed for tests only
const __test_d1Prune = d1Prune;
const __test_fetchYahoo = fetchYahoo;
const __test_localDateTime = localDateTime;
const V2_SWEEP_CRON = '7 2 * * *';
const V2_CRONS = new Set(['* 12-22 * * *', V2_SWEEP_CRON]);

export default {
  __test_d1Prune, __test_fetchYahoo, __test_localDateTime,
  // Any uncaught error becomes Cloudflare's opaque 1101 page, which says
  // nothing. Wrap the whole handler so a failure returns the actual message,
  // the route and the stack instead.
  async fetch(req, env, ctx) {
    try {
      reqStart();
      env0 = env;                       // syncSymbol needs it to know whether to mirror
      const res = await handle(req, env, ctx);
      // Every response states what it cost. A single expensive endpoint can no
      // longer hide inside a daily total.
      try {
        res.headers.set('X-Rows-Read', String(reqMeter.reads));
        res.headers.set('X-Rows-Written', String(reqMeter.writes));
        res.headers.set('X-Queries', String(reqMeter.queries));
        if (reqMeter.top.length) {
          const worst = reqMeter.top.slice().sort((a, b) => b.rows - a.rows)[0];
          res.headers.set('X-Top-Query', worst.rows + ' rows: ' + worst.sql);
        }
      } catch (e) { /* immutable headers on some responses */ }
      if (mirrorQueue.length) {
        const q = mirrorQueue; mirrorQueue = [];
        ctx.waitUntil((async () => {
          const m = await mirrorFlush(env, q);
          if (m.error) await logEvent(env, 'warn', 'mirror_failed', m.error,
            { unsent_rows: m.unsent_rows, of_rows: m.of_rows, symbols: m.symbols, posts: m.posts });
        })());
      }
      if (env.DB) {
        const snapshot = { reads: reqMeter.reads, writes: reqMeter.writes, queries: reqMeter.queries, top: reqMeter.top.slice() };
        const routeName = routeOf(new URL(req.url).pathname);
        ctx.waitUntil((async () => {
          tallyRoute(routeName, snapshot);
          const d = metered(env.DB);
          await flushRoute(d);
          await flushUsage(d);
          if (snapshot.reads >= 20000) {
            await logEvent(env, 'warn', 'expensive_request', routeName + ' read ' + snapshot.reads + ' rows',
              { reads: snapshot.reads, top: snapshot.top.sort((a, b) => b.rows - a.rows).slice(0, 3) });
          }
        })());
      }
      return res;
    } catch (e) {
      const msg = String((e && e.message) || e);
      const quota = /exceeded|limit/i.test(msg);
      // Recorded in KV, which survives a dead D1.
      ctx.waitUntil(logEvent(env, quota ? 'quota' : 'error', quota ? 'd1_limit' : 'exception', msg,
        { path: new URL(req.url).pathname, stack: e && e.stack ? String(e.stack).split('\n').slice(1, 4) : null }));
      return new Response(JSON.stringify({
        error: true, where: 'worker.fetch', path: new URL(req.url).pathname,
        message: String((e && e.message) || e),
        stack: e && e.stack ? String(e.stack).split('\n').slice(0, 6) : null,
        time: new Date().toISOString()
      }, null, 2), { status: 500, headers: { ...H, 'Content-Type': 'application/json' } });
    }
  },

  async scheduled(event, env, ctx) {
    // V2 runs on its own trigger and returns before any legacy code, so legacy
    // cron behaviour — including its event log — is byte-for-byte unchanged.
    if (V2_CRONS.has(event.cron)) {
      try {
        const db = env.DB;
        if (!db) return;
        const nightly = event.cron === V2_SWEEP_CRON;
        if (nightly) await v2Sweep(db, env, {});
        else await v2Tick(db, env, { trigger: event.cron, ctx });
      } catch (e) { console.log('v2 cron failed: ' + String((e && e.message) || e)); }
      return;
    }

    // Log the INVOCATION, not just the failure. With only failures recorded
    // there is no way to tell a cron that never fired from one that fired and
    // stood down — and that is exactly the question when the run counter has
    // not moved all day.
    try { await logEvent(env, 'info', 'cron_fired', event.cron || 'unknown', { at: new Date().toISOString() }); }
    catch (e) { /* the log must never break the run */ }
    try {
      await scheduledRun(event, env, ctx);
    } catch (e) {
      const msg = String((e && e.message) || e);
      await logEvent(env, /exceeded|limit/i.test(msg) ? 'quota' : 'error', 'cron_failed', msg, { cron: event.cron });
    }
  }
};

// ---------------------------------------------------------------- self-drive
//
// The cron has not fired since 2 September and I cannot see the dashboard to
// find out why. But the Worker receives requests constantly, and any one of
// them can notice that collection has fallen behind and do it in the
// background. This makes the schedule a convenience rather than a dependency:
// if the trigger comes back, this stays idle because the data is already fresh.
//
// Guards, because a request-driven collector is exactly how a runaway loop
// starts: only during the session, only when the last bar is genuinely stale,
// never more than once per interval across all requests, and never when the
// budget is tight.
// One minute during the session. Five was chosen when this was a fallback for a
// broken schedule; it IS the schedule now, and on a one-minute feed a five
// minute gap means the newest bar is routinely older than the three minutes the
// entry gate allows — the screen would show "delayed" as its normal state.
const SELF_DRIVE_MIN_GAP = 60;
async function selfDriveIfStale(db, env, ctx, budget) {
  try {
    if (!marketOpen()) return null;
    // Only a truly spent budget stops collection. 'frugal' exists to stop
    // expensive optional work; bars are not optional, and skipping them is how
    // a cautious meter turns into a screen with no data.
    if (budget && budget.tier === 'frozen') return null;

    // One collection at a time, enforced in D1 so concurrent requests cannot
    // each start their own.
    const t = nowSec();
    const last = await db.prepare("SELECT value FROM meta WHERE key = 'self_drive_at'").first();
    const lastAt = last ? parseInt(last.value, 10) || 0 : 0;
    if (t - lastAt < SELF_DRIVE_MIN_GAP) return null;

    // Is anything actually behind? The STALEST tracked symbol decides, not the
    // freshest. This used MAX over every symbol, so one fresh symbol — AAPL,
    // refreshed because someone opened /view/AAPL — made collection look
    // healthy, and self-drive returned having done nothing while NVDA sat an
    // hour behind. One fresh symbol hid every stale one: that is the
    // half-fresh, half-stale split, 4 minutes for symbols someone had viewed
    // and 52 for the rest.
    //
    // Restricted to TRACKED symbols that traded today, so a dead or delisted
    // symbol whose last bar is days old cannot pin this open and fire it every
    // minute forever.
    // trackedSymbols already returns each symbol's last_bar_unix, so the stalest
    // one is computed here with no second query. (The first attempt bound these
    // row objects straight into an IN (...) clause — they are objects, not
    // strings — and matched nothing; the test suite caught it before it
    // shipped.)
    const tracked = await trackedSymbols(db, env);
    if (!tracked.length) return null;
    const live = tracked.map(x => x.last_bar_unix).filter(u => u && u > t - 86400);
    const oldest = live.length ? Math.min(...live) : 0;
    const newest = live.length ? Math.max(...live) : 0;
    if (oldest && t - (oldest + 60) < 45) return null;

    await db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('self_drive_at', ?)").bind(String(t)).run();
    ctx.waitUntil((async () => {
      try {
        const res = await syncMany(db, tracked, '1d', 'self-drive', { incremental: true });
        await logEvent(env, 'info', 'self_drive', 'collected ' + tracked.length + ' symbols because the schedule had not',
          { stalest_behind_seconds: oldest ? t - oldest : null, freshest_behind_seconds: newest ? t - newest : null,
            rows: (res && res.rows) || null });
      } catch (e) {
        await logEvent(env, 'error', 'self_drive_failed', String((e && e.message) || e));
      }
    })());
    return { started: true, behind: newest ? t - newest : null };
  } catch (e) { return null; }
}

async function handle(req, env, ctx) {
  {
    // These answer without touching D1 on purpose: they must work when the
    // database is the thing that is broken.
    const url0 = new URL(req.url);
    const early = url0;
    const p0 = early.pathname.split('/').filter(Boolean);
    if (p0[0] === 'log') {
      const d = parseInt(early.searchParams.get('days'), 10);
      return json(await readLog(env, Number.isFinite(d) && d > 0 ? Math.min(d, LOG_KEEP_DAYS) : 7));
    }
    if (p0[0] === 'logtest') {
      const ok = await logEvent(env, 'info', 'manual_test', 'written from /logtest');
      return json({ wrote: ok, kv_bound: !!env.LOG,
        note: ok ? 'check /log' : (env.LOG ? 'write failed or daily cap reached' : 'bind a KV namespace named LOG') });
    }
    // Browsers request this on every page load. It has nothing to do with the
    // database, and answering it through the D1 path was quietly spending the
    // read budget on an icon — found by the KV log, which recorded two D1
    // quota failures whose path was /favicon.ico.
    // V2 pipeline (docs/V2_ARCHITECTURE.md). Mounted before the legacy preamble
    // so it shares no metering, no quota gate and no code path with the old
    // ingestion. Nothing under /v2 writes to a legacy table.
    if (p0[0] === 'v2') {
      try { return await handleV2(req, env, ctx, p0.slice(1), url0); }
      catch (e) { return json({ error: true, where: 'v2', message: String((e && e.message) || e) }, 500); }
    }
    if (p0[0] === 'favicon.ico') return new Response(null, { status: 204, headers: { 'Cache-Control': 'public, max-age=86400' } });
    // The archive page and its data read Supabase only, so they live here, before
    // any D1 work: they keep working when D1's daily quota is spent.
    if (p0[0] === 'archive-bars') return new Response(ARCHIVE_BARS_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    // /bars is the Supabase page too (2026-10-07, owner's decision): the old
    // D1-backed page went blank whenever D1's daily read quota ran out. The
    // /bars/<sub> data routes below are untouched for the pages that use them.
    // "בדיקת DB": the database only (Supabase via /xa/db/*), no D1, no Yahoo, no Alpaca
    // /core: the CORE list (fundamentals screen), a static page with its data embedded
    // /core/state(.csv): the nightly current state (tools/core/state.py, workflow core-state),
    // read from the repo through the GitHub API (no CDN cache), like /xa/scan
    if (p0[0] === 'core' && (p0[1] === 'state' || p0[1] === 'state.csv') && p0.length === 2) {
      const file = p0[1] === 'state' ? 'current_state.json' : 'current_state_latest.csv';
      const r = await coreFetch(env, file);
      if (r.status !== 200) return json(r.status === 404 ? { error: 'state not available yet', upstream: 404 } : { error: 'server error reading the nightly state', upstream: r.status, token_rejected: !!r.tokenRejected }, 503);
      return new Response(await r.text(), { headers: { ...H, 'Content-Type': file.endsWith('.csv') ? 'text/csv; charset=utf-8' : 'application/json',
        ...(file.endsWith('.csv') ? { 'Content-Disposition': 'attachment; filename="current_state.csv"' } : {}) } });
    }
    // /core/file/<name>: the other nightly files for the "חבילה" tab (earnings calendar, trade log, state history)
    if (p0[0] === 'core' && p0[1] === 'file' && p0.length >= 3) {
      const name = p0.slice(2).join('/');
      if (!/^(earnings\.json|trade_log\.json|analysts_latest\.json|insiders\.json|cyclical\.json|news_he\.json|analyst_scores\.json|estimates\.json|review\/[A-Z0-9.\-]{1,10}\.json|history|history\/state_\d{4}-\d{2}-\d{2}\.csv)$/.test(name)) return json({ error: 'unknown file' }, 404);
      if (name === 'history') {
        let list = null, st = 0;
        if (ghOn(env)) { try { const l = await gh(env, '/contents/core/history?ref=main'); st = l.status; if (l.status === 200) list = l.json; } catch (e) { /* token rejected: unauthenticated below */ } }
        if (!list) {
          // token missing or rejected: the repository is public, so the unauthenticated API lists it too
          const u = await fetch('https://api.github.com/repos/Liornim/spmo-market-bridge/contents/core/history?ref=main', { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'spmo-market-bridge' } });
          st = u.status; if (u.status === 200) list = await u.json();
        }
        if (!list) return json({ error: 'server error listing the history', upstream: st }, 503);
        return json({ files: (list || []).map(x => x.name).filter(n => /^state_.*\.csv$/.test(n)).sort() });
      }
      const r = await coreFetch(env, name);
      if (r.status !== 200) return name === 'trade_log.json' && r.status === 404 ? json({ updated: null, entries: [] }) : json({ error: r.status === 404 ? 'not available yet' : 'server error reading the file', upstream: r.status }, 503);
      return new Response(await r.text(), { headers: { ...H, 'Content-Type': name.endsWith('.csv') ? 'text/csv; charset=utf-8' : 'application/json' } });
    }
    // POST /core/log: add or delete one entry of the trade/decision log (core/trade_log.json, committed through the GitHub API)
    if (p0[0] === 'core' && p0[1] === 'log' && p0.length === 2 && req.method === 'POST') {
      // owner's decision 14.10: no trade log for now, and the repo is public: closed outright until private storage exists
      return json({ error: 'the trade log is disabled (decision 14.10: no log for now; the repository is public)' }, 410);
      // the log holds amounts and portfolio %: never writable without a configured key
      if (!env || !env.API_KEY) return json({ error: 'API_KEY secret is not set on the Worker: the trade log stays closed until it is' }, 503);
      if (!authorized(req, url0, env)) return json({ error: 'API key required' }, 401);
      if (!ghOn(env)) return json({ error: 'GH_TOKEN / GH_REPO not configured on the Worker' }, 503);
      let body; try { body = await req.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
      const path = '/contents/core/trade_log.json';
      for (let attempt = 0; attempt < 3; attempt++) {
        const cur = await gh(env, path + '?ref=main');
        let log = { updated: null, entries: [] };
        if (cur.status === 200 && cur.json.content) {
          const bin = atob(cur.json.content.replace(/\n/g, '')); const u = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
          try { log = JSON.parse(new TextDecoder().decode(u)); } catch (e) { /* keep empty */ }
        }
        const now = new Date().toISOString();
        if (body.delete) log.entries = log.entries.filter(e => e.id !== body.delete);
        else if (body.entry && typeof body.entry === 'object') {
          const e = {}; for (const [k, v] of Object.entries(body.entry)) if (/^[a-z_0-9]{1,40}$/.test(k)) e[k] = typeof v === 'string' ? v.slice(0, 2000) : v;
          e.id = e.id || ('t' + Date.now().toString(36)); e.logged_at = now;
          const i = log.entries.findIndex(x => x.id === e.id); if (i >= 0) log.entries[i] = e; else log.entries.push(e);
        } else return json({ error: 'send {entry:{...}} or {delete:id}' }, 400);
        log.updated = now;
        const bytes = new TextEncoder().encode(JSON.stringify(log, null, 1) + '\n'); let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        const put = { message: 'core: trade log ' + (body.delete ? 'delete' : 'entry'), branch: 'main', content: btoa(bin) };
        if (cur.status === 200 && cur.json.sha) put.sha = cur.json.sha;
        const r = await fetch('https://api.github.com/repos/' + env.GH_REPO + path, { method: 'PUT', body: JSON.stringify(put),
          headers: { Authorization: 'Bearer ' + env.GH_TOKEN, Accept: 'application/vnd.github+json', 'User-Agent': 'bars-vault', 'Content-Type': 'application/json' } });
        if (r.status === 409 || r.status === 422) continue;
        if (r.status >= 300) return json({ error: 'github write failed', github: r.status }, 502);
        return json({ ok: true, updated: now, entries: log.entries.length });
      }
      return json({ error: 'conflict, try again' }, 409);
    }
    // /today: the daily decision table (today.html): nightly state + today's minute bars, computed in the page
    if (p0[0] === 'today' && p0.length === 1) return new Response(TODAY_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    if (p0[0] === 'core' && p0.length === 1) return new Response(CORE_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    if (p0[0] === 'dbcheck' && p0.length === 1) return new Response(DB_CHECK_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    if (p0[0] === 'bars' && p0.length === 1) return new Response(ARCHIVE_BARS_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    if (p0[0] === 'auth' && p0.length === 1) return json({ key_required: !!(env && env.API_KEY),
      note: env && env.API_KEY ? 'pass it as X-API-Key or ?key=' : 'API_KEY secret not set: write routes are open' });
    if (p0[0] === 'xa') {
      try { return await xaHandle(env, p0.slice(1), url0, req); }
      catch (e) { return json({ error: true, where: 'xa', message: String((e && e.message) || e) }, 500); }
    }
    // Static pages are served before any D1 work for the same reason.
    if (p0[0] === 'radar') return new Response(RADAR_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    if (p0[0] === 'scan') return new Response(SCAN_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    if (p0[0] === 'data') return new Response(DATA_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    if (p0[0] === 'db') return new Response(DB_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    if (p0[0] === 'view') {
      if (p0[1] && !validSym(p0[1].toUpperCase())) return json({ error: 'bad symbol' }, 400);
      return new Response(VIEW_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    }
    // Bid / Ask, no database. /quote?symbols=A,B (Alpaca IEX latest quotes, one request for all symbols)
    // and &book=1 (one symbol: also the Cboe BZX/BYX/EDGX/EDGA books, best level and 5 levels each).
    if (p0[0] === 'quote') return await quoteRoute(env, url0);
    if ((p0[0] === 'book' || p0[0] === 'bookprobe') && p0[1] && validSym(p0[1].toUpperCase()) && !env.DB) {
      const s1 = p0[1].toUpperCase();
      const venues = await Promise.all(BOOK_VENUES.map(function (m) { return fetchVenueBook(m, s1); }));
      if (p0[0] === 'bookprobe') return json({ symbol: s1, tried: BOOK_URLS.map(function (f) { return f('bzx', s1); }), market_open: marketOpen(),
        venues: venues.map(function (v) { return { venue: v.venue, ok: !v.error, url: v.url || null, bids: v.bids.length, asks: v.asks.length, error: v.error || null, attempts: v.attempts || null }; }) });
      return json({ symbol: s1, fetched_at: new Date().toISOString(), source: 'cboe-book-viewer', summary: summariseBook(venues), venues: venues });
    }
    const db = env.DB ? metered(env.DB) : null;
    // D1 was removed on 2026-10-19 (wrangler.toml has no D1 binding and no cron): every route below this line
    // read or wrote the old D1 store. Candles live in Supabase/R2 (/bars, /xa/...), the daily state in GitHub (/core).
    if (!db) return json({ error: 'D1 removed', removed: '2026-10-19', path: url0.pathname,
      note: 'this route used the old D1 database, which is no longer bound. Use /bars (Supabase + R2 history), /today and /core.' }, 410);

    // Everything below touches the database, so the budget is checked once here
    // rather than route by route.
    if (rateExceeded(env)) {
      const cap = Number(env.RATE_PER_MIN || RATE_PER_MIN_DEFAULT);
      ctx.waitUntil(logEvent(env, 'warn', 'rate_limited', 'more than ' + cap + ' D1 requests in a minute', { path: url0.pathname }));
      return json({ error: 'too many requests', limit_per_minute: cap,
        note: 'this cap exists so a runaway loop cannot drain the daily database budget' }, 429);
    }
    await ensureSchema(db);
    const budget = await usageToday(db);
    if (budget.tier === 'warn') ctx.waitUntil(logEvent(env, 'warn', 'budget_warn', 'past ' + Math.round(TIER_WARN * 100) + '% of the daily budget',
      { reads: budget.reads, read_pct: budget.read_pct, writes: budget.writes, write_pct: budget.write_pct }));

    const url = new URL(req.url);
    const [route, a, b] = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

    // If collection has fallen behind, start it in the background — but only
    // from the routes that actually want fresh bars. Hanging it off EVERY
    // request meant /log and /selfcheck could start a collection, which is both
    // surprising and untestable.
    if ((route === 'board' || route === 'radar' || route === 'tick') && env.SELF_DRIVE !== 'off') {
      ctx.waitUntil(selfDriveIfStale(db, env, ctx, budget));
    }

    // A heartbeat that reads NOTHING. The keepalive used to call /board without
    // a cursor, which is a full read of every tracked symbol's whole day —
    // ~7,700 rows a minute, ~3.2M over a session, and the reason the account
    // hit 75% of the daily row-read limit. Waking the collector needs no data
    // at all.
    if (route === 'tick') {
      return json({ ok: true, market_open: marketOpen(), at: new Date().toISOString(),
        note: 'heartbeat only — this route reads no rows' });
    }
    const sym = a ? a.toUpperCase() : null;
    const asJson = url.searchParams.get('format') === 'json';
    const t = nowSec();

    if (!route) {
      const syms = await trackedSymbols(db, env);
      const last = await db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT 1').first();
      return json({ ok: true, time: new Date().toISOString(), today_et: todayLocal(), tracked: syms.map(s => s.symbol),
        auth: env?.API_KEY ? 'writes require key' : 'OPEN — set the API_KEY secret', last_run: last,
        usage: ['/radar', '/scan', '/watch', '/daily/NVDA', '/data', '/board', '/db', '/log', '/mirror', '/export/NVDA', '/table/symbols', '/view/NVDA', '/book/NVDA', '/selfcheck', '/status', '/days/NVDA', '/day/NVDA', '/day/NVDA/2026-08-31', '/sync', '/sync/NVDA', '/backfill/NVDA'] });
    }


    if (route === 'migrate') {
      if (!authorized(req, url, env)) return json({ error: 'API key required' }, 401);
      return json(await buildIndexes(db, env, url.searchParams.get('force') === '1'));
    }

    // ---------------------------------------------------------------- /diag
    // A data-integrity trace, not a feature. For each symbol it puts the
    // AUTHORITATIVE daily candle from the provider beside the value the scanner
    // derives by aggregating 1-minute bars, and reports where they diverge.
    // The authoritative daily candles for a symbol: served from D1, refreshed
    // from the provider when the newest completed session is missing.
    if (route === 'daily' && sym && validSym(sym)) {
      try { await db.prepare(DAILY_SCHEMA).run(); } catch (e) { /* already there */ }
      const want = intParam(url.searchParams, 'days') || 30;
      let { results } = await db.prepare(
        'SELECT date, open, high, low, close, volume, adjclose, fetched_at FROM daily_bars WHERE symbol = ? ORDER BY date DESC LIMIT ?')
        .bind(sym, want).all();
      // Refresh when the last completed session is not held. Never inside a
      // budget squeeze, and never for today — today's daily candle is still forming.
      const needed = lastCompletedSession();
      let fetched = 0, err = null, skipped = null;
      const have = new Set(results.map(r2 => r2.date));
      // Without a cooldown this refetches on EVERY request whenever the provider
      // does not carry the session we ask for — a holiday, a symbol that did not
      // trade, or simply a day the feed has not published yet. One attempt per
      // half hour is enough to pick it up and cannot become a loop.
      const lastTry = results.reduce((m, r2) => Math.max(m, r2.fetched_at || 0), 0);
      const cooled = nowSec() - lastTry > 1800;
      if (!have.has(needed) && !cooled && results.length) skipped = 'refreshed recently; next attempt after 30 minutes';
      if (!have.has(needed) && (cooled || !results.length) && budget.tier !== 'frugal' && budget.tier !== 'frozen'
          && url.searchParams.get('norefresh') !== '1') {
        try {
          const bars = await fetchDaily(sym, '3mo');
          fetched = await storeDaily(db, sym, bars);
          results = (await db.prepare(
            'SELECT date, open, high, low, close, volume, adjclose, fetched_at FROM daily_bars WHERE symbol = ? ORDER BY date DESC LIMIT ?')
            .bind(sym, want).all()).results;
        } catch (e) { err = String((e && e.message) || e); }
      }
      // The stamp has to move even when the provider returned nothing for the
      // day we wanted, or the cooldown never starts.
      if (fetched === 0 && err === null && !have.has(needed) && (cooled || !results.length)) {
        try { await db.prepare('UPDATE daily_bars SET fetched_at = ? WHERE symbol = ?').bind(nowSec(), sym).run(); }
        catch (e) { /* nothing stored yet */ }
      }
      return json({ symbol: sym, days: results.length, refreshed: fetched, error: err,
        skipped: skipped, last_completed_session: needed,
        has_last_session: have.has(needed) || results.some(r2 => r2.date === needed),
        source: 'provider daily candles — official open/close and consolidated volume',
        bars: results.slice().reverse() });
    }

    // ---------------------------------------------------------------- /audit
    //
    // Invariants checked against the LIVE data, not against fixtures. Every
    // failure found by hand today was invisible to 11,000 unit tests because
    // those test the code against assumptions I wrote myself — when the
    // assumption was wrong, the test agreed with the bug. These check things
    // that cannot be true regardless of what I assumed.
    if (route === 'audit') {
      // A diagnostic must never become the heaviest thing running. One real run
      // every two minutes; anything sooner gets the stored verdict.
      const AUDIT_GAP = 120;
      const cached = await db.prepare("SELECT value FROM meta WHERE key = 'audit_result'").first();
      const cachedAt = await db.prepare("SELECT value FROM meta WHERE key = 'audit_at'").first();
      const lastAudit = cachedAt ? parseInt(cachedAt.value, 10) || 0 : 0;
      if (cached && nowSec() - lastAudit < AUDIT_GAP && url.searchParams.get('force') !== '1') {
        const c = JSON.parse(cached.value);
        c.cached_seconds = nowSec() - lastAudit;
        return json(c);
      }
      const only = (url.searchParams.get('symbols') || '').split(',').map(s => s.trim().toUpperCase()).filter(validSym);
      const syms = only.length ? only : (await trackedSymbols(db, env)).map(s => s.symbol);
      const date = url.searchParams.get('date') || todayLocal();
      const findings = [];
      const fail = (sev, sym2, what, detail) => findings.push({ severity: sev, symbol: sym2, check: what, detail: detail });

      let checked = 0;
      // Reading every bar of every symbol is 25 x ~350 rows plus the scan cost —
      // measured at 42,000 reads a run, a quarter of the daily budget across 31
      // runs. The invariants that need every bar (duplicates, OHLC sanity, VWAP
      // range) can be answered from a sample of the day plus the day's own
      // counters, and the ones that matter most — coverage, staleness — need
      // only the first and last bar.
      // Full scan by default. Sampling would miss a single corrupt bar, which is
      // the check that matters most; the fix for the cost was making this manual,
      // not making it weaker. ?sample=N thins it when a day is unusually large.
      const SAMPLE = Math.max(1, intParam(url.searchParams, 'sample') || 1);
      for (const s2 of syms.slice(0, 25)) {
        const { results: rows } = await db.prepare(
          'SELECT unix, date, time, open, high, low, close, volume FROM bars WHERE symbol = ? AND date = ? AND (unix % ?) = 0 ORDER BY unix')
          .bind(s2, date, SAMPLE * 60).all();
        if (!rows.length) continue;
        checked++;

        // 1. no minute may appear twice
        const seen = {}, dupes = [];
        rows.forEach(r2 => { if (seen[r2.unix]) dupes.push(r2.time); seen[r2.unix] = 1; });
        if (dupes.length) fail('CRITICAL', s2, 'duplicate bars',
          dupes.length + ' repeated minutes, first at ' + dupes[0]);

        // 2. every bar must belong to the day it is filed under
        const wrongDay = rows.filter(r2 => localDateTime(r2.unix).date !== r2.date);
        if (wrongDay.length) fail('CRITICAL', s2, 'bar filed under the wrong date',
          wrongDay.length + ' bars, first ' + wrongDay[0].time + ' stored as ' + wrongDay[0].date);

        // 3. OHLC must be internally consistent
        const badOhlc = rows.filter(r2 => r2.high < r2.low || r2.high < r2.open || r2.high < r2.close
          || r2.low > r2.open || r2.low > r2.close);
        if (badOhlc.length) fail('CRITICAL', s2, 'impossible OHLC',
          badOhlc.length + ' bars, first at ' + badOhlc[0].time);

        // 4. VWAP cannot fall outside the range of the bars it averages
        let pv = 0, vv = 0, hi = -Infinity, lo = Infinity;
        rows.forEach(r2 => { const tp = (r2.high + r2.low + r2.close) / 3;
          pv += tp * r2.volume; vv += r2.volume; hi = Math.max(hi, r2.high); lo = Math.min(lo, r2.low); });
        const vwap = vv > 0 ? pv / vv : null;
        if (vwap != null && (vwap < lo - 0.005 || vwap > hi + 0.005))
          fail('CRITICAL', s2, 'VWAP outside the session range',
            'vwap ' + vwap.toFixed(2) + ' vs range ' + lo.toFixed(2) + '-' + hi.toFixed(2));

        // Coverage is judged against the day's own counter, not the sample.
        const dayRow = await db.prepare('SELECT bars, first, last FROM days WHERE symbol = ? AND date = ?')
          .bind(s2, date).first();
        // 5. the session must start at the open once it is under way
        const first = (dayRow && dayRow.first) || rows[0].time;
        const last = (dayRow && dayRow.last) || rows[rows.length - 1].time;
        const toMin = t => (+t.slice(0, 2)) * 60 + (+t.slice(3));
        const expected = Math.max(1, toMin(last) - toMin('09:30') + 1);
        const held = (dayRow && dayRow.bars) || rows.length * SAMPLE;
        const cov = Math.round(held / expected * 100);
        if (first > '09:35') fail('HIGH', s2, 'session does not start at the open',
          'first bar ' + first + ', missing ' + (toMin(first) - toMin('09:30')) + ' minutes');
        else if (cov < 85) fail('HIGH', s2, 'gaps inside the session',
          held + ' bars of ' + expected + ' expected (' + cov + '%)');

        // 6. a stored day must not claim more bars than a session has
        if (held > 391) fail('HIGH', s2, 'more bars than a session can contain', held + ' bars');

        // 7. prices must be plausible against the previous session.
        //
        // This used to run `SELECT close ... WHERE symbol = ? AND date < ?
        // ORDER BY unix DESC LIMIT 1`, which no index serves: it scanned 4,687
        // rows per symbol, so ONE audit read 99,000 rows and the worst read
        // 245,212. The check meant to protect the database became its largest
        // consumer — the same mistake that exhausted the budget on 2 September.
        //
        // The previous close is already in the days table, which is one row per
        // symbol per day and indexed by its primary key.
        const prev = await db.prepare(
          'SELECT date FROM days WHERE symbol = ? AND date < ? ORDER BY date DESC LIMIT 1').bind(s2, date).first();
        if (prev) {
          const pc = await db.prepare(
            'SELECT close FROM bars WHERE symbol = ? AND date = ? ORDER BY unix DESC LIMIT 1').bind(s2, prev.date).first();
          if (pc && pc.close > 0) {
            const move = Math.abs(rows[rows.length - 1].close - pc.close) / pc.close;
            if (move > 0.35) fail('HIGH', s2, 'price jumped implausibly from the previous session',
              pc.close.toFixed(2) + ' -> ' + rows[rows.length - 1].close.toFixed(2)
              + ' (' + Math.round(move * 100) + '%) — a split or a bad symbol mapping');
          }
        }
      }

      // 8. collection must actually be happening during the session
      if (marketOpen()) {
        const newest = (await db.prepare('SELECT MAX(last_bar_unix) AS n FROM symbols').first());
        const age = newest && newest.n ? nowSec() - newest.n : null;
        if (age == null) fail('CRITICAL', '(all)', 'nothing has ever been collected', 'no last_bar_unix on any symbol');
        else if (age > 900) fail('CRITICAL', '(all)', 'collection has stopped',
          'newest bar is ' + Math.round(age / 60) + ' minutes old while the market is open');
        else if (age > 400) fail('HIGH', '(all)', 'collection is falling behind',
          'newest bar is ' + Math.round(age / 60) + ' minutes old');
      }

      const worst = findings.some(f => f.severity === 'CRITICAL') ? 'CRITICAL'
        : findings.some(f => f.severity === 'HIGH') ? 'HIGH' : 'OK';
      const result = { date: date, symbols_checked: checked, verdict: worst,
        findings: findings,
        note: worst === 'OK'
          ? 'every invariant held on the data actually stored'
          : 'these are properties that cannot be true whatever the code assumes — treat the screen as unreliable until they clear' };
      try {
        await db.batch([
          db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('audit_result', ?)").bind(JSON.stringify(result)),
          db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('audit_at', ?)").bind(String(nowSec()))]);
      } catch (e) { /* storing the verdict must never fail the audit */ }
      result.sampling = 'every ' + SAMPLE + 'th minute; counts come from the days table';
      return json(result);
    }

    // ---------------------------------------------------------------- /bars
    // A read-only browser over everything stored: which symbols, which days,
    // and the candles for one symbol on one day. It uses the existing readers
    // and touches nothing else.
    if (route === 'bars' && a === 'index') {
      const tracked = (await trackedSymbols(db, env)).map(s => s.symbol);
      let archived = [];
      if (mirrorOn(env)) {
        try { archived = JSON.parse((await sb(env, 'archive_symbols?select=symbol&order=symbol.asc')).text).map(x => x.symbol); }
        catch (e) { /* the D1 list still answers */ }
      }
      const all = Array.from(new Set(tracked.concat(archived))).sort();
      // 'archived' is every symbol REGISTERED in the archive, which is not the
      // same as every symbol that holds bars: a registration precedes its first
      // write. The page shows this count as 'registered' and the per-symbol
      // day list is what says whether anything is actually there.
      return json({ symbols: all, tracked: tracked, archived: archived, count: all.length,
        note: 'count is registered symbols; a symbol can be registered with no bars if its first write failed. /days/SYM shows what is really stored.' });
    }
    // One symbol, every stored day inside [from,to], as CSV. D1 first, then the
    // archive for days D1 does not hold, deduplicated by minute. One symbol per
    // call keeps the archive paging inside the Worker's subrequest ceiling;
    // the page loops symbols on its side.
    // /bars/last?symbols=A,B,C&n=5 — the last N CLOSED one-minute bars for
    // each symbol, in ONE request.
    //
    // The copy buttons used to call /day per symbol, and /day does refresh work
    // before it answers: a synchronous upstream pull when the data looks stale,
    // a gap repair, then a read of the whole session. Copying two rows paid for
    // all of that, twenty times. This does none of it — no upstream fetch, no
    // repair, no write. One D1 batch, one statement per symbol, each walking the
    // (symbol, date, unix) index backwards and stopping after N rows, so the read
    // is proportional to what was asked for. The forming minute is excluded by
    // unix, so a copied candle cannot later revise.
    // /bars/last?symbols=A,B,C&n=5 — the last N CLOSED one-minute bars per
    // symbol. A READ. It writes nothing, ever.
    //
    // It reads D1 first. For a symbol whose stored bars are behind, it fetches
    // that symbol from upstream and returns those bars directly, in memory —
    // without storing them. An earlier version refreshed through syncSymbol,
    // which WRITES to D1, so copying candles spent the daily write budget, and
    // when that budget was tight the copy refused to refresh at all. Reading
    // should never cost writes; you asked to read.
    if (route === 'bars' && a === 'last') {
      const n = Math.max(1, Math.min(390, intParam(url.searchParams, 'n') || 5));
      const syms = String(url.searchParams.get('symbols') || '').toUpperCase().split(/[\s,;]+/)
        .filter(s => validSym(s)).slice(0, 150);
      if (!syms.length) return json({ error: 'symbols required' }, 400);
      const t = nowSec(), formingFrom = Math.floor(t / 60) * 60;   // start of the current minute

      // 1. what is stored — one batch, N rows per symbol, from the index
      const stmt = 'SELECT symbol, date, time, unix, open, high, low, close, volume FROM bars ' +
        // ORDER BY unix alone (date is a function of unix): the (symbol, unix) key is walked
        // backwards and stops after n rows under any planner choice. With "date DESC, unix DESC"
        // it depended on which index SQLite picked; when it picked the primary key it sorted the
        // symbol's whole history (2,730 rows visited for n=5 over 7 days, LOCALLY VERIFIED).
        'WHERE symbol = ? AND unix < ? AND ' + CANON_SQL + ' ORDER BY unix DESC LIMIT ?';
      const res = await db.batch(syms.map(s => db.prepare(stmt).bind(s, formingFrom, n)));
      const stored = {};
      syms.forEach((s, i) => { stored[s] = ((res[i] && res[i].results) || []).slice().reverse(); });

      // 2. which of those are behind. During the session: newest bar older
      //    than TOPUP_AFTER. After the close: today's session never reached
      //    15:59. Before the open there is nothing newer upstream.
      const open = marketOpen(t), today = localDateTime(t).date;
      const behind = syms.filter(s => {
        const r = stored[s];
        if (!r.length) return true;                       // not held at all: read it upstream
        const last = r[r.length - 1];
        if (open) return formingFrom - last.unix > TOPUP_AFTER;
        return last.date === today && last.time < '15:59';
      });
      // Bounded because every upstream read is a subrequest and a request may
      // make only so many. The page splits a long list across requests.
      const LIVE_MAX = 40;
      const liveList = behind.slice(0, LIVE_MAX), notReached = behind.slice(LIVE_MAX);

      // 3. read those live, in memory, and keep them out of storage
      const live = {}, liveFailed = [];
      // 5d, never 1d: the 1d feed drops minutes (the gap bug), so a live read
      // from it would hand back a copy with holes in it.
      await Promise.all(liveList.map(s => fetchYahoo(s, '5d').then(({ bars, error }) => {
        if (error || !bars || !bars.length) { liveFailed.push(s); return; }
        const rows = bars
          // closed minutes only, and only true minute bars: Yahoo can append a
          // last-trade stub at an odd second, which would otherwise surface as
          // a second row for the same minute
          .filter(b => b.unix < formingFrom && b.unix % 60 === 0)
          .map(b => { const lt = localDateTime(b.unix);
            return { symbol: s, date: lt.date, time: lt.time, unix: b.unix,
              open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v }; });
        if (rows.length) live[s] = rows.slice(-n); else liveFailed.push(s);
      }, () => { liveFailed.push(s); })));

      // 4. assemble: the live read wins where it is newer than what is stored
      const rows = [], short = [], missing = [], age = {}, source = {};
      syms.forEach(s => {
        let r = stored[s], src = 'stored';
        const l = live[s];
        if (l && l.length && (!r.length || l[l.length - 1].unix > r[r.length - 1].unix)) { r = l; src = 'live'; }
        if (!r.length) { missing.push(s); return; }
        if (r.length < n) short.push(s);
        age[s] = Math.max(0, formingFrom - r[r.length - 1].unix);
        source[s] = src;
        r.forEach(x => rows.push(x));
      });
      return json({ n, symbols: syms.length, rows, short, missing, age_seconds: age, source,
        read_live: Object.keys(live), live_failed: liveFailed, not_reached: notReached,
        excluded_forming_from: formingFrom,
        note: 'read-only: stale symbols are read live from upstream and returned without being stored' });
    }

    if (route === 'bars' && a === 'export' && b && validSym(b.toUpperCase())) {
      const s2 = b.toUpperCase();
      const from = url.searchParams.get('from'), to = url.searchParams.get('to');
      const okDate = d2 => /^\d{4}-\d{2}-\d{2}$/.test(d2 || '');
      const seen = new Set(), out = [];
      const take = r2 => { const k = r2.date + ':' + r2.unix; if (seen.has(k)) return; seen.add(k); out.push(r2); };

      let q = 'SELECT date, time, unix, open, high, low, close, volume FROM bars WHERE symbol = ? AND ' + CANON_SQL;
      const args = [s2];
      if (okDate(from)) { q += ' AND date >= ?'; args.push(from); }
      if (okDate(to)) { q += ' AND date <= ?'; args.push(to); }
      (await db.prepare(q + ' ORDER BY date, unix').bind(...args).all()).results.forEach(take);

      if (mirrorOn(env)) {
        try {
          const f = okDate(from) ? Math.floor(Date.parse(from + 'T00:00:00Z') / 1000) : null;
          const t = okDate(to) ? Math.floor(Date.parse(to + 'T23:59:59Z') / 1000) : null;
          (await archiveRead(env, s2, f, t, 60000)).forEach(take);
        } catch (e) { /* D1 rows still answer */ }
      }
      out.sort((x, y) => x.unix - y.unix);
      const lines = ['symbol,date,time,open,high,low,close,volume'];
      out.forEach(r2 => lines.push([s2, r2.date, r2.time, r2.open, r2.high, r2.low, r2.close, r2.volume].join(',')));
      return new Response(lines.join('\n'), { headers: { ...H, 'Content-Type': 'text/csv; charset=utf-8',
        'X-Rows': String(out.length),
        'Content-Disposition': 'attachment; filename="' + s2 + (okDate(from) ? '_' + from : '') + (okDate(to) ? '_' + to : '') + '.csv"' } });
    }

    // How many rows a download would be, BEFORE anyone downloads it. Exact for
    // D1 from the days table; the archive is estimated from its symbol count
    // and the trading days in range, and says so.
    // One row per symbol per day: OHLC, volume, and where the row came from.
    // Two sources exist and they are NOT the same thing — the provider's own
    // daily candle includes the closing auction and any pre/post prints, while
    // an aggregate of our stored minutes covers only the regular session we
    // collected. Rows say which they are rather than blending them.
    if (route === 'bars' && a === 'daily') {
      const from = url.searchParams.get('from'), to = url.searchParams.get('to');
      const okDate = d2 => /^\d{4}-\d{2}-\d{2}$/.test(d2 || '');
      const syms = (url.searchParams.get('symbols') || '').split(',').map(s => s.trim().toUpperCase()).filter(validSym);
      const where = [], args = [];
      if (syms.length) { where.push('symbol IN (' + syms.map(() => '?').join(',') + ')'); args.push(...syms); }
      if (okDate(from)) { where.push('date >= ?'); args.push(from); }
      if (okDate(to)) { where.push('date <= ?'); args.push(to); }
      // daily_bars has no unix/time columns, so it gets the filter without the
      // minute predicate (v251: in v250 the shared clause made that query throw,
      // and the catch below silently dropped every provider row).
      const Wd = where.length ? ' WHERE ' + where.join(' AND ') : '';
      const W = ' WHERE ' + where.concat([CANON_SQL]).join(' AND ');

      // Aggregate the stored minutes. open and close are the first and last
      // bar of the day, which is why plain MIN/MAX will not do.
      const agg = (await db.prepare(
        `SELECT b.symbol, b.date,
                MAX(b.high) AS high, MIN(b.low) AS low, SUM(b.volume) AS volume, COUNT(*) AS bars,
                MIN(b.time) AS first, MAX(b.time) AS last
         FROM bars b` + (W ? W.replace(/symbol/g, 'b.symbol').replace(/date/g, 'b.date') : '') + `
         GROUP BY b.symbol, b.date`).bind(...args).all()).results;

      // first and last close, one query rather than two per day
      const ends = (await db.prepare(
        `SELECT symbol, date, time, open, close FROM bars` + W + ` ORDER BY symbol, date, unix`)
        .bind(...args).all()).results;
      const firstOf = {}, lastOf = {};
      ends.forEach(r2 => { const k = r2.symbol + ':' + r2.date;
        if (!firstOf[k]) firstOf[k] = r2; lastOf[k] = r2; });

      const provider = {};
      try {
        (await db.prepare('SELECT symbol, date, open, high, low, close, volume FROM daily_bars' + Wd)
          .bind(...args).all()).results.forEach(r2 => { provider[r2.symbol + ':' + r2.date] = r2; });
      } catch (e) { /* the table may not exist on an old deployment */ }

      const out = agg.map(r2 => {
        const k = r2.symbol + ':' + r2.date, p = provider[k];
        return {
          symbol: r2.symbol, date: r2.date,
          open: firstOf[k] ? firstOf[k].open : null,
          high: r2.high, low: r2.low,
          close: lastOf[k] ? lastOf[k].close : null,
          volume: r2.volume, bars: r2.bars, first: r2.first, last: r2.last,
          source: 'minutes',
          complete: r2.bars >= 380,
          provider: p ? { open: p.open, high: p.high, low: p.low, close: p.close, volume: p.volume } : null
        };
      });
      // days the provider has that we never collected minutes for
      Object.keys(provider).forEach(k => {
        if (out.some(r2 => r2.symbol + ':' + r2.date === k)) return;
        const p = provider[k];
        out.push({ symbol: p.symbol, date: p.date, open: p.open, high: p.high, low: p.low,
          close: p.close, volume: p.volume, bars: 0, first: null, last: null,
          source: 'provider', complete: null, provider: null });
      });
      out.sort((x, y) => y.date === x.date ? (x.symbol < y.symbol ? -1 : 1) : (y.date < x.date ? -1 : 1));
      return json({ rows: out, count: out.length,
        note: 'source=minutes is aggregated from our stored 1-minute bars (regular session only); '
          + 'source=provider is the vendor daily candle. Where both exist, provider is shown alongside for comparison.' });
    }

    if (route === 'bars' && a === 'count') {
      const syms = (url.searchParams.get('symbols') || '').split(',').map(s => s.trim().toUpperCase()).filter(validSym);
      const from = url.searchParams.get('from'), to = url.searchParams.get('to');
      const okDate = d2 => /^\d{4}-\d{2}-\d{2}$/.test(d2 || '');
      // Same 100-variable cap as /bars/daily: chunk the symbol filter.
      const d1 = [];
      const chunks = syms.length ? [] : [[]];
      for (let i = 0; i < syms.length; i += 60) chunks.push(syms.slice(i, i + 60));
      for (const chunk of chunks) {
        let q = 'SELECT symbol, SUM(bars) AS n, COUNT(*) AS days FROM days WHERE 1=1';
        const args = [];
        if (chunk.length) { q += ' AND symbol IN (' + chunk.map(() => '?').join(',') + ')'; args.push(...chunk); }
        if (okDate(from)) { q += ' AND date >= ?'; args.push(from); }
        if (okDate(to)) { q += ' AND date <= ?'; args.push(to); }
        (await db.prepare(q + ' GROUP BY symbol').bind(...args).all()).results.forEach(r2 => d1.push(r2));
      }
      const d1Rows = d1.reduce((s, r2) => s + (r2.n || 0), 0);
      // trading days in range, weekends removed, holidays not modelled
      let tradingDays = 0;
      if (okDate(from) && okDate(to)) {
        for (let d2 = new Date(from + 'T12:00:00Z'); d2 <= new Date(to + 'T12:00:00Z'); d2.setUTCDate(d2.getUTCDate() + 1)) {
          const wd = d2.getUTCDay(); if (wd !== 0 && wd !== 6) tradingDays++;
        }
      } else tradingDays = 42;   // the archive window
      const archiveEst = syms.length ? syms.length * tradingDays * 390 : 0;
      return json({ symbols: syms.length, from: from || null, to: to || null,
        d1_rows_exact: d1Rows, d1_days: d1.reduce((s, r2) => s + (r2.days || 0), 0),
        trading_days_in_range: tradingDays,
        archive_rows_estimate: archiveEst,
        estimate_total: Math.max(d1Rows, archiveEst),
        note: 'D1 count is exact; archive figure is symbols x trading days x 390 and is an upper bound' });
    }

    // Scanner Replay Lab — a QA page. Isolated: nothing links to it and it
    // links to nothing. It reads days through the routes that already exist.
    // Trader V2 Replay Lab — experimental, isolated. Its own engine, its own
    // page, nothing linking to it.
    // The QA team's report, served read-only alongside the lab it describes.
    if (route === 'trader-v2-qa' || (route === 'trader-v2' && a === 'qa')) {
      return new Response(TRADER_V2_QA_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    }

    // Trader V2 Live — the same engine as the lab, closed candles only,
    // read-only, no order path of any kind.
    // Trader V2 Radar — the familiar Radar shell, every decision from v192.
    if (route === 'trader-v2-radar' || (route === 'trader-v2' && a === 'radar')) {
      return new Response(TRADER_V2_RADAR_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (route === 'trader-v2-live' || (route === 'trader-v2' && a === 'live')) {
      return new Response(TRADER_V2_LIVE_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (route === 'trader-v2') {
      return new Response(TRADER_V2_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (route === 'replay') {
      return new Response(REPLAY_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (route === 'bars' && !a) {
      return new Response(BARS_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (route === 'diag' && sym && validSym(sym)) {
      const want = url.searchParams.get('date') || null;
      const out = { symbol: sym, asked_date: want, generated_at: new Date().toISOString() };

      // 1. the provider's own DAILY candles — never used by the scanner today
      let daily = [];
      try {
        const u = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(sym)
          + '?interval=1d&range=1mo';
        const res = await fetch(u, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
        if (res.status === 200) {
          const j2 = await res.json();
          const r2 = j2?.chart?.result?.[0];
          const ts = r2?.timestamp || [], q = r2?.indicators?.quote?.[0] || {};
          const adj = r2?.indicators?.adjclose?.[0]?.adjclose || [];
          for (let i = 0; i < ts.length; i++) {
            if (q.close?.[i] == null) continue;
            daily.push({ date: localDateTime(ts[i]).date, unix: ts[i],
              open: rnd(q.open[i], 4), high: rnd(q.high[i], 4), low: rnd(q.low[i], 4),
              close: rnd(q.close[i], 4), volume: q.volume?.[i] ?? 0,
              adjclose: adj[i] != null ? rnd(adj[i], 4) : null });
          }
        } else out.daily_error = 'HTTP ' + res.status;
      } catch (e) { out.daily_error = String((e && e.message) || e); }
      out.provider_daily = daily.slice(-8);

      // 2. what we hold per session, and how complete each one is
      const { results: dayRows } = await db.prepare(
        'SELECT date, bars, first, last FROM days WHERE symbol = ? ORDER BY date DESC LIMIT 8').bind(sym).all();
      // The scanner reads the ARCHIVE for anything D1 does not track, so a trace
      // that only looked at D1 reported "no sessions" for exactly the symbols
      // under investigation. Both stores, labelled.
      let archiveByDate = {};
      if (mirrorOn(env)) {
        try {
          (await archiveRead(env, sym, null, null, 60000)).forEach(r2 => {
            (archiveByDate[r2.date] = archiveByDate[r2.date] || []).push(r2);
          });
        } catch (e) { out.archive_error = String((e && e.message) || e); }
      }
      const allDates = Array.from(new Set(
        dayRows.map(d => d.date).concat(Object.keys(archiveByDate)))).sort().reverse().slice(0, 8);
      const stored = [];
      for (const date of allDates) {
        const inD1 = (await db.prepare(
          'SELECT unix, date, time, open, high, low, close, volume FROM bars WHERE symbol = ? AND date = ? ORDER BY unix')
          .bind(sym, date).all()).results;
        const arc = (archiveByDate[date] || []).slice().sort((a2, b2) => a2.unix - b2.unix);
        // Report whichever store the scanner would actually use: D1 first.
        const rs = inD1.length ? inD1 : arc;
        const source = inD1.length ? 'd1' : (arc.length ? 'archive' : null);
        if (!rs.length) continue;
        const d = { date: date };
        // aggregate exactly the way dailyContext does — no filtering
        let h = -Infinity, l = Infinity, v = 0;
        rs.forEach(r2 => { h = Math.max(h, r2.high); l = Math.min(l, r2.low); v += r2.volume; });
        // and again the way analyze() does — dropping flat zero-volume fillers
        const clean = rs.filter(r2 => !(r2.volume === 0 && r2.high === r2.low));
        let h2 = -Infinity, l2 = Infinity, v2 = 0;
        clean.forEach(r2 => { h2 = Math.max(h2, r2.high); l2 = Math.min(l2, r2.low); v2 += r2.volume; });
        const regular = rs.filter(r2 => r2.time >= '09:30' && r2.time <= '16:00');
        stored.push({
          date: d.date, source: source,
          d1_bars: inD1.length, archive_bars: arc.length,
          stores_agree: (inD1.length && arc.length)
            ? (Math.abs(Math.max(...inD1.map(x => x.high)) - Math.max(...arc.map(x => x.high))) <= 0.011)
            : null,
          bars: rs.length, first_bar: rs[0].time, last_bar: rs[rs.length - 1].time,
          coverage_pct: Math.round(regular.length / 390 * 100),
          outside_regular: rs.length - regular.length,
          zero_volume_bars: rs.length - clean.length,
          aggregated_raw: { open: rs[0].open, high: h, low: l, close: rs[rs.length - 1].close, volume: v },
          aggregated_clean: clean.length
            ? { open: clean[0].open, high: h2, low: l2, close: clean[clean.length - 1].close, volume: v2 }
            : null,
          // every bar's date assignment, at the boundaries where it could go wrong
          boundary_bars: [rs[0], rs[rs.length - 1]].map(r2 => ({
            unix: r2.unix, utc: new Date(r2.unix * 1000).toISOString(),
            et: localDateTime(r2.unix).date + " " + localDateTime(r2.unix).time, stored_date: r2.date, stored_time: r2.time,
            derived_date: localDateTime(r2.unix).date, date_matches: localDateTime(r2.unix).date === r2.date }))
        });
      }
      out.stored_sessions = stored;

      // 3. the comparison the whole question turns on
      const byDate = {}; daily.forEach(d => { byDate[d.date] = d; });
      out.comparison = stored.map(s2 => {
        const auth = byDate[s2.date] || null;
        const agg = s2.aggregated_raw;
        const near = (a, b2) => a != null && b2 != null && Math.abs(a - b2) <= 0.011;
        return {
          date: s2.date,
          coverage_pct: s2.coverage_pct,
          authoritative: auth ? { open: auth.open, high: auth.high, low: auth.low, close: auth.close, volume: auth.volume, adjclose: auth.adjclose } : 'NOT IN PROVIDER DAILY',
          scanner: agg,
          match: auth ? {
            open: near(auth.open, agg.open), high: near(auth.high, agg.high),
            low: near(auth.low, agg.low), close: near(auth.close, agg.close),
            volume: auth.volume ? Math.abs(auth.volume - agg.volume) / auth.volume < 0.02 : null
          } : null,
          deltas: auth ? {
            open: rnd(agg.open - auth.open, 4), high: rnd(agg.high - auth.high, 4),
            low: rnd(agg.low - auth.low, 4), close: rnd(agg.close - auth.close, 4),
            volume_pct: auth.volume ? rnd((agg.volume - auth.volume) / auth.volume * 100, 1) : null
          } : null,
          adjusted_differs: auth && auth.adjclose != null ? !near(auth.adjclose, auth.close) : null
        };
      });

      // 4. which session the scanner would call "previous", and by what rule
      const dates = stored.map(s2 => s2.date).sort();
      out.date_selection = {
        stored_dates_ascending: dates,
        treated_as_today: dates[dates.length - 1] || null,
        treated_as_previous: dates[dates.length - 2] || null,
        rule: 'dailyContext takes the last ARRAY ROW as today and the one before it as previous — it never checks the calendar',
        today_et: todayLocal(),
        warning: dates.length && dates[dates.length - 1] !== todayLocal()
          ? 'the newest stored session is NOT today, so "previous" is one session further back than the name suggests'
          : null
      };

      // 5. THE LEVELS THE CARD SHOWS — run the real pipeline over the real
      // sessions and print every date/high pair that fed it. This is the only
      // way to tell a wrong stored value from a wrong SELECTION.
      try {
        const sessionsAsc = stored.slice().reverse()
          .map(s2 => (archiveByDate[s2.date] || []).slice().sort((a2, b2) => a2.unix - b2.unix))
          .filter(rs => rs.length);
        if (sessionsAsc.length) {
          const cand = candidateScore(sessionsAsc);
          out.levels_pipeline = {
            sessions_fed: sessionsAsc.map(rs => ({ date: rs[0].date, bars: rs.length,
              first: rs[0].time, last: rs[rs.length - 1].time,
              high: Math.max(...rs.map(x => x.high)), close: rs[rs.length - 1].close })),
            daily_bars_derived: (cand.daily || []).map(b2 => ({ date: b2.date, high: b2.high, low: b2.low, close: b2.close, bars: b2.bars })),
            multi_day_high_from: (cand.daily || []).slice(0, -1).reduce((m, b2) => (!m || b2.high > m.high) ? b2 : m, null),
            levels_as_rendered: cand.levels,
            candidate_score: cand.score,
            rule: 'multi-day high = max(high) over daily.slice(0,-1); "yesterday" = daily[daily.length-2]'
          };
        }
      } catch (e) { out.levels_error = String((e && e.message) || e); }

      out.sources = {
        session_price: 'last 1-minute bar in D1 (or the archive when D1 lacks the day)',
        previous_ohlc: 'AGGREGATED from 1-minute bars by dailyContext/toDaily — no daily candle is ever fetched',
        multi_day_levels: 'max/min over the aggregated daily bars',
        official_close: 'NOT USED — there is no quote or daily-candle source in the scanner path',
        adjusted: 'NOT USED — all values are raw OHLC from the 1-minute feed'
      };
      return json(out);
    }

    // The archive universe: the fixed 100 largest plus symbols added here.
    // Additive only — nothing here touches D1's live watchlist.
    // Publishing to GitHub on demand: one shard per call, returns the next
    // cursor. A page can loop this to publish the whole universe in minutes
    // instead of waiting for the nightly pass.
    // Run the nightly archive pass NOW, one shard per call. Each call archives
    // six symbols (five days each), publishes them, and returns the next
    // cursor. Loop it to fill the whole universe in minutes.
    // Whether write routes need a key at all. Asking for one that was never
    // set is a dialog nobody can answer.
    // Why does /days say a symbol has bars while /day says it has none? This
    // shows every store's view of one symbol on one date, including whether
    // the archive holds the symbol under MORE THAN ONE id — the duplicate-id
    // race archiveId guards against, which would make one route read the
    // rows and another route read an empty twin.
    if (route === 'trace' && sym && validSym(sym)) {
      const date = b || todayLocal();
      const out = { symbol: sym, date };
      out.d1 = { tracked: !!(await db.prepare('SELECT 1 FROM symbols WHERE symbol = ?').bind(sym).first()),
        days: (await db.prepare('SELECT date, bars FROM days WHERE symbol = ? ORDER BY date DESC LIMIT 10').bind(sym).all()).results,
        rows_on_date: (await db.prepare('SELECT COUNT(*) AS n FROM bars WHERE symbol = ? AND date = ?').bind(sym, date).first()).n };
      out.universe = { in_fixed: ARCHIVE_UNIVERSE.indexOf(sym) >= 0,
        in_extra: !!(await db.prepare('SELECT 1 FROM universe_extra WHERE symbol = ?').bind(sym).first().catch(() => null)) };
      if (mirrorOn(env)) {
        try {
          const ids = JSON.parse((await sb(env, 'archive_symbols?select=id,symbol&symbol=eq.' + sym)).text);
          out.archive = { ids, duplicate_ids: ids.length > 1 };
          const from = Math.floor(Date.parse(date + 'T00:00:00Z') / 1000) - 86400;
          out.archive.per_id = [];
          for (const x of ids) {
            const r = await sb(env, 'archive_bars?select=unix&symbol_id=eq.' + x.id + '&unix=gte.' + from + '&unix=lt.' + (from + 3 * 86400) + '&limit=1',
              { headers: { Prefer: 'count=exact' } });
            const cr = r.headers.get('content-range') || '';
            out.archive.per_id.push({ id: x.id, rows_in_window: cr.indexOf('/') >= 0 ? +cr.split('/')[1] : null });
          }
          out.archive.cached_id_this_isolate = archiveIds ? archiveIds[sym] : null;
          // Run the EXACT call /days makes, and report what it returns and
          // which id it resolved. If this disagrees with per_id above, the
          // fault is in id resolution; if it agrees, /days is reading a
          // different symbol's rows under a shared id.
          const viaDays = await archiveRead(env, sym, null, null, 60000, true);
          const byDay = {}; viaDays.forEach(r2 => { byDay[r2.date] = (byDay[r2.date] || 0) + 1; });
          out.archive.as_days_route_sees_it = { id_resolved: archiveIds ? archiveIds[sym] : null,
            rows: viaDays.length, days: byDay };
          // and who else claims that id
          if (out.archive.as_days_route_sees_it.id_resolved != null) {
            const twins = JSON.parse((await sb(env, 'archive_symbols?select=id,symbol&id=eq.' + out.archive.as_days_route_sees_it.id_resolved)).text);
            out.archive.symbols_sharing_that_id = twins.map(t => t.symbol);
          }
        } catch (e) { out.archive = { error: String((e && e.message) || e) }; }
      } else out.archive = { configured: false };
      const shared = out.archive && out.archive.symbols_sharing_that_id && out.archive.symbols_sharing_that_id.length > 1;
      out.verdict = shared ? 'SHARED ARCHIVE ID — ' + out.archive.symbols_sharing_that_id.join(', ') + ' all sit under id ' + out.archive.as_days_route_sees_it.id_resolved + '; /days is showing another symbol\'s bars'
        : out.archive && out.archive.duplicate_ids ? 'DUPLICATE ARCHIVE IDS — one route reads one id, another reads its empty twin'
        : (out.archive && out.archive.per_id && out.archive.per_id.some(p => p.rows_in_window > 0)) ? 'archive holds bars for this date under a single id'
        : out.d1.rows_on_date > 0 ? 'D1 holds the day' : 'no bars anywhere for this date';
      return json(out);
    }

    // THE ONE HONEST TABLE. For every symbol anyone has ever registered: how
    // many sessions each store actually holds. Not names — bars. Each number
    // is a count of rows, so a symbol registered with nothing shows 0/0/0
    // instead of appearing in a list that implies it has data.
    if (route === 'coverage') {
      const d1 = (await db.prepare('SELECT symbol, COUNT(*) AS days, SUM(bars) AS bars, MIN(date) AS first, MAX(date) AS last FROM days GROUP BY symbol').all()).results;
      const d1By = {}; d1.forEach(r => { d1By[r.symbol] = r; });
      const tracked = new Set((await trackedSymbols(db, env)).map(s => s.symbol));
      const UNI = await universeList(db);
      const rows = {};
      const touch = s => rows[s] = rows[s] || { symbol: s, live_tracked: tracked.has(s), in_universe: UNI.indexOf(s) >= 0,
        d1_days: 0, d1_bars: 0, archive_days: 0, archive_bars: 0, first: null, last: null };
      Object.keys(d1By).forEach(s => { const r = touch(s); r.d1_days = r.days = d1By[s].days; r.d1_bars = d1By[s].bars; r.first = d1By[s].first; r.last = d1By[s].last; });
      tracked.forEach(touch); UNI.forEach(touch);
      let archiveNote = 'archive not configured';
      if (mirrorOn(env)) {
        try {
          // one grouped read via an RPC-free path: page the id column of the
          // bars table is too big, so the archive keeps a per-symbol summary
          // in archive_symbols (bars, first_unix, last_unix) maintained on
          // write; if this deployment's table lacks those columns, fall back
          // to counting per symbol, which costs a request each.
          const syms = JSON.parse((await sb(env, 'archive_symbols?select=id,symbol,bars,first_unix,last_unix')).text);
          const hasSummary = syms.length && 'bars' in syms[0];
          for (const x of syms) {
            const r = touch(x.symbol);
            if (hasSummary) { r.archive_bars = x.bars || 0; r.archive_days = x.bars ? Math.round(x.bars / 390 * 10) / 10 : 0;
              if (x.first_unix) r.first = r.first || new Date(x.first_unix * 1000).toISOString().slice(0, 10);
              if (x.last_unix) r.last = new Date(x.last_unix * 1000).toISOString().slice(0, 10); }
          }
          archiveNote = hasSummary ? 'per-symbol summary from archive_symbols' : 'archive_symbols has no summary columns; run the schema at /archive/schema to add bars,first_unix,last_unix';
          if (!hasSummary) {
            // One request per symbol was up to 41 subrequests here, and this
            // route is called on page load. Cloudflare's ceiling is 50, so the
            // page died with a Worker exception and the browser received an
            // HTML error page — 'Unexpected token <'. Counts are unavailable
            // until the summary columns exist; the note already says so, and
            // an unavailable number is better than a dead page.
            Object.keys(rows).forEach(k => { rows[k].archive_bars = null; rows[k].archive_days = null; });
          }
        } catch (e) { archiveNote = 'archive read failed: ' + String((e && e.message) || e); }
      }
      const list = Object.values(rows).sort((a, b2) => a.symbol < b2.symbol ? -1 : 1);
      return json({ symbols: list, count: list.length,
        with_live_bars: list.filter(r => r.d1_bars > 0).length,
        with_archive_bars: list.filter(r => r.archive_bars > 0).length,
        registered_but_empty: list.filter(r => !r.d1_bars && !r.archive_bars).map(r => r.symbol),
        archive: archiveNote,
        note: 'bars are counted, not names. live = D1, 60 sessions; archive = Supabase archive_bars, 42 sessions; the mirror is a copy of D1 and is not shown.' });
    }

    if (route === 'auth') {
      return json({ key_required: !!(env && env.API_KEY),
        note: env && env.API_KEY ? 'pass it as X-API-Key or ?key=' : 'API_KEY secret not set: write routes are open' });
    }

    if (route === 'archive' && a === 'run') {
      if (!authorized(req, url, env)) return json({ error: 'API key required' }, 401);
      if (!mirrorOn(env)) return json({ error: 'archive not configured (SUPABASE_URL / SUPABASE_KEY)' }, 400);
      const cur = Math.max(0, parseInt(url.searchParams.get('cursor') || '0', 10) || 0);
      const r = await archiveNightlyShard(env, db, ctx, cur);
      return json(Object.assign({ ok: r.failed.length === 0 }, r));
    }

    if (route === 'publish') {
      const UNI = await universeList(db);
      if (!a || a === 'status') return json({ configured: ghOn(env), repo: env.GH_REPO || null, branch: PUBLISH_BRANCH,
        days: PUBLISH_DAYS, universe: UNI.length, shard: 10,
        read_url: env.GH_REPO ? 'https://raw.githubusercontent.com/' + env.GH_REPO + '/' + PUBLISH_BRANCH + '/data/bars/NVDA.csv' : null,
        note: ghOn(env) ? 'nightly pass publishes each archived shard; /publish/shard?cursor=N publishes now'
          : 'set GH_TOKEN (repo contents write) and GH_REPO (owner/name) as Worker secrets' });
      if (!authorized(req, url, env)) return json({ error: 'API key required' }, 401);
      if (!ghOn(env)) return json({ error: 'GH_TOKEN / GH_REPO not configured' }, 400);
      if (a === 'state') {
        try { return json(Object.assign({ ok: true }, await publishState(env, db))); }
        catch (e) { return json({ error: String((e && e.message) || e) }, 502); }
      }
      if (a === 'shard') {
        const cur = Math.max(0, parseInt(url.searchParams.get('cursor') || '0', 10) || 0);
        const slice = UNI.slice(cur, cur + 10);
        if (!slice.length) return json({ done: true, cursor: cur, universe: UNI.length });
        try {
          const pub = await publishShard(env, db, slice);
          return json({ ok: true, published: slice, next: cur + 10, done: cur + 10 >= UNI.length, universe: UNI.length, commit: pub.commit });
        } catch (e) { return json({ error: String((e && e.message) || e), cursor: cur }, 502); }
      }
      return json({ error: 'use /publish, /publish/status or /publish/shard?cursor=N' }, 400);
    }

    // Both stores against their ceilings, in one place.
    if (route === 'storage') {
      const d1 = (await db.prepare('SELECT COUNT(*) AS n, MIN(date) AS oldest, MAX(date) AS newest, COUNT(DISTINCT date) AS days FROM bars').all()).results[0];
      const d1mb = +(d1.n * 139 / 1048576).toFixed(1);
      let archive = null;
      if (mirrorOn(env)) {
        try { const r = await sb(env, 'archive_bars?select=unix&limit=1', { headers: { Prefer: 'count=exact' } });
          const cr = r.headers.get('content-range') || ''; const n2 = cr.indexOf('/') >= 0 ? +cr.split('/')[1] : null;
          archive = { rows: n2, est_mb: n2 == null ? null : +(n2 * 70 / 1048576).toFixed(1), ceiling_mb: 500, window_days: ARCHIVE_DAYS }; }
        catch (e) { archive = { error: String((e && e.message) || e) }; }
      }
      const UNI = await universeList(db);
      return json({ d1: { rows: d1.n, sessions: d1.days, oldest: d1.oldest, newest: d1.newest, est_mb: d1mb, ceiling_mb: 500,
          keep_days: D1_KEEP_DAYS, pct: +(d1mb / 500 * 100).toFixed(1) },
        archive, universe: { count: UNI.length, max: UNIVERSE_MAX, est_mb_at_max: +(UNIVERSE_MAX * ARCHIVE_DAYS * 390 * 70 / 1048576).toFixed(0) },
        note: 'D1 prunes sessions beyond keep_days in the nightly pass; the archive prunes beyond window_days; extras are capped at max' });
    }

    if (route === 'universe') {
      const UNI = await universeList(db);
      const extras = UNI.slice(ARCHIVE_UNIVERSE.length);
      if (!a) return json({ universe: UNI, count: UNI.length, fixed: ARCHIVE_UNIVERSE.length, extra: extras,
        note: 'extras are archived during the session and repaired nightly, like the fixed 100; they are never added to D1 live tracking. '
          + 'Yahoo keeps about 7 days of 1-minute history, so a symbol added today gains the last week and nothing earlier.' });
      if (!authorized(req, url, env)) return json({ error: 'API key required' }, 401);
      // A comma-separated list adds several at once:
      //   /universe/add/ARM,CRDO,SMCI  — one URL, one answer per symbol.
      const list = (b || '').toUpperCase().split(',').map(s => s.trim()).filter(Boolean);
      if (!list.length || !list.every(validSym)) return json({ error: 'bad symbol', got: list }, 400);
      if (a === 'add') {
        const out = [], have = new Set(UNI);
        let count = UNI.length;
        for (const s2 of list) {
          if (have.has(s2)) { out.push({ symbol: s2, ok: true, note: 'already in the universe' }); continue; }
          if (count >= UNIVERSE_MAX) { out.push({ symbol: s2, ok: false, error: 'universe full (' + UNIVERSE_MAX + ')' }); continue; }
          await db.prepare('INSERT OR IGNORE INTO universe_extra (symbol, added_at) VALUES (?, ?)').bind(s2, nowSec()).run();
          have.add(s2); count++;
          // pull the week it can still reach now, subject to the subrequest
          // ceiling: the first few in a long list are filled immediately,
          // the rest by 'fill the archive now' or the nightly pass
          let pulled = null;
          if (mirrorOn(env) && out.filter(x => x.pulled && !x.pulled.error).length < 8) {
            try { const r2 = await fetchYahoo(s2, '5d'); if (r2.error) pulled = { error: r2.error }; else if (r2.bars.length) pulled = await archiveWrite(env, s2, r2.bars); else pulled = { written: 0 }; }
            catch (e) { pulled = { error: String(e && e.message || e) }; }
          } else if (mirrorOn(env)) pulled = { deferred: 'subrequest budget; run fill-the-archive-now' };
          out.push({ symbol: s2, ok: true, added: true, pulled });
        }
        return json({ ok: out.every(x => x.ok), results: out, count, max: UNIVERSE_MAX });
      }
      const s2 = list[0];
      if (a === 'remove') {
        if (ARCHIVE_UNIVERSE.indexOf(s2) >= 0) return json({ error: s2 + ' is one of the fixed 100 and cannot be removed' }, 400);
        await db.prepare('DELETE FROM universe_extra WHERE symbol = ?').bind(s2).run();
        return json({ ok: true, removed: s2, note: 'its archived history is kept' });
      }
      return json({ error: 'use /universe, /universe/add/SYM or /universe/remove/SYM' }, 400);
    }

    if (route === 'watch') {
      // The live set. Adding a symbol makes the session cron pull it into D1
      // every five minutes; removing it stops that (history stays in the
      // archive). Capped, because every live symbol costs ~780 D1 writes a day
      // plus Yahoo's revisions, and the free tier allows 100,000.
      const WATCH_MAX = 40;
      const list = (await trackedSymbols(db, env)).map(s => s.symbol);
      if (!a) return json({ tracked: list, count: list.length, max: WATCH_MAX,
        room: Math.max(0, WATCH_MAX - list.length),
        note: 'a live symbol costs ~780 D1 writes a day; ' + WATCH_MAX + ' keeps the day under ~60% with Yahoo revisions' });
      if (!authorized(req, url, env)) return json({ error: 'API key required' }, 401);
      const s2 = (b || '').toUpperCase();
      if (!validSym(s2)) return json({ error: 'bad symbol' }, 400);
      if (a === 'add') {
        if (list.indexOf(s2) >= 0) return json({ ok: true, tracked: list, note: s2 + ' is already live' });
        if (list.length >= WATCH_MAX) return json({ error: 'watchlist full', count: list.length, max: WATCH_MAX,
          note: 'remove one first: /watch/remove/<SYM>' }, 409);
        await db.prepare('INSERT OR IGNORE INTO symbols (symbol, added_at) VALUES (?, ?)').bind(s2, nowSec()).run();
        await logEvent(env, 'info', 'watch_add', s2 + ' added to the live set');
        // Pull its session now, so the radar shows it on the next refresh
        // instead of after the next cron.
        let pulled = null;
        try { pulled = await syncSymbol(db, s2, '1d', {}); } catch (e) { pulled = { error: String((e && e.message) || e) }; }
        return json({ ok: true, added: s2, tracked: list.concat([s2]), pulled });
      }
      if (a === 'remove') {
        if (list.indexOf(s2) < 0) return json({ ok: true, tracked: list, note: s2 + ' was not live' });
        // The symbol row goes; its bars stay in D1 until the trim, and in the
        // archive for good. Nothing is lost by un-tracking.
        await db.prepare('DELETE FROM symbols WHERE symbol = ?').bind(s2).run();
        await logEvent(env, 'info', 'watch_remove', s2 + ' removed from the live set');
        return json({ ok: true, removed: s2, tracked: list.filter(x => x !== s2) });
      }
      return json({ error: 'unknown watch subcommand', usage: ['/watch', '/watch/add/WMT', '/watch/remove/WMT'] }, 404);
    }

    if (route === 'table') {
      // Read-only browsing of the small tables. bars is deliberately not here:
      // it is the only large one, and it is served by /day and /board, which
      // are indexed. A whitelist rather than free SQL, so no query can scan.
      const ALLOWED = { symbols: 'symbol', days: 'symbol, date', runs: 'id DESC', usage: 'day DESC', usage_route: 'reads DESC', meta: 'key' };
      if (!a) return json({ tables: Object.keys(ALLOWED), note: 'bars is served by /day and /board so a browse cannot scan it' });
      const name = String(a).toLowerCase();
      if (!(name in ALLOWED)) return json({ error: 'unknown table', tables: Object.keys(ALLOWED) }, 404);
      const limit = Math.min(intParam(url.searchParams, 'limit') || 200, 1000);
      const offset = intParam(url.searchParams, 'offset') || 0;
      const { results } = await db.prepare(
        'SELECT * FROM ' + name + ' ORDER BY ' + ALLOWED[name] + ' LIMIT ? OFFSET ?').bind(limit, offset).all();
      return json({ table: name, limit, offset, count: results.length,
        columns: results.length ? Object.keys(results[0]) : [], rows: results });
    }

    if (route === 'export' && sym && validSym(sym)) {
      // Everything stored for one symbol as a single CSV, including the
      // bookkeeping columns. Save it anywhere; it depends on nothing.
      const d2 = b;
      if (d2 && !/^\d{4}-\d{2}-\d{2}$/.test(d2)) return json({ error: 'date must be YYYY-MM-DD' }, 400);
      let rows2 = d2
        ? (await db.prepare('SELECT * FROM bars WHERE symbol = ? AND date = ? AND ' + CANON_SQL + ' ORDER BY unix').bind(sym, d2).all()).results
        : (await db.prepare('SELECT * FROM bars WHERE symbol = ? AND ' + CANON_SQL + ' ORDER BY date, unix').bind(sym).all()).results;
      // D1 holds the live set only, so an export for anything else came back
      // empty — while the copy button beside it, reading the archive, worked.
      // Two buttons on one row must not answer from different stores.
      let exportSource = 'd1';
      if (!rows2.length && mirrorOn(env)) {
        try {
          const got = await archiveRead(env, sym, null, null, 60000);
          const want = d2 ? got.filter(r2 => r2.date === d2) : got;
          if (want.length) {
            rows2 = want.map(r2 => ({ symbol: sym, date: r2.date, time: r2.time, unix: r2.unix,
              open: r2.open, high: r2.high, low: r2.low, close: r2.close, volume: r2.volume,
              revisions: 0, first_seen: null, updated_at: null }));
            exportSource = 'archive';
          }
        } catch (e) { /* an unreachable archive must not fail the export */ }
      }
      const head = 'symbol,date,time,unix,open,high,low,close,volume,revisions,first_seen,updated_at';
      const body = rows2.map(x => [sym, x.date, x.time, x.unix, x.open, x.high, x.low, x.close, x.volume,
        x.revisions, x.first_seen, x.updated_at].join(','));
      return new Response([head].concat(body).join('\n') + '\n', { headers: { ...H,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="' + sym + (d2 ? '-' + d2 : '-all') + '.csv"',
        'X-Rows': String(rows2.length), 'X-Source': exportSource } });
    }


    if (route === 'archive') {
      // /archive                    status and size
      // /archive/schema             SQL to paste into Supabase once
      // /archive/read/NVDA[/date]   bars back out of the archive
      // /archive/fill/NVDA[,MSFT]   pull from Yahoo straight into the archive
      // /archive/prune              drop what fell out of the rolling window
      if (a === 'schema') return text(ARCHIVE_SCHEMA);
      if (!mirrorOn(env)) return json({ error: 'archive not configured', note: 'needs SUPABASE_URL and SUPABASE_KEY' }, 400);

      if (a === 'read' && b && validSym(b.toUpperCase())) {
        const s2 = b.toUpperCase();
        const d2 = url.pathname.split('/').filter(Boolean)[3];
        let from = null, to = null;
        if (d2 && /^\d{4}-\d{2}-\d{2}$/.test(d2)) {
          from = Math.floor(Date.parse(d2 + 'T00:00:00Z') / 1000) - 86400;
          to = from + 2 * 86400;
        }
        const rows = await archiveRead(env, s2, from, to, intParam(url.searchParams, 'limit') || (d2 ? 3000 : 60000));
        const wanted = d2 ? rows.filter(r2 => r2.date === d2) : rows;
        return json({ symbol: s2, date: d2 || null, count: wanted.length, rows: wanted });
      }

      if (a === 'fill' && b) {
        if (!authorized(req, url, env)) return json({ error: 'API key required' }, 401);
        const list = b.toUpperCase().split(',').map(s => s.trim()).filter(validSym);
        if (!list.length) return json({ error: 'no valid symbols' }, 400);
        // Yahoo is one request per symbol and a Worker gets 50 subrequests, so a
        // call takes what it can and names the rest rather than failing halfway.
        const BUDGET = 40;
        const done = [], skipped = [];
        let used = 0;
        for (const s2 of list) {
          if (used >= BUDGET) { skipped.push(s2); continue; }
          try {
            const { bars, error: fe } = await fetchYahoo(s2, url.searchParams.get('range') || '5d');
            used++;
            if (fe) throw new Error(fe);
            const w2 = await archiveWrite(env, s2, bars);
            used += Math.ceil(bars.length / 1000);
            done.push({ symbol: s2, fetched: bars.length, written: w2.written });
          } catch (e) {
            done.push({ symbol: s2, error: String((e && e.message) || e) });
            await logEvent(env, 'warn', 'archive_fill_failed', s2 + ': ' + ((e && e.message) || e));
          }
        }
        return json({ filled: done, skipped,
          note: skipped.length ? 'subrequest budget reached; call again with: ' + skipped.join(',') : 'complete' });
      }

      if (a === 'dates') {
        // Which sessions the archive holds, newest first. Read from one broad
        // symbol rather than counting the whole table — the question is "which
        // days exist", and SPY is in every session there is.
        // Which sessions the archive holds AND how well each is covered. A day
        // the intraday walk has only just started appears the moment ONE symbol
        // lands in it — and every other symbol then reads as "missing" for that
        // day, which is a collection in progress, not a gap to fill by hand.
        const probes = (url.searchParams.get('symbols') || 'SPY,QQQ,NVDA,AAPL,MSFT,AMZN,META,JPM,WMT,XOM')
          .split(',').map(s => s.trim().toUpperCase()).filter(validSym).slice(0, 10);
        // 2026-12-14 (Supabase egress): this ran on every scanner refresh (every 5 minutes) and read
        // every candle of 10 symbols — ~136K full rows, ~10 MB — to learn which DAYS exist. It now asks
        // each probe for 3 sample minutes (09:30, 12:00, 15:59 ET) of each weekday in the last 45 days:
        // ~100 timestamps per probe. A day counts as held when any sample is there; `bars_seen` is the
        // number of samples found (of 3), not of minutes. The answer is kept 5 minutes per isolate.
        const memoKey = probes.join(',');
        if (!url.searchParams.get('fresh') && _datesMemo && _datesMemo.key === memoKey && Date.now() - _datesMemo.t < 300000) return json(Object.assign({ cached: true }, _datesMemo.body));
        const samples = [];
        for (let k = 45; k >= 0; k--) {
          const d = new Date(Date.now() - k * 86400000), wd = d.getUTCDay();
          if (wd === 0 || wd === 6) continue;
          const day = d.toISOString().slice(0, 10);
          for (const hm of ['09:30', '12:00', '15:59']) {
            let u = Math.floor(Date.parse(day + 'T' + hm + ':00Z') / 1000) + 4 * 3600;   // EDT
            if (localDateTime(u).time !== hm) u += 3600;                                 // EST
            if (localDateTime(u).date === day && localDateTime(u).time === hm) samples.push(u);
          }
        }
        const byDay = {}, seen = {};
        let ok = 0;
        for (const p of probes) {
          try {
            const id = await archiveId(env, p, false);
            if (id == null) continue;
            const rows = JSON.parse((await sb(env, 'archive_bars?select=unix&symbol_id=eq.' + id + '&unix=in.(' + samples.join(',') + ')')).text);
            const days = {};
            rows.forEach(r2 => { const d = localDateTime(+r2.unix).date; days[d] = (days[d] || 0) + 1; });
            Object.keys(days).forEach(d => { byDay[d] = (byDay[d] || 0) + 1; seen[d] = Math.max(seen[d] || 0, days[d]); });
            ok++;
          } catch (e) { /* one unreadable probe must not hide the rest */ }
        }
        const dates = Object.keys(byDay).sort().reverse();
        // A session is "covered" when most of the probes have it. That is the
        // day worth showing; anything newer is still being collected.
        const covered = dates.filter(d => ok && byDay[d] / ok >= 0.6);
        const body = { probes: probes.length, readable: ok, dates,
          coverage: byDay, bars_seen: seen,
          covered, latest_covered: covered[0] || dates[0] || null,
          collecting: dates.filter(d => covered.indexOf(d) < 0),
          note: 'a date outside `covered` is still being collected — not a gap; dates from 3 sample minutes per weekday (last 45 days), bars_seen = samples found of 3' };
        if (ok) _datesMemo = { key: memoKey, t: Date.now(), body };
        return json(body);
      }

      if (a === 'from-d1' && b) {
        // The archive is built from Yahoo, which only reaches back ~5 trading
        // days. Anything older exists ONLY in D1, so it has to be copied across
        // before D1 is ever trimmed.
        if (!authorized(req, url, env)) return json({ error: 'API key required' }, 401);
        const list = b.toUpperCase().split(',').map(s => s.trim()).filter(validSym);
        if (!list.length) return json({ error: 'no valid symbols' }, 400);
        const done = [], skipped = [];
        let used = 0;
        for (const s2 of list) {
          if (used >= 30) { skipped.push(s2); continue; }
          const { results } = await db.prepare(
            'SELECT unix, open, high, low, close, volume FROM bars WHERE symbol = ? AND ' + CANON_SQL + ' ORDER BY unix').bind(s2).all();
          if (!results.length) { done.push({ symbol: s2, copied: 0, note: 'nothing stored in D1' }); continue; }
          const bars = results.map(r2 => ({ unix: r2.unix, o: r2.open, h: r2.high, l: r2.low, c: r2.close, v: r2.volume }));
          try {
            const w2 = await archiveWrite(env, s2, bars);
            used += Math.ceil(bars.length / 1000) + 1;
            done.push({ symbol: s2, copied: w2.written });
          } catch (e) { done.push({ symbol: s2, error: String((e && e.message) || e) }); }
        }
        return json({ copied: done, skipped,
          note: skipped.length ? 'call again with: ' + skipped.join(',') : 'complete' });
      }

      if (a === 'check' && b && validSym(b.toUpperCase())) {
        // Which days this symbol actually holds, and which are short. A fill
        // run mid-session leaves a partial day that nothing else reports.
        const s2 = b.toUpperCase();
        const rows = await archiveRead(env, s2, null, null, 60000, true);
        const byDay = {};
        rows.forEach(r2 => { byDay[r2.date] = (byDay[r2.date] || 0) + 1; });
        const days = Object.keys(byDay).sort().map(d => ({ date: d, bars: byDay[d],
          complete: byDay[d] >= 380 }));
        const short = days.filter(d => !d.complete);
        return json({ symbol: s2, days: days.length, bars: rows.length, detail: days,
          incomplete: short.map(d => d.date + ' (' + d.bars + ')'),
          note: short.length ? 'short days are usually a fill that ran mid-session; the nightly pass repairs them'
            : 'every stored day is complete' });
      }

      if (a === 'trim-d1') {
        // Trims D1 down to the recent sessions, but ONLY for days the archive
        // has been counted and found to match. A day the archive is missing, or
        // holds fewer bars of, is left alone and named in the response — Yahoo
        // cannot re-supply anything older than about a week, so a wrong delete
        // here is permanent.
        if (!authorized(req, url, env)) return json({ error: 'API key required' }, 401);
        const keep = Math.max(1, intParam(url.searchParams, 'keep') || 2);
        const dry = url.searchParams.get('apply') !== '1';
        const syms = (url.searchParams.get('symbols') || '').split(',').map(s => s.trim().toUpperCase()).filter(validSym);
        const list = syms.length ? syms : (await trackedSymbols(db, env)).map(s => s.symbol);

        const report = [];
        let deleted = 0, checked = 0;
        for (const s2 of list.slice(0, 8)) {          // a few per call; this reads the archive
          const { results: d1days } = await db.prepare(
            'SELECT date, bars FROM days WHERE symbol = ? ORDER BY date DESC').bind(s2).all();
          if (d1days.length <= keep) { report.push({ symbol: s2, skipped: 'only ' + d1days.length + ' days held' }); continue; }
          let arch = {};
          try {
            (await archiveRead(env, s2, null, null, 60000, true)).forEach(r2 => { arch[r2.date] = (arch[r2.date] || 0) + 1; });
          } catch (e) { report.push({ symbol: s2, skipped: 'archive unreadable: ' + ((e && e.message) || e) }); continue; }

          const candidates = d1days.slice(keep);       // everything older than the kept sessions
          const removable = [], held = [];
          candidates.forEach(d => {
            checked++;
            const inArchive = arch[d.date] || 0;
            if (inArchive >= d.bars) removable.push(d.date);
            else held.push(d.date + ' (d1 ' + d.bars + ' vs archive ' + inArchive + ')');
          });

          if (!dry) {
            for (const d of removable) {
              const r3 = await db.prepare('DELETE FROM bars WHERE symbol = ? AND date = ?').bind(s2, d).run();
              await db.prepare('DELETE FROM days WHERE symbol = ? AND date = ?').bind(s2, d).run();
              deleted += (r3 && r3.meta && r3.meta.changes) || 0;
            }
          }
          report.push({ symbol: s2, kept: d1days.slice(0, keep).map(d => d.date),
            removable: removable, held_back: held });
        }
        if (!dry && deleted) await logEvent(env, 'info', 'd1_trimmed', deleted + ' bars removed from D1 after archive verification');
        return json({ dry_run: dry, keep_days: keep, symbols: report.length, days_checked: checked,
          bars_deleted: dry ? 0 : deleted, report: report,
          note: dry ? 'nothing was deleted. add ?apply=1 to perform it.'
            : 'a day is only removed when the archive holds at least as many bars for it' });
      }

      if (a === 'prune') {
        if (!authorized(req, url, env)) return json({ error: 'API key required' }, 401);
        return json(await archivePrune(env));
      }

      if (a) return json({ error: 'unknown archive subcommand', got: a,
        usage: ['/archive', '/archive/schema', '/archive/read/NVDA', '/archive/check/NVDA', '/archive/fill/NVDA', '/archive/from-d1/NVDA', '/archive/trim-d1', '/archive/prune'] }, 404);

      // status: how many symbols, how many bars, how much room is left
      let symbols = [], bars = null;
      try {
        symbols = JSON.parse((await sb(env, 'archive_symbols?select=id,symbol&order=symbol.asc')).text);
        const r2 = await sb(env, 'archive_bars?select=symbol_id&limit=1',
          { headers: { Prefer: 'count=exact', Range: '0-0' } });
        const cr = r2.headers.get('content-range') || '';
        bars = cr.indexOf('/') >= 0 ? parseInt(cr.split('/')[1], 10) : null;
      } catch (e) {
        return json({ error: String((e && e.message) || e),
          note: 'if the tables are missing, run the SQL from /archive/schema' }, 500);
      }
      const estBytes = bars == null ? null : bars * 70;
      const cursor = await archiveCursor(db);
      const intraday = await archiveIntradayCursor(db);
      return json({ symbols: symbols.length, bars,
        intraday_cursor: intraday,
        intraday_progress: Math.min(100, Math.round(intraday / ARCHIVE_UNIVERSE.length * 100)) + '%',
        universe: ARCHIVE_UNIVERSE.length,
        nightly_cursor: cursor,
        nightly_progress: Math.min(100, Math.round(cursor / ARCHIVE_UNIVERSE.length * 100)) + '%',
        estimated_mb: estBytes == null ? null : Math.round(estBytes / 1048576 * 10) / 10,
        pct_of_free_500mb: estBytes == null ? null : Math.round(estBytes / 1048576 / 500 * 1000) / 10,
        window_days: ARCHIVE_DAYS,
        tracked: symbols.map(s => s.symbol),
        note: 'one row per bar, narrow schema; storage reaches a steady state once the window fills' });
    }

    if (route === 'mirror') {
      // /mirror                 status
      // /mirror/schema          the SQL to paste into Supabase once
      // /mirror/read/NVDA[/date] read straight from the mirror, bypassing D1
      // /mirror/push/NVDA       copy a symbol's stored history into the mirror
      if (a === 'schema') return text(MIRROR_SCHEMA);
      if (a === 'read' && b && validSym(b.toUpperCase())) {
        const d = url.pathname.split('/').filter(Boolean)[3];
        return json(await mirrorRead(env, b.toUpperCase(), d || null, intParam(url.searchParams, 'limit')));
      }
      if (a === 'push') {
        if (!authorized(req, url, env)) return json({ error: 'API key required' }, 401);
        if (!mirrorOn(env)) return json({ error: 'mirror not configured', note: 'set SUPABASE_URL and SUPABASE_KEY' }, 400);
        // /mirror/push/AAPL            one symbol
        // /mirror/push/AAPL,MSFT,AMZN  several
        // /mirror/push/all             everything tracked, in batches
        const want = String(b || '').toUpperCase();
        if (!want) return json({ error: 'name a symbol, a comma-separated list, or "all"' }, 400);
        let list;
        if (want === 'ALL') list = (await trackedSymbols(db, env)).map(s => s.symbol);
        else list = want.split(',').map(s => s.trim()).filter(Boolean);
        const bad = list.filter(s => !validSym(s));
        if (bad.length) return json({ error: 'bad symbol', bad: bad }, 400);

        // Each 500-bar chunk is one fetch to the mirror, and a Worker gets 50
        // subrequests per invocation. Pushing everything at once would exceed
        // that, so a call takes as many symbols as it can and reports the rest.
        const BUDGET = 40;
        const done = [], skipped = [];
        let used = 0, err = null;
        for (const s2 of list) {
          if (used >= BUDGET) { skipped.push(s2); continue; }
          const { results } = await db.prepare(
            'SELECT unix, open, high, low, close, volume, revisions, first_seen, updated_at FROM bars WHERE symbol = ? AND ' + CANON_SQL + ' ORDER BY unix')
            .bind(s2).all();
          const bars = results.map(r2 => ({ unix: r2.unix, o: r2.open, h: r2.high, l: r2.low, c: r2.close, v: r2.volume,
            revisions: r2.revisions, first_seen: r2.first_seen, updated_at: r2.updated_at }));
          let sent = 0, symErr = null;
          for (let i = 0; i < bars.length && !symErr; i += 500) {
            const r3 = await mirrorBars(env, s2, bars.slice(i, i + 500));
            used++;
            if (r3.error) symErr = r3.error; else sent += r3.mirrored || 0;
          }
          done.push({ symbol: s2, stored: bars.length, mirrored: sent, error: symErr });
          if (symErr && !err) err = s2 + ': ' + symErr;
        }
        return json({ pushed: done, skipped: skipped,
          note: skipped.length ? 'subrequest budget reached; call again to continue with: ' + skipped.join(',') : 'complete',
          error: err });
      }
      if (a === 'verify') {
        // Counts on both sides, per symbol, so "is the backup complete" has an
        // answer instead of an assumption.
        if (!mirrorOn(env)) return json({ error: 'mirror not configured' }, 400);
        const local = (await db.prepare('SELECT symbol, SUM(bars) AS bars FROM days GROUP BY symbol ORDER BY symbol').all()).results;
        const rows = [];
        for (const l of local) {
          const res = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/bars?select=symbol&symbol=eq.' + l.symbol,
            { headers: { apikey: env.SUPABASE_KEY, Authorization: 'Bearer ' + env.SUPABASE_KEY, Prefer: 'count=exact', Range: '0-0' } });
          const cr = res.headers.get('content-range') || '';
          const mirrored = cr.indexOf('/') >= 0 ? parseInt(cr.split('/')[1], 10) : null;
          rows.push({ symbol: l.symbol, local: l.bars, mirrored: mirrored,
            missing: mirrored == null ? null : Math.max(0, l.bars - mirrored),
            complete: mirrored != null && mirrored >= l.bars });
        }
        const incomplete = rows.filter(x => !x.complete).map(x => x.symbol);
        return json({ symbols: rows, incomplete: incomplete,
          summary: incomplete.length ? incomplete.length + ' symbol(s) not fully mirrored' : 'every symbol fully mirrored',
          push_next: incomplete.length ? '/mirror/push/' + incomplete.slice(0, 8).join(',') : null });
      }

      // An unrecognised subcommand must not fall through to the status page:
      // that made a typo look like a silent failure, which cost us an hour.
      if (a) return json({ error: 'unknown mirror subcommand', got: a,
        usage: ['/mirror', '/mirror/schema', '/mirror/read/NVDA', '/mirror/push/NVDA', '/mirror/push/all', '/mirror/verify'] }, 404);
      return json({ enabled: mirrorOn(env),
        url: env.SUPABASE_URL ? String(env.SUPABASE_URL).replace(/^(https:\/\/[^.]{4}).*/, '$1…') : null,
        note: mirrorOn(env) ? 'bars are copied to the mirror as they are written'
          : 'set SUPABASE_URL and SUPABASE_KEY as Worker secrets to enable',
        usage: ['/mirror/schema', '/mirror/read/NVDA', '/mirror/read/NVDA/2026-09-02',
          '/mirror/push/NVDA', '/mirror/push/AAPL,MSFT,AMZN', '/mirror/push/all', '/mirror/verify'] });
    }

    if (route === 'usage') {
      const routes = (await db.prepare('SELECT route, hits, reads, writes FROM usage_route WHERE day = ? ORDER BY reads DESC LIMIT 20')
        .bind(utcDay()).all()).results;
      const merged = routes.slice();
      Object.keys(routeMeter.map).forEach(rt => {
        const p = routeMeter.map[rt], found = merged.find(x => x.route === rt);
        if (found) { found.hits += p.hits; found.reads += p.reads; found.writes += p.writes; }
        else merged.push({ route: rt, hits: p.hits, reads: p.reads, writes: p.writes });
      });
      merged.sort((a, b) => b.reads - a.reads);
      return json(Object.assign({}, budget, {
        by_route: merged.map(x => Object.assign({}, x, {
          reads_per_hit: x.hits ? Math.round(x.reads / x.hits) : 0,
          pct_of_daily: Math.round(x.reads / READ_LIMIT * 1000) / 10
        })),
        note: 'reads_per_hit is the number to watch — anything in the thousands is scanning'
      }));
    }

    if (route === 'selfcheck') {
      // Which subsystem is broken, one at a time.
      const out = {};
      const step = async function (name, fn) { try { out[name] = await fn(); } catch (e) { out[name] = 'FAILED: ' + ((e && e.message) || e); } };
      await step('d1_binding', async function () { return env.DB ? 'present' : 'MISSING'; });
      await step('schema', async function () { const r = await db.prepare('SELECT COUNT(*) AS n FROM symbols').first(); return 'ok, ' + r.n + ' symbols'; });
      // COUNT(*) over bars is a full scan and D1 charges every row: this one
      // check was costing ~12k reads a hit. The counter table has the same
      // number for the price of a hundred rows.
      await step('bars_table', async function () { const r = await db.prepare('SELECT COALESCE(SUM(bars), 0) AS n FROM days').first(); return r.n + ' bars (from the days counters)'; });
      await step('days_table', async function () { const r = await db.prepare('SELECT COUNT(*) AS n FROM days').first(); return r.n + ' day rows'; });
      await step('runs_table', async function () { const r = await db.prepare('SELECT MAX(id) AS n FROM runs').first(); return (r.n || 0) + ' runs'; });
      await step('yahoo', async function () { const r = await fetchYahoo('SPY', '1d'); return r.error ? 'FAILED: ' + r.error : r.bars.length + ' bars'; });
      await step('cboe', async function () { const v = await fetchVenueBook('bzx', 'SPY'); return v.error ? 'FAILED: ' + v.error : 'ok via ' + v.url; });
      await step('build', async function () { return BUILD; });
      await step('collection', async function () {
        const r2 = await db.prepare("SELECT value FROM meta WHERE key = 'self_drive_at'").first();
        const { results: runs } = await db.prepare("SELECT started_at, kind FROM runs ORDER BY id DESC LIMIT 1").all();
        const lastRun = runs[0] || null;
        const ago = s => s ? Math.round((nowSec() - s) / 60) + ' min ago' : 'never';
        return 'last run: ' + (lastRun ? ago(lastRun.started_at) + ' (' + lastRun.kind + ')' : 'never')
          + ' · self-drive: ' + ago(r2 ? parseInt(r2.value, 10) : 0)
          + ' · market ' + (marketOpen() ? 'OPEN' : 'closed');
      });
      await step('view_html', async function () { return VIEW_HTML.length + ' bytes'; });
      await step('radar_html', async function () { return RADAR_HTML.length + ' bytes'; });
      await step('db_html', async function () { return DB_HTML.length + ' bytes'; });
      await step('data_html', async function () { return DATA_HTML.length + ' bytes'; });
      await step('indexes', async function () {
        const have = new Set((await db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all()).results.map(r => r.name));
        const missing = HEAVY_INDEXES.filter(x => !have.has(x.name)).map(x => x.name);
        return missing.length ? 'PENDING: ' + missing.join(',') + ' (built overnight, or /migrate)' : 'all present'; });
      await step('mirror', async function () { if (!mirrorOn(env)) return 'FAILED: not configured (SUPABASE_URL / SUPABASE_KEY)';
        const r = await mirrorRead(env, 'SPY', null, 1); return r.error ? 'FAILED: ' + r.error : 'ok, reachable'; });
      await step('kv_log', async function () { if (!env.LOG) return 'FAILED: KV binding "LOG" not configured';
        const r = await readLog(env, 1); return r.available ? r.count + ' entries today' : 'FAILED: ' + r.reason; });
      await step('usage_today', async function () { const u = await usageToday(db);
        return u.error ? 'FAILED: ' + u.error : u.reads.toLocaleString() + ' reads (' + u.read_pct + '% of daily) · ' + u.writes.toLocaleString() + ' writes (' + u.write_pct + '%)'; });
      return json({ selfcheck: out, time: new Date().toISOString() });
    }

    if ((route === 'book' || route === 'bookprobe') && sym && validSym(sym)) {
      const venues = await Promise.all(BOOK_VENUES.map(function (m) { return fetchVenueBook(m, sym); }));
      if (route === 'bookprobe') {
        // Diagnostic: which URL shape answered, per venue.
        return json({ symbol: sym, tried: BOOK_URLS.map(function (f) { return f('bzx', sym); }),
          market_open: marketOpen(),
          note: marketOpen() ? 'market is open — a failure here is a real problem'
            : 'market is CLOSED; Cboe may legitimately publish nothing right now',
          venues: venues.map(function (v) { return { venue: v.venue, ok: !v.error, url: v.url || null,
            bids: v.bids.length, asks: v.asks.length, error: v.error || null,
            attempts: v.attempts || null }; }) });
      }
      return json({ symbol: sym, fetched_at: new Date().toISOString(),
        source: 'cboe-book-viewer', summary: summariseBook(venues), venues: venues });
    }

    if (route === 'db') {
      return new Response(DB_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (route === 'radar') {
      return new Response(RADAR_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (route === 'view') {
      if (sym && !validSym(sym)) return json({ error: 'bad symbol' }, 400);
      return new Response(VIEW_HTML, { headers: { ...H, 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (route === 'status') {
      // KV puts are capped at 1,000 a day on the free tier and the only signal
      // used to be an email after the fact. Surfaced here so the spend can be
      // watched.
      var kvUsage = { snapshot_puts_today: snapCount, snapshot_cap: SNAP_MAX_PER_DAY,
        snapshot_min_gap_minutes: SNAP_MIN_GAP_MS / 60000,
        log_puts_today: logWrites.n, log_cap: LOG_WRITE_CAP,
        worst_case_daily: SNAP_MAX_PER_DAY + LOG_WRITE_CAP, free_tier: 1000,
        note: 'per isolate; Cloudflare may run several, so treat as a lower bound' };
      // Reads only symbols, days and runs — never the bars table.
      const { results } = await db.prepare(
        `SELECT s.symbol, s.last_fetch_at, s.last_bar_unix, s.last_error, s.last_backfill_at,
                COALESCE(SUM(d.bars), 0) AS bars, COUNT(d.date) AS days, COALESCE(SUM(d.revisions), 0) AS revisions
         FROM symbols s LEFT JOIN days d ON d.symbol = s.symbol GROUP BY s.symbol ORDER BY s.symbol`).all();
      const runs = (await db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT 10').all()).results;
      // What the runs themselves cost today, from the figures each run wrote on
      // its own row. Bounded: at most RUN_USAGE_SCAN rows are read whatever the
      // day looked like, and `truncated` says when that window did not reach
      // back to midnight, so a partial sum is never presented as the whole day.
      const runUsage = await runUsageToday(db);
      // Age from the bar's END. A one-minute bar stamped 16:05 covers 16:05-16:06
      // and is complete at 16:06, so at 16:07 it is 60 seconds old.
      const rows = results.map(r => ({ ...r, stale_seconds: r.last_bar_unix ? Math.max(0, t - (r.last_bar_unix + 60)) : null,
        data_stale: r.last_bar_unix ? t - r.last_bar_unix > STALE_LIMIT : true }));
      const worst = rows.filter(r => r.stale_seconds != null).reduce((m, r) => Math.max(m, r.stale_seconds), 0);
      const usage = await usageToday(db);
      return json({ time: new Date().toISOString(), today_et: todayLocal(), usage: usage, kv_usage: kvUsage, worst_stale_seconds: worst || null,
        total_bars: rows.reduce((a, r) => a + r.bars, 0), run_usage: runUsage, symbols: rows, recent_runs: runs });
    }

    if (route === 'days' && sym && validSym(sym)) {
      const { results } = await db.prepare('SELECT date, bars, first, last, revisions FROM days WHERE symbol = ? ORDER BY date DESC').bind(sym).all();
      // Days that live only in the archive must appear here too, or the date
      // picker would stop at whatever D1 happens to still hold.
      const seen = new Set(results.map(r2 => r2.date));
      const merged = results.map(r2 => Object.assign({ source: 'd1' }, r2));
      if (mirrorOn(env)) {
        try {
          const byDay = {};
          (await archiveRead(env, sym, null, null, 60000, true)).forEach(r2 => { byDay[r2.date] = (byDay[r2.date] || 0) + 1; });
          Object.keys(byDay).forEach(d => {
            if (seen.has(d)) return;
            merged.push({ date: d, bars: byDay[d], first: null, last: null, revisions: 0, source: 'archive' });
          });
          merged.sort((x, y) => (x.date < y.date ? 1 : -1));
        } catch (e) { /* the archive being unreachable must not fail the list */ }
      }
      return json({ symbol: sym, days: merged,
        d1_days: results.length, archive_only: merged.length - results.length });
    }


    // One request for the whole board instead of one per symbol. A page refresh
    // used to cost 20 requests and 7,800 rows; with ?since= it costs one
    // request and only the bars that are actually new.
    if (route === 'board') {
      const dateQ = url.searchParams.get('date');
      if (dateQ && !/^\d{4}-\d{2}-\d{2}$/.test(dateQ)) return json({ error: 'date must be YYYY-MM-DD' }, 400);
      const date = dateQ || todayLocal();
      const tracked = (await trackedSymbols(db, env)).map(s => s.symbol);
      const asked = (url.searchParams.get('symbols') || '').split(',').map(s => s.trim().toUpperCase()).filter(validSym);
      // ?universe=1 widens the board to every archived symbol. Those are served
      // from the archive, which lags the session by up to an hour, so they are
      // scanning candidates rather than live trades — and the staleness gate
      // labels them as such on their own.
      const wantUniverse = url.searchParams.get('universe') === '1';
      let syms = asked.length ? asked : tracked;
      if (wantUniverse) {
        const extra = ARCHIVE_UNIVERSE.filter(s => syms.indexOf(s) < 0);
        syms = syms.concat(extra);
      }
      if (!syms.length) return json({ date, symbols: [], rows: [] });

      const since = intParam(url.searchParams, 'since') || 0;
      if (budget.read_tier === 'frozen') {
        // Serve the last full board from KV rather than an empty answer. The
        // radar moved to this route, so this is the copy that matters now.
        const snap = await snapshotGet(env, 'BOARD', date);
        if (snap) return json(Object.assign({}, snap.payload, { from_snapshot: true, snapshot_saved_at: snap.saved_at,
          note: 'daily database budget spent; this is the last stored copy. resets at 00:00 UTC' }),
          200, { 'X-Budget-Tier': 'frozen', 'X-From-Snapshot': 'yes' });
        return json({ date, symbols: syms, rows: [], frozen: true,
          note: 'daily database budget spent and no board snapshot held; resets at 00:00 UTC' },
          200, { 'X-Budget-Tier': 'frozen', 'X-From-Snapshot': 'no' });
      }

      // D1 allows 100 bound variables per statement, and the IN list plus two
      // more blew that on the wide board. Symbols are queried in batches that
      // stay well under the limit; the union is still one logical read.
      // A board call with no cursor reads every tracked symbol's entire day.
      // That is correct for a first paint and ruinous as a habit: the same call
      // once a minute is millions of rows a session. Log it so a client that
      // has silently lost its cursor is visible rather than expensive.
      if (!since) ctx.waitUntil(logEvent(env, 'info', 'board_full_read',
        'no cursor: reading the whole day for ' + syms.length + ' symbols',
        { symbols: syms.length, date: date }));
      let results = [];
      for (let i = 0; i < syms.length; i += 60) {
        const chunk = syms.slice(i, i + 60);
        const marks = chunk.map(() => '?').join(',');
        const part = await db.prepare(
          `SELECT symbol, unix, date, time, open, high, low, close, volume FROM bars
           WHERE symbol IN (${marks}) AND date = ? AND unix > ? AND ${CANON_SQL} ORDER BY symbol, unix`)
          .bind(...chunk, date, since).all();
        part.results.forEach(r2 => results.push(r2));
      }

      // D1 holding nothing for today does not mean there is nothing: when its
      // write budget is spent the cron cannot store bars, while the archive —
      // which is in a store with no daily cap — has them. Fall back to it
      // rather than showing an empty board.
      let fromArchive = 0, notFetched = [];
      if (mirrorOn(env)) {
        // Per symbol, not per board. Checking whether the whole board was empty
        // meant that as soon as ONE symbol came back from D1, every other symbol
        // was left blank even though the archive held its bars.
        const have = new Set(results.map(r2 => r2.symbol));
        // Each missing symbol costs one archive request, and a Worker gets 50.
        // The rest are named so the client can ask again rather than being
        // silently dropped.
        // A Worker gets 50 subrequests per REQUEST, and each archive symbol now
        // costs an id lookup plus one page per 1,000 bars — so 40 symbols was
        // 80+ subrequests and the whole board died with a 503. The cap is on
        // subrequests, not on symbols.
        const PER_SYMBOL = 3;                       // id + ~2 pages for a session
        const MAX_ARCHIVE = Math.floor(40 / PER_SYMBOL);
        const allMissing = syms.filter(s => !have.has(s));
        const missing = allMissing.slice(0, MAX_ARCHIVE);
        if (allMissing.length > missing.length) notFetched = allMissing.slice(MAX_ARCHIVE);
        for (const s2 of missing) {
          try {
            // Ask for ONE session, not a two-day window capped at 500 rows. The
            // window held ~780 bars, the cap cut it at 500 in ascending order,
            // so the previous day arrived whole and the requested day arrived
            // with roughly a hundred bars — a partial session that the coverage
            // gate then correctly refused, leaving symbols stranded on old days.
            const from = Math.floor(Date.parse(date + 'T00:00:00Z') / 1000);
            const to = from + 86400 - 1;
            // a finished session changes only at the nightly sync: kept 30 minutes per isolate, so the
            // scanner's 5-minute refresh stops re-reading ~50K archive rows for the same past day (2026-12-14)
            const mk = s2 + '|' + date, hit = date < todayLocal() && _sessionMemo.get(mk);
            let day;
            if (hit && Date.now() - hit.t < 1800000) day = hit.rows;
            else {
              day = (await archiveRead(env, s2, from, to, 1000)).filter(r2 => r2.date === date);
              if (date < todayLocal() && day.length) {
                if (_sessionMemo.size > 400) _sessionMemo.clear();
                _sessionMemo.set(mk, { t: Date.now(), rows: day });
              }
            }
            const rows2 = day.filter(r2 => r2.unix > since);
            rows2.forEach(r2 => results.push(r2));
            fromArchive += rows2.length;
          } catch (e) { /* a symbol the archive does not hold is simply absent */ }
        }
        results.sort((p, q) => (p.symbol === q.symbol ? p.unix - q.unix : (p.symbol < q.symbol ? -1 : 1)));
        if (fromArchive) await logEvent(env, 'info', 'board_from_archive',
          fromArchive + ' bars served from the archive because D1 held none for ' + date);
      }
      const maxUnix = results.reduce((m, r2) => Math.max(m, r2.unix), since);
      const payload = { date, symbols: syms, since, incremental: since > 0, count: results.length,
        last_bar_unix: maxUnix || null, server_time: new Date().toISOString(),
        from_archive: fromArchive || undefined,
        not_fetched: notFetched.length ? notFetched : undefined, rows: results };
      // A full board read is the snapshot worth keeping; incremental ones hold
      // only a couple of bars and would replace a good copy with a useless one.
      if (!since && results.length && marketOpen(nowSec()) && date === todayLocal()) ctx.waitUntil(snapshotPut(env, 'BOARD', date, payload));
      return json(payload, 200, { 'X-Budget-Tier': budget.tier, 'X-Board-Rows': String(results.length) });
    }

    if (route === 'day' && sym && validSym(sym)) {
      // Frozen budget: answer from the last good snapshot instead of failing.
      if (budget.read_tier === 'frozen') {
        const snap = await snapshotGet(env, sym, b || todayLocal());
        const hdr0 = { 'X-Budget-Tier': 'frozen', 'X-From-Snapshot': snap ? 'yes' : 'no' };
        if (snap) return json(Object.assign({}, snap.payload, { from_snapshot: true, snapshot_saved_at: snap.saved_at,
          note: 'daily database budget spent; this is the last stored copy' }), 200, hdr0);
        return json({ error: 'daily database budget spent and no snapshot held for this day',
          usage: budget, note: 'resets at 00:00 UTC; stored data is unaffected' }, 503, hdr0);
      }
      let date = b;
      if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: 'date must be YYYY-MM-DD' }, 400);
      const today = todayLocal();
      const s = await db.prepare('SELECT last_fetch_at, last_bar_unix FROM symbols WHERE symbol = ?').bind(sym).first();
      const open = marketOpen(t);
      // Outside the session there is nothing new upstream, so a read is served
      // from what is stored rather than round-tripping to Yahoo and writing
      // bookkeeping rows for an unchanged answer.
      const writesTight = budget.write_tier === 'frugal' || budget.write_tier === 'frozen';
      const recentlyFetched = !!(s?.last_fetch_at && t - s.last_fetch_at < 60) || writesTight || !open;
      let fetched = null;

      if (!date) {
        const latest = await db.prepare('SELECT MAX(date) AS d FROM days WHERE symbol = ?').bind(sym).first();
        date = latest?.d || null;
        const noData = !date;
        const olderThanToday = !!date && date < today;
        const staleToday = date === today && !!s?.last_bar_unix && t - s.last_bar_unix > TOPUP_AFTER;
        // A new symbol is a write: behind the key. Tracked symbols top up freely.
        if (noData && !authorized(req, url, env)) return json({ error: 'unknown symbol; adding one requires the API key' }, 401);
        if ((noData || olderThanToday || staleToday) && !recentlyFetched) {
          fetched = await topUp(db, sym, { incremental: !noData, lastBarUnix: s?.last_bar_unix ?? null });
          const again = await db.prepare('SELECT MAX(date) AS d FROM days WHERE symbol = ?').bind(sym).first();
          date = again?.d || date;
        }
      } else if (date === today && s && !recentlyFetched && (!s.last_bar_unix || t - s.last_bar_unix > TOPUP_AFTER)) {
        fetched = await topUp(db, sym, { incremental: true, lastBarUnix: s.last_bar_unix });
      }

      const since = intParam(url.searchParams, 'since');
      if (budget.read_tier === 'frugal' && !since && date && date === todayLocal()) {
        const snap = await snapshotGet(env, sym, date);
        if (snap) return json(Object.assign({}, snap.payload, { from_snapshot: true, snapshot_saved_at: snap.saved_at,
          note: 'budget is low; serving the stored copy. pass ?since= for live incremental reads' }), 200,
          { 'X-Budget-Tier': 'frugal', 'X-From-Snapshot': 'yes' });
      }
      let rows = date ? await readDay(db, sym, date, since) : [];
      // Repair a gapped session before answering, so a hole hours old does not
      // block every decision for the rest of the day. Costs one upstream call
      // and only when a gap is actually present; a full read only, never an
      // incremental one, whose short window cannot see the whole session.
      // Reported on every full read, so "no repair happened" is distinguishable
      // from "the repair never ran".
      let repair = { attempted: false, reason: 'incremental or empty read' };
      if (date && !since && rows.length > 1) {
        repair = { attempted: true };
        try {
          repair = Object.assign({ attempted: true }, await repairSessionGaps(db, env, sym, date, rows.map(r => r.time)));
          if (repair.repaired) rows = await readDay(db, sym, date, since);
        } catch (e) { repair = { attempted: true, error: String((e && e.message) || e) }; }
      }
      // D1 is meant to hold the CURRENT session; the archive holds the history.
      // A past day D1 no longer has is served from the archive, so the two read
      // as one layer and nothing above here needs to know which store answered.
      let servedFromArchive = false;
      if (date && !rows.length && date !== today && mirrorOn(env)) {
        try {
          const from = Math.floor(Date.parse(date + 'T00:00:00Z') / 1000) - 86400;
          const got = (await archiveRead(env, sym, from, from + 3 * 86400, 3000))
            .filter(r2 => r2.date === date && (!since || r2.unix > since));
          if (got.length) {
            rows = got.map(r2 => ({ symbol: sym, unix: r2.unix, date: r2.date, time: r2.time,
              open: r2.open, high: r2.high, low: r2.low, close: r2.close, volume: r2.volume,
              first_seen: null, updated_at: null, revisions: 0 }));
            servedFromArchive = true;
          }
        } catch (e) { /* the archive being unreachable must not fail the read */ }
      }
      const lastUnix = rows.length ? rows[rows.length - 1].unix : null;
      const stale = lastUnix ? t - lastUnix : null;
      const hdr = { 'X-Symbol': sym, 'X-Date': date || 'none', 'X-Bars': String(rows.length),
        'X-Source': servedFromArchive ? 'archive' : 'd1',
        'X-Incremental': since ? 'since=' + since : 'full',
        'X-Stale-Seconds': stale == null ? 'unknown' : String(stale),
        'X-Data-Stale': String(stale == null || stale > STALE_LIMIT),
        'X-Fetched-Now': fetched ? (fetched.error ? 'error: ' + fetched.error : 'yes') : 'no',
        'X-Market-Open': String(open) };
      const payload = { symbol: sym, date, bars: rows.length, stale_seconds: stale,
        gap_repair: repair,
        fetched_now: fetched, incremental: !!since, since: since || null,
        source: servedFromArchive ? 'archive' : 'd1', rows };
      // A snapshot exists to serve the last-known state of a LIVE session if D1
      // goes over quota. Writing one for a closed market or a historical date
      // buys nothing — the archive already has that day — and every write is a
      // KV put against a 1,000/day free allowance. Sunday's overrun was the
      // replay, the lab and the bars page each reading historical days and each
      // leaving a snapshot behind, in every isolate, once a minute.
      if (!since && rows.length && open && date === today) ctx.waitUntil(snapshotPut(env, sym, date, payload));
      if (asJson) return json(payload, 200, Object.assign({ 'X-Budget-Tier': budget.tier }, hdr));
      if (!rows.length) return text(`${COLS}\n`, 404, hdr);
      return text([COLS, ...toCsvRows(sym, rows)].join('\n') + '\n', 200, hdr);
    }

    if (route === 'sync' || route === 'backfill') {
      if (!authorized(req, url, env)) return json({ error: 'API key required' }, 401);
      // Refuse to start expensive work when the day is nearly spent, rather
      // than discovering the wall halfway through a backfill.
      const u = budget;
      if (u.write_tier === 'frugal' || u.write_tier === 'frozen' || u.read_tier === 'frozen') {
        ctx.waitUntil(logEvent(env, 'quota', 'read_guard', 'refused ' + route + ' near the daily read limit', { reads: u.reads, pct: u.read_pct }));
        return json({ error: 'daily D1 read budget nearly spent', usage: u,
        note: 'reads reset at 00:00 UTC; stored data is unaffected' }, 429);
      }
      if (sym && !validSym(sym)) return json({ error: 'bad symbol' }, 400);
      if (route === 'backfill') {
        if (!sym) return json({ error: 'backfill needs a symbol: /backfill/NVDA' }, 400);
        return json(await syncMany(db, [{ symbol: sym, last_bar_unix: null }], '5d', 'backfill-one', { backfill: true }));
      }
      const all = await trackedSymbols(db, env);
      const entries = sym ? [all.find(e => e.symbol === sym) || { symbol: sym, last_bar_unix: null }] : all;
      return json(await syncMany(db, entries, '1d', sym ? 'manual-one' : 'manual-all', { incremental: true }));
    }

    return json({ error: 'not found' }, 404);
  }
}

async function scheduledRun(event, env, ctx) {
  {
    env0 = env;
    const db = env.DB ? metered(env.DB) : null;
    if (!db) return;
    await ensureSchema(db);
    const budget = await usageToday(db);
    // The cron only writes, so it follows the write budget.
    if (budget.write_tier === 'frugal' || budget.write_tier === 'frozen' || budget.read_tier === 'frozen') {
      await logEvent(env, 'quota', 'cron_skipped',
        'cron stood down: writes ' + budget.write_tier + ', reads ' + budget.read_tier,
        { reads: budget.reads, read_pct: budget.read_pct, writes: budget.writes, write_pct: budget.write_pct });
      return;
    }
    // The maintenance window is now 00:00-01:55 UTC, after the quota reset.
    const nightly = /^\*\/5 0-1 /.test(event.cron || '') || /^\*\/5 22-23/.test(event.cron || '');
    // Outstanding index work happens overnight, on a fresh day's budget, and
    // takes that run entirely so it never competes with a sync.
    if (nightly) {
      const ix = await buildIndexes(db, env, false);
      if (ix.built && ix.built.length) return;

      // The archive lives in Supabase, which has no daily write cap, so this
      // runs even when D1's budget is spent — the two are independent.
      if (mirrorOn(env)) {
        const r0 = await archiveNightlyShard(env, db, ctx, null);
        if (r0) return;                      // the archive takes the whole invocation
      }
    }
    if (!nightly && !marketOpen()) {
      await logEvent(env, 'info', 'cron_skipped_closed', 'intraday cron skipped: market closed');
      return;
    }
    if (!nightly) {
      // The universe goes to the ARCHIVE during the session, not to D1: 100
    // symbols in D1 would be ~39,000 writes a day against a 100,000 cap, and
    // Supabase has no daily write limit at all. A slice per invocation keeps
    // the whole run inside the Worker's 50-subrequest ceiling; at 10 symbols
    // every 5 minutes the universe comes round about every 50 minutes.
    const trackedNow = await trackedSymbols(db, env);
    if (mirrorOn(env)) {
      ctx.waitUntil((async () => {
        // The D1 sync and this walk share ONE invocation's 50 subrequests, so
        // the slice is whatever is left after the tracked symbols have taken
        // theirs — never a fixed number that happens to fit today.
        const BUDGET = 40;
        const SHARD = Math.max(0, Math.min(10, Math.floor((BUDGET - trackedNow.length) / 2)));
        if (!SHARD) return;
        const UNI = await universeList(db);
        let cur = await archiveIntradayCursor(db);
        if (cur >= UNI.length) cur = 0;
        const slice = UNI.slice(cur, cur + SHARD);
        let ok = 0; const failed = [];
        for (const s2 of slice) {
          try {
            // 5d, not 1d. The intraday feed intermittently omits minutes and
            // supplies them in a later request; pulling 1d here wrote today's
            // archive with the same holes, which is why the archive reads
            // 390/390 only for days the nightly 5d pass has already rewritten.
            // Same one subrequest, a series that carries the missing minutes.
            const { bars, error: fe } = await fetchYahoo(s2, '5d');
            if (fe) throw new Error(fe);
            if (bars.length) { await archiveWrite(env, s2, bars); ok++; }
          } catch (e) { failed.push(s2 + ': ' + ((e && e.message) || e)); }
        }
        await archiveIntradayCursor(db, cur + SHARD);
        if (failed.length) await logEvent(env, 'warn', 'archive_intraday_partial',
          ok + '/' + slice.length + ' archived', { failed: failed.slice(0, 5) });
      })());
    }
    const livePass = await livePassSlice(db, trackedNow);
    ctx.waitUntil(syncMany(db, livePass, '1d', 'cron', { incremental: true })
      .then(async r => { const q = mirrorQueue; mirrorQueue = [];
        // One log entry for the whole queue, never one per symbol: each entry is
        // a KV put against a 1,000-a-day budget. The message is the bare error
        // so de-duplication can fold repeats; the counts ride in `extra`, which
        // it does not compare.
        const m = await mirrorFlush(env, q);
        if (m.error) await logEvent(env, 'warn', 'mirror_failed', m.error,
          { unsent_rows: m.unsent_rows, of_rows: m.of_rows, symbols: m.symbols, posts: m.posts });
        return r; })
        .then(async r => {
          try { await healDaySummaries(db, trackedNow, todayLocal()); } catch (e) { /* a refused write waits for tomorrow */ }
          if (r.status !== 'ok') await logEvent(env, 'warn', 'cron_partial', r.status + ': ' + (r.results.filter(x => x.error).map(x => x.symbol + ' ' + x.error).join(' | ') || ''), { run_id: r.run_id });
        }));
      return;
    }
    // Nightly: one symbol per invocation keeps each run under the subrequest
    // cap. Pick the symbol whose last backfill is oldest; skip if done today.
    const dayStart = nowSec() - 20 * 3600;
    const pick = await db.prepare('SELECT symbol FROM symbols WHERE COALESCE(last_backfill_at, 0) < ? ORDER BY COALESCE(last_backfill_at, 0) ASC, symbol LIMIT 1')
      .bind(dayStart).first();
    if (!pick) return;
    ctx.waitUntil(syncMany(db, [{ symbol: pick.symbol, last_bar_unix: null }], '5d', 'cron-backfill', { backfill: true }));
  }
}
