// Every candle of every symbol in the archive, as CSV files for the nightly
// e-mail (.github/workflows/export.yml). Same columns as the /bars downloads:
// symbol,date,time,open,high,low,close,volume (New York time, session minutes).
// The rows are split into parts of at most PART_ROWS so each part opens in Excel
// (its limit is 1,048,576 rows). Writes into OUT_DIR and prints a summary.
import { mkdirSync, createWriteStream } from 'node:fs';

const SB = (process.env.SUPABASE_URL || '').replace(/\/$/, ''), KEY = process.env.SUPABASE_KEY || '';
const H = { apikey: KEY, Authorization: 'Bearer ' + KEY };
const OUT = process.env.OUT_DIR || 'export';
const PART_ROWS = +(process.env.PART_ROWS || 900000);
// TABLE=archive_ext_bars exports the pre/after-market archive instead (prices
// only; Yahoo has no extended-hours volume), with a session column (pre/after).
const EXT = process.env.TABLE === 'archive_ext_bars', TABLE = EXT ? 'archive_ext_bars' : 'archive_bars';
const PREFIX = EXT ? 'candles_ext' : 'candles';
const HEAD = 'symbol,date,time,open,high,low,close,volume' + (EXT ? ',session' : '') + '\n';
// FROM_DAYS (2026-11-25): export only the last N calendar days. Exporting the whole
// archive every night was a large share of the Supabase egress that got the free
// project restricted; each daily release now holds the recent days and 30 releases
// are kept, so together they still cover everything since the last closed month.
const FROM_U = process.env.FROM_DAYS ? Math.floor(Date.now() / 1000) - (+process.env.FROM_DAYS) * 86400 : null;

// New York time: one Intl lookup per UTC day
const hf = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hour12: false }), off = {};
const etOff = u => { const d = Math.floor(u / 86400); if (off[d] === undefined) off[d] = ((+hf.format(new Date((d * 86400 + 57600) * 1000))) % 24 - 16) * 3600; return off[d]; };
const p2 = n => (n < 10 ? '0' : '') + n;
function et(u) { const d = new Date((u + etOff(u)) * 1000), h = d.getUTCHours(), m = d.getUTCMinutes();
  return { date: d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate()), time: p2(h) + ':' + p2(m), mod: h * 60 + m }; }
const px = x => String(x / 10000);

