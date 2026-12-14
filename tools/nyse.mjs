// NYSE calendar for the Node tools: full holidays and 13:00 early closes, by rule
// (the same rules as tools/qa_count_check.mjs and tools/core/nyse.py).
const ymdOf = (y, m, d) => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
const dow = ymd => new Date(ymd + 'T12:00:00Z').getUTCDay();
const addDays = (ymd, n) => { const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
function nthWeekday(y, m, weekday, n) {
  if (n > 0) { const first = dow(ymdOf(y, m, 1)); return ymdOf(y, m, 1 + ((weekday - first + 7) % 7) + (n - 1) * 7); }
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate(), lastDow = dow(ymdOf(y, m, lastDay));
  return ymdOf(y, m, lastDay - ((lastDow - weekday + 7) % 7));
}
function easterSunday(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  return ymdOf(y, Math.floor((h + l - 7 * m + 114) / 31), ((h + l - 7 * m + 114) % 31) + 1);
}
function observed(ymd, allowFridayBefore = true) {
  const w = dow(ymd);
  if (w === 6) return allowFridayBefore ? addDays(ymd, -1) : null;
  if (w === 0) return addDays(ymd, 1);
  return ymd;
}
export function nyseHolidays(y) {
  const h = new Set(), put = d => { if (d) h.add(d); };
  put(observed(ymdOf(y, 1, 1), false)); put(nthWeekday(y, 1, 1, 3)); put(nthWeekday(y, 2, 1, 3));
  put(addDays(easterSunday(y), -2)); put(nthWeekday(y, 5, 1, -1)); if (y >= 2022) put(observed(ymdOf(y, 6, 19)));
  put(observed(ymdOf(y, 7, 4))); put(nthWeekday(y, 9, 1, 1)); put(nthWeekday(y, 11, 4, 4)); put(observed(ymdOf(y, 12, 25)));
  return h;
}
export function nyseEarlyCloses(y) {
  const s = new Set(), jul3 = ymdOf(y, 7, 3);
  if (dow(jul3) >= 1 && dow(jul3) <= 5 && !nyseHolidays(y).has(jul3)) s.add(jul3);
  s.add(addDays(nthWeekday(y, 11, 4, 4), 1));
  const dec24 = ymdOf(y, 12, 24); if (dow(dec24) >= 1 && dow(dec24) <= 5 && !nyseHolidays(y).has(dec24)) s.add(dec24);
  return s;
}
export const isHoliday = ymd => nyseHolidays(+ymd.slice(0, 4)).has(ymd);
export const isEarlyClose = ymd => nyseEarlyCloses(+ymd.slice(0, 4)).has(ymd);
