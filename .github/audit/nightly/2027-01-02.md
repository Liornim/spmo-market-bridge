# Nightly 2027-01-02: FAIL

- archive sync with Alpaca: PASS — source: Alpaca SIP (all US exchanges), 2026-12-27..2027-01-01; minutes from Alpaca: 202485 (+ 1875 no-trade minutes carried flat); minutes inserted: 0; minutes with prices corrected to Alpaca: 4; minutes with volume corrected to Alpaca: 153; rows deleted (not a session minute): 0; not on Alpaca (archive untouched): none; symbols failed: 0
- archive audit: 524 symbol-sessions, 524 complete, 0 before the symbol's first data day (not gaps), 0 known-unfillable (in the old baseline), 0 NEW problems
- independent count check: 524 symbol-sessions, 524 OK, 0 before the symbol's first data day, 0 known-unfillable, 0 NEW problems
- audit vs count-check agreement: 524/524
- accuracy vs Alpaca: 131 sampled symbol-days, 50582 minutes compared — missing 0, extra 0, price mismatches 0, volume mismatches 0, no source 0
- main table: FAIL — sessions 2026-12-22, 2026-12-23, 2026-12-24, 2026-12-28, 2026-12-29, 2026-12-30, 2026-12-31
- main table <- archive: PASS — symbol-sessions read: 131, skipped (unchanged, counts equal): 786; minutes inserted: 0; minutes corrected to the archive: 157; symbols failed: 0
- history files (R2): PASS — range: 2022-01..2026-12; files written: 131 (regular minutes 1100400, pre/after minutes 421975, 18.6 MB); already there (skipped): 7666; symbol-months without trades (not listed yet): 63; files in the bucket: 8178, 985.1 MB; failed: 0
- database prune: PASS — cutoff: days before 2026-12-07 (keep 25 days); symbol-days deleted (identical to their history file): 524 (291903 rows); kept because the month has no file yet: 0; kept because the file differs: 0
- pre/after-market: PASS — inserted 0, prices corrected 0, rows in archive_ext_bars 416128
- database size: 364 MB of 500 MB (free plan)
- Supabase egress this run: 70 MB — db_prune 22.1, archive_sync 15.5, archive_audit 15.5, bars_from_archive 8.4, ext_sync 4.6, qa_accuracy_check 3.9, names_sync 0.0, hist_build 0.0, archive_from_bars 0.0, bars_trim 0.0, qa_count_check 0.0

## Failures
- main table check: FAIL (see bars_trim.log)

## Warnings
- database size 364 MB — approaching the 400 MB alarm