async function get(path) {
  for (let a = 1; ; a++) {
    const r = await fetch(SB + '/rest/v1/' + path, { headers: H });
    if (r.status < 300) return r.json();
    if (a >= 5) throw new Error(path.slice(0, 90) + ' -> HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
    await new Promise(x => setTimeout(x, 1500 * a));
  }
}

mkdirSync(OUT, { recursive: true });
const syms = await get('archive_symbols?select=id,symbol&order=symbol.asc&limit=10000');

// Incremental mode (2026-12-14, Supabase egress): PREV_DIR holds the previous release's CSVs (downloaded
// from GitHub, which costs nothing). Each symbol's rows are taken from it up to a start day, and only
// from that day on are they read from Supabase. The start day is the earlier of: the previous file's
// last 2 sessions, and any day the nightly syncs changed since that file was made (CHANGED_DIR,
// written by nightly.yml; PREV_AT = the previous release's creation time). A symbol a sync failed
// on, a missing list, or no previous file: the whole window from Supabase, as before.
const PREV = new Map(); let refetchBase = null, fullAll = true;
const startOf = new Map();
if (process.env.PREV_DIR && FROM_U != null) {
  const { readdirSync, readFileSync } = await import('node:fs');
  const re = new RegExp('^' + PREFIX + '_part\\d+\\.csv$');
  const files = (() => { try { return readdirSync(process.env.PREV_DIR).filter(f => re.test(f)); } catch { return []; } })();
  const dates = new Set();
  for (const f of files) for (const line of readFileSync(process.env.PREV_DIR + '/' + f, 'utf8').split('\n').slice(1)) {
    if (!line) continue;
    const c1 = line.indexOf(','), sym = line.slice(0, c1), d = line.slice(c1 + 1, c1 + 11);
    (PREV.get(sym) || PREV.set(sym, []).get(sym)).push(line); dates.add(d);
  }
  const ds = [...dates].sort();
  if (ds.length >= 2 && process.env.PREV_AT && process.env.CHANGED_DIR) {
    refetchBase = ds[ds.length - 2]; fullAll = false;
    const at = process.env.PREV_AT.replace(/[-:]/g, '').slice(0, 15) + 'Z';
    const lists = (() => { try { return readdirSync(process.env.CHANGED_DIR).filter(f => f.endsWith('.json') && f >= at); } catch { return null; } })();
    if (!lists) fullAll = true;
    else for (const f of lists) {
      let j; try { j = JSON.parse(readFileSync(process.env.CHANGED_DIR + '/' + f, 'utf8'))[EXT ? 'ext' : 'regular']; } catch { j = null; }
      if (!j) { fullAll = true; break; }
      for (const [sym, v] of Object.entries(j)) {
        if (v === '*') startOf.set(sym, '0000');
        else for (const d of v) if (d < (startOf.get(sym) || '9999')) startOf.set(sym, d);
      }
    }
  }
  console.log(`incremental: previous file ${files.length} part(s), ${ds[0] || '-'}..${ds[ds.length - 1] || '-'}; ` +
    (fullAll ? 'no usable change lists — reading the whole window from Supabase' : `reading from ${refetchBase} (or an earlier changed day) on`));
}
const windowStart = FROM_U != null ? et(FROM_U).date : '0000';
let part = 0, inPart = 0, total = 0, out = null; const parts = [], perSym = [];
const open = () => { part++; inPart = 0; const f = `${OUT}/${PREFIX}_part${part}.csv`; parts.push(f); out = createWriteStream(f); out.write(HEAD); };
const write = s => new Promise(ok => out.write(s) ? ok() : out.once('drain', ok));
open();
let first = null, last = null;
let fromPrev = 0;
for (const s of syms) {
  let after = null, n = 0, fromU = FROM_U, start = null;
  if (!fullAll && PREV.has(s.symbol)) {
    start = [refetchBase, startOf.get(s.symbol) || '9999'].sort()[0];
    if (start > windowStart) {
      let buf = '';
      for (const line of PREV.get(s.symbol)) {
        const d = line.slice(s.symbol.length + 1, s.symbol.length + 11);
        if (d < windowStart || d >= start) continue;
        if (inPart >= PART_ROWS) { await write(buf); buf = ''; await new Promise(ok => out.end(ok)); open(); }
        buf += line + '\n'; inPart++; n++; total++; fromPrev++;
        if (!first || d < first) first = d; if (!last || d > last) last = d;
      }
      await write(buf);
      fromU = Math.floor(Date.parse(start + 'T04:00:00Z') / 1000);   // 00:00 ET (EDT) or 23:00 the day before (EST): rows before `start` are dropped below
    } else start = null;
  }
  for (;;) {
    const rows = await get(`${TABLE}?select=unix,o,h,l,c,v&symbol_id=eq.${s.id}&order=unix.asc&limit=1000` + (after != null ? `&unix=gt.${after}` : (fromU != null ? `&unix=gte.${fromU}` : '')));
    let buf = '';
    for (const r of rows) {
      if (r.unix % 60) continue;
      const e = et(r.unix);
      if (start && e.date < start) continue;
      if (EXT ? (e.mod >= 570 && e.mod < 960) : (e.mod < 570 || e.mod >= 960)) continue;   // regular: session minutes only, like the page
      if (inPart >= PART_ROWS) { await write(buf); buf = ''; await new Promise(ok => out.end(ok)); open(); }
      buf += `${s.symbol},${e.date},${e.time},${px(r.o)},${px(r.h)},${px(r.l)},${px(r.c)},${r.v}${EXT ? (e.mod < 570 ? ',pre' : ',after') : ''}\n`;
      inPart++; n++; total++;
      if (!first || e.date < first) first = e.date; if (!last || e.date > last) last = e.date;
    }
    await write(buf);
    if (rows.length < 1000) break;
    after = rows[rows.length - 1].unix;
  }
  perSym.push(`${s.symbol}:${n}`);
}
await new Promise(ok => out.end(ok));
console.log(`EXPORT: ${syms.length} symbols, ${total} candles, ${first}..${last}, ${parts.length} part(s) of up to ${PART_ROWS} rows` + (fromPrev ? ` (${fromPrev} taken from the previous file, ${total - fromPrev} read from Supabase)` : ''));
console.log(`EXPORT_SUMMARY${EXT ? '_EXT' : ''}=${syms.length} מניות · ${total.toLocaleString('en-US')} נרות · ${first} עד ${last}`);
console.log('per symbol: ' + perSym.join(' '));
