# Nightly 2026-12-08: FAIL

- archive sync with Alpaca: PASS — source: Alpaca SIP (all US exchanges), 2026-12-01..2026-12-08; minutes from Alpaca: 254951 (+ 499 no-trade minutes carried flat); minutes inserted: 51090; minutes with prices corrected to Alpaca: 0; minutes with volume corrected to Alpaca: 0; rows deleted (not a session minute): 0; not on Alpaca (archive untouched): none; symbols failed: 0
- archive audit: 655 symbol-sessions, 655 complete, 0 before the symbol's first data day (not gaps), 0 known-unfillable (in the old baseline), 0 NEW problems
- independent count check: 655 symbol-sessions, 655 OK, 0 before the symbol's first data day, 0 known-unfillable, 0 NEW problems
- audit vs count-check agreement: 655/655
- accuracy vs Alpaca: 393 sampled symbol-days, 126810 minutes compared — missing 0, extra 0, price mismatches 0, volume mismatches 0, no source 67
- main table: FAIL — sessions 2026-11-27, 2026-11-30, 2026-12-01, 2026-12-02, 2026-12-03, 2026-12-04, 2026-12-07
- main table <- archive: PASS — minutes inserted: 51090; minutes corrected to the archive: 0; symbols failed: 0
- history files (R2): PASS — range: 2021-12..2026-11; files written: 0 (regular minutes 0, pre/after minutes 0, 0.0 MB); already there (skipped): 7793; symbol-months without trades (not listed yet): 67; files in the bucket: 8047, 966.6 MB; failed: 0
- database prune: PASS — cutoff: days before 2026-11-03 (keep 35 days); symbol-days deleted (identical to their history file): 131 (71931 rows); kept because the month has no file yet: 0; kept because the file differs: 0
- pre/after-market: PASS — inserted 20337, prices corrected 0, rows in archive_ext_bars 544654
- database size: 486 MB of 500 MB (free plan)

## Failures
- main table check: FAIL (see bars_trim.log)
- database size 486 MB — over the 400 MB alarm; at 500 MB Supabase turns read-only


