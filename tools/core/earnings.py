"""Earnings calendar for the /core stocks -> core/earnings.json.

Source: Nasdaq's public earnings calendar (api.nasdaq.com/api/calendar/earnings?date=YYYY-MM-DD), one request per
calendar day (weekends included: some companies report on a Saturday) from 100 days back to 75 days ahead (a full quarter back, so every stock has its last report). For each of
our symbols keeps every report date in the window ('events'), with the time of day Nasdaq gives: 'pre' (before the open), 'after' (after the close) or
'unknown'. Dates are the company's announced/expected dates as Nasdaq lists them; an unconfirmed date can move.
"""
import json, os, sys, time, datetime, urllib.request
from zoneinfo import ZoneInfo

ROOT = sys.argv[1] if len(sys.argv) > 1 else '.'
OUT = os.path.join(ROOT, 'core', 'earnings.json')
UA = {'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      'Accept': 'application/json, text/plain, */*', 'Origin': 'https://www.nasdaq.com', 'Referer': 'https://www.nasdaq.com/'}
TIME = {'time-pre-market': 'pre', 'time-after-hours': 'after'}

cd = json.load(open(os.path.join(ROOT, 'core', 'core_data.json')))
ours = {r[0].replace('-', '.'): r[0] for r in cd['list']['rows']}   # BRK-B is BRK.B at Nasdaq
# the exchange's date, not the runner's UTC date (the nightly runs around midnight UTC = evening in New York)
today = datetime.datetime.now(ZoneInfo('America/New_York')).date()
prev = json.load(open(OUT)) if os.path.exists(OUT) else {}
seen, fails = {}, []
consecutive = 0
for k in range(-100, 76):
    d = today + datetime.timedelta(days=k)
    url = f'https://api.nasdaq.com/api/calendar/earnings?date={d.isoformat()}'
    if consecutive >= 8:   # the source is down or blocking: stop instead of running past the job's time limit
        fails.append(d.isoformat()); continue
    for attempt in range(2):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=12) as r:
                rows = ((json.loads(r.read()).get('data') or {}).get('rows')) or []
            break
        except Exception as e:
            rows = None; time.sleep(2 * (attempt + 1))
    if rows is None:
        consecutive += 1
        fails.append(d.isoformat())
        # keep what the previous run knew about this day rather than dropping it
        for s, v in (prev.get('symbols') or {}).items():
            for ev in v.get('events', []):
                if ev[0] == d.isoformat(): seen.setdefault(s, []).append(tuple(ev))
        continue
    consecutive = 0
    for x in rows:
        s = ours.get((x.get('symbol') or '').upper())
        if s: seen.setdefault(s, []).append((d.isoformat(), TIME.get(x.get('time'), 'unknown'), x.get('fiscalQuarterEnding')))
    time.sleep(0.35)

n_days = 176
source = 'api.nasdaq.com earnings calendar'
WORKER = 'https://spmo-market-bridge.noamharelnim.workers.dev'


def yahoo_next(sym):
    """Next report date from Yahoo's calendarEvents, read through the Worker (/xa/yahoo_qs, the same route analysts.py
    uses). Yahoo gives no time of day, so the time is 'unknown' unless the previous calendar already had that date."""
    for i in range(2):
        try:
            with urllib.request.urlopen(urllib.request.Request(f'{WORKER}/xa/yahoo_qs/{sym}?modules=calendarEvents', headers={'User-Agent': UA['User-Agent']}), timeout=30) as r:
                j = json.loads(r.read())
            res = ((j.get('quoteSummary') or {}).get('result') or [None])[0]
            if not res: return None
            ds = ((res.get('calendarEvents') or {}).get('earnings') or {}).get('earningsDate') or []
            out = []
            for x in ds:
                f = x.get('fmt') if isinstance(x, dict) else None
                if not f and isinstance(x, dict) and x.get('raw'):
                    f = datetime.datetime.fromtimestamp(int(x['raw']), ZoneInfo('America/New_York')).date().isoformat()
                if f: out.append(f)
            return min(out) if out else None
        except Exception:
            time.sleep(2 * (i + 1))
    return None


if len(fails) > 45:
    # Nasdaq is blocked or broken (from 16.12.2026 every day fails from GitHub's runners): instead of freezing the
    # calendar, keep the previous file's past reports and take each symbol's next report date from Yahoo.
    prev_syms = prev.get('symbols') or {}
    seen, y_missing = {}, []
    for s in sorted(set(ours.values())):
        old = prev_syms.get(s) or {}
        old_ev = [tuple(e[:2]) for e in (old.get('events') or [])]
        past = [e for e in old_ev if e[0] < today.isoformat()]
        nx = yahoo_next(s)
        time.sleep(0.3)
        if nx and nx >= today.isoformat():
            t = next((e[1] for e in old_ev if e[0] == nx), 'unknown')
            fut = [(nx, t)]
        else:
            # Yahoo has nothing ahead (ETFs, or the call failed): keep what the previous calendar listed ahead
            fut = [e for e in old_ev if e[0] >= today.isoformat()]
            if not nx: y_missing.append(s)
        if past or fut: seen[s] = past + fut
    print(f'earnings: Nasdaq failed {len(fails)} of {n_days} days; Yahoo fallback: {len(seen)} symbols, no Yahoo date for {len(y_missing)}')
    if len(ours) - len(y_missing) < 60:
        # the fallback is broken too: keep the previous file and fail the step loudly
        sys.exit(f'earnings: {len(fails)} of {n_days} days failed and the Yahoo fallback answered for only {len(ours) - len(y_missing)} symbols, previous earnings.json kept')
    source = 'Yahoo calendarEvents via the Worker (Nasdaq unreachable); past reports kept from the last Nasdaq calendar'
if len(seen) < 60:
    # a source that answers but lists (almost) nobody is broken too
    sys.exit(f'earnings: only {len(seen)} of {len(ours)} symbols found, previous earnings.json kept')
out = {'built': datetime.datetime.utcnow().strftime('%Y-%m-%d %H:%MZ'), 'source': source,
       'ny_date': today.isoformat(),
       'window': [(today - datetime.timedelta(days=100)).isoformat(), (today + datetime.timedelta(days=75)).isoformat()],
       'failed_days': fails, 'not_found': sorted(set(ours.values()) - set(seen)), 'symbols': {}}
for s, lst in seen.items():
    lst = sorted(set(lst))
    # last/next relative to the New York date (state.py re-derives both relative to the session it describes)
    past = [x for x in lst if x[0] < today.isoformat()]; fut = [x for x in lst if x[0] >= today.isoformat()]
    out['symbols'][s] = {'events': [list(x[:2]) for x in lst],
                         'last': past[-1][0] if past else None, 'last_time': past[-1][1] if past else None,
                         'next': fut[0][0] if fut else None, 'next_time': fut[0][1] if fut else None}
json.dump(out, open(OUT, 'w'), indent=0)
print(f"earnings: {len(out['symbols'])} of {len(ours)} symbols found, {len(fails)} failed days, not found: {out['not_found']}")
