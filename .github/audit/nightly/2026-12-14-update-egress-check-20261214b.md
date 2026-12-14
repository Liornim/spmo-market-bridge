# Update 2026-12-14 16:20: FAIL

request: egress-check-20261214b · symbols: AAPL,NVDA · days back: 5

- symbols: requested 2; already in the archive 2; REGISTERED: none; REJECTED: none
- archive sync with Alpaca: PASS — source: Alpaca SIP (all US exchanges), 2026-12-09..2026-12-14; minutes from Alpaca: 2340 (+ 0 no-trade minutes carried flat); minutes inserted: 0; minutes with prices corrected to Alpaca: 0; minutes with volume corrected to Alpaca: 0; rows deleted (not a session minute): 0; not on Alpaca (archive untouched): none; symbols failed: 0
- archive audit: 6 symbol-sessions, 6 complete, 0 before the symbol's first data day (not gaps), 0 known-unfillable (in the old baseline), 0 NEW problems
- independent count check: 6 symbol-sessions, 6 OK, 0 before the symbol's first data day, 0 known-unfillable, 0 NEW problems
- audit vs count-check agreement: 6/6
- accuracy vs Alpaca: 8 sampled symbol-days, 2340 minutes compared — missing 0, extra 0, price mismatches 0, volume mismatches 0, no source 2
- main table: PASS — sessions 2026-12-03, 2026-12-04, 2026-12-07, 2026-12-08, 2026-12-09, 2026-12-10, 2026-12-11
- main table <- archive: PASS — symbol-sessions read: 2, skipped (unchanged, counts equal): 12; minutes inserted: 0; minutes corrected to the archive: 0; symbols failed: 0
- pre/after-market: PASS — inserted 10, prices corrected 0, rows in archive_ext_bars 503508
- database size: 486 MB of 500 MB (free plan)
- Supabase egress this run: 1 MB — archive_sync 0.2, ext_sync 0.2, archive_audit 0.2, qa_accuracy_check 0.2, register_symbols 0.0, names_sync 0.0, bars_from_archive 0.0, archive_from_bars 0.0, bars_trim 0.0, qa_count_check 0.0

## Failures
- database size 486 MB — over the 400 MB alarm; at 500 MB Supabase turns read-only


