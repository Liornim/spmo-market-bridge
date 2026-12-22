# Nightly 2026-12-22: FAIL

- archive sync with Alpaca: PASS — source: Alpaca SIP (all US exchanges), 2026-12-16..2026-12-21; minutes from Alpaca: 203963 (+ 397 no-trade minutes carried flat); minutes inserted: 51090; minutes with prices corrected to Alpaca: 0; minutes with volume corrected to Alpaca: 0; rows deleted (not a session minute): 0; not on Alpaca (archive untouched): none; symbols failed: 0
- archive audit: 524 symbol-sessions, 524 complete, 0 before the symbol's first data day (not gaps), 0 known-unfillable (in the old baseline), 0 NEW problems
- independent count check: 524 symbol-sessions, 524 OK, 0 before the symbol's first data day, 0 known-unfillable, 0 NEW problems
- audit vs count-check agreement: 524/524
- accuracy vs Alpaca: 131 sampled symbol-days, 50966 minutes compared — missing 0, extra 0, price mismatches 0, volume mismatches 0, no source 0
- main table: PASS — sessions 2026-12-11, 2026-12-14, 2026-12-15, 2026-12-16, 2026-12-17, 2026-12-18, 2026-12-21
- main table <- archive: PASS — symbol-sessions read: 131, skipped (unchanged, counts equal): 786; minutes inserted: 51090; minutes corrected to the archive: 0; symbols failed: 0
- history files (R2): PASS — range: 2021-12..2026-11; files written: 0 (regular minutes 0, pre/after minutes 0, 0.0 MB); already there (skipped): 7793; symbol-months without trades (not listed yet): 67; files in the bucket: 8047, 966.6 MB; failed: 0
- database prune: PASS — cutoff: days before 2026-11-26 (keep 25 days); symbol-days deleted (identical to their history file): 131 (73299 rows); kept because the month has no file yet: 0; kept because the file differs: 0
- pre/after-market: PASS — inserted 19750, prices corrected 0, rows in archive_ext_bars 365202
- database size: 470 MB of 500 MB (free plan)
- Supabase egress this run: 44 MB — archive_audit 15.5, archive_sync 11.7, db_prune 5.6, bars_from_archive 3.9, qa_accuracy_check 3.9, ext_sync 3.3, names_sync 0.0, hist_build 0.0, archive_from_bars 0.0, bars_trim 0.0, qa_count_check 0.0

## Failures
- database size 470 MB — over the 400 MB alarm; at 500 MB Supabase turns read-only


