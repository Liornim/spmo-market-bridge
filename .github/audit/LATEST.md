# Nightly 2026-12-31: FAIL

- archive sync with Alpaca: PASS — source: Alpaca SIP (all US exchanges), 2026-12-25..2026-12-30; minutes from Alpaca: 151872 (+ 1398 no-trade minutes carried flat); minutes inserted: 51090; minutes with prices corrected to Alpaca: 6; minutes with volume corrected to Alpaca: 157; rows deleted (not a session minute): 0; not on Alpaca (archive untouched): none; symbols failed: 0
- archive audit: 393 symbol-sessions, 393 complete, 0 before the symbol's first data day (not gaps), 0 known-unfillable (in the old baseline), 0 NEW problems
- independent count check: 393 symbol-sessions, 393 OK, 0 before the symbol's first data day, 0 known-unfillable, 0 NEW problems
- audit vs count-check agreement: 393/393
- accuracy vs Alpaca: 131 sampled symbol-days, 50663 minutes compared — missing 0, extra 0, price mismatches 0, volume mismatches 0, no source 0
- main table: FAIL — sessions 2026-12-21, 2026-12-22, 2026-12-23, 2026-12-24, 2026-12-28, 2026-12-29, 2026-12-30
- main table <- archive: PASS — symbol-sessions read: 257, skipped (unchanged, counts equal): 660; minutes inserted: 51090; minutes corrected to the archive: 163; symbols failed: 0
- history files (R2): PASS — range: 2021-12..2026-11; files written: 0 (regular minutes 0, pre/after minutes 0, 0.0 MB); already there (skipped): 7793; symbol-months without trades (not listed yet): 67; files in the bucket: 8047, 966.6 MB; failed: 0
- database prune: PASS — cutoff: days before 2026-12-05 (keep 25 days); symbol-days deleted (identical to their history file): 0 (0 rows); kept because the month has no file yet: 524; kept because the file differs: 0
- pre/after-market: PASS — inserted 15258, prices corrected 1, rows in archive_ext_bars 401639
- database size: 471 MB of 500 MB (free plan)
- Supabase egress this run: 60 MB — db_prune 22.1, bars_from_archive 12.0, archive_audit 11.6, archive_sync 7.7, qa_accuracy_check 3.9, ext_sync 2.4, names_sync 0.0, hist_build 0.0, archive_from_bars 0.0, bars_trim 0.0, qa_count_check 0.0

## Failures
- main table check: FAIL (see bars_trim.log)
- database size 471 MB — over the 400 MB alarm; at 500 MB Supabase turns read-only


