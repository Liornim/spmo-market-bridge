# Nightly 2026-12-27: FAIL

- archive sync with Alpaca: PASS — source: Alpaca SIP (all US exchanges), 2026-12-05..2026-12-26; minutes from Alpaca: 689468 (+ 2212 no-trade minutes carried flat); minutes inserted: 0; minutes with prices corrected to Alpaca: 0; minutes with volume corrected to Alpaca: 0; rows deleted (not a session minute): 0; not on Alpaca (archive untouched): none; symbols failed: 0
- archive audit: 1834 symbol-sessions, 1834 complete, 0 before the symbol's first data day (not gaps), 0 known-unfillable (in the old baseline), 0 NEW problems
- independent count check: 1834 symbol-sessions, 1834 OK, 0 before the symbol's first data day, 0 known-unfillable, 0 NEW problems
- audit vs count-check agreement: 1834/1834
- accuracy vs Alpaca: 393 sampled symbol-days, 147057 minutes compared — missing 1139, extra 0, price mismatches 0, volume mismatches 0, no source 0
- main table: FAIL — sessions 2026-12-16, 2026-12-17, 2026-12-18, 2026-12-21, 2026-12-22, 2026-12-23, 2026-12-24
- main table <- archive: PASS — symbol-sessions read: 131, skipped (unchanged, counts equal): 786; minutes inserted: 0; minutes corrected to the archive: 0; symbols failed: 0
- history files (R2): PASS — range: 2021-12..2026-11; files written: 0 (regular minutes 0, pre/after minutes 0, 0.0 MB); already there (skipped): 7793; symbol-months without trades (not listed yet): 67; files in the bucket: 8047, 966.6 MB; failed: 0
- database prune: PASS — cutoff: days before 2026-12-01 (keep 25 days); symbol-days deleted (identical to their history file): 131 (71936 rows); kept because the month has no file yet: 0; kept because the file differs: 0
- pre/after-market: PASS — inserted 0, prices corrected 0, rows in archive_ext_bars 375465
- database size: 471 MB of 500 MB (free plan)
- Supabase egress this run: 146 MB — archive_sync 52.6, archive_audit 52.6, ext_sync 20.0, qa_accuracy_check 11.2, db_prune 5.5, bars_from_archive 4.5, names_sync 0.0, hist_build 0.0, archive_from_bars 0.0, bars_trim 0.0, qa_count_check 0.0

## Failures
- accuracy: ADI 2026-12-24 missing=5 price_mismatch=0
- accuracy: AVGO 2026-12-24 missing=145 price_mismatch=0
- accuracy: AXP 2026-12-24 missing=17 price_mismatch=0
- accuracy: BKNG 2026-12-24 missing=3 price_mismatch=0
- accuracy: BLK 2026-12-24 missing=5 price_mismatch=0
- accuracy: BSX 2026-12-24 missing=16 price_mismatch=0
- accuracy: C 2026-12-24 missing=4 price_mismatch=0
- accuracy: CRWD 2026-12-24 missing=43 price_mismatch=0
- accuracy: DELL 2026-12-24 missing=72 price_mismatch=0
- accuracy: DIS 2026-12-24 missing=21 price_mismatch=0
- accuracy: GOOGL 2026-12-24 missing=151 price_mismatch=0
- accuracy: HD 2026-12-24 missing=12 price_mismatch=0
- accuracy: IBM 2026-12-24 missing=11 price_mismatch=0
- accuracy: ICE 2026-12-24 missing=5 price_mismatch=0
- accuracy: INTU 2026-12-24 missing=5 price_mismatch=0
- accuracy: ISRG 2026-12-24 missing=8 price_mismatch=0
- accuracy: KKR 2026-12-24 missing=2 price_mismatch=0
- accuracy: KLAC 2026-12-24 missing=23 price_mismatch=0
- accuracy: MCD 2026-12-24 missing=4 price_mismatch=0
- accuracy: META 2026-12-24 missing=103 price_mismatch=0
- accuracy: MRK 2026-12-24 missing=21 price_mismatch=0
- accuracy: QCOM 2026-12-24 missing=9 price_mismatch=0
- accuracy: RTX 2026-12-24 missing=4 price_mismatch=0
- accuracy: SCHW 2026-12-24 missing=5 price_mismatch=0
- accuracy: SHOP 2026-12-24 missing=23 price_mismatch=0
- accuracy: SMCI 2026-12-24 missing=117 price_mismatch=0
- accuracy: SPY 2026-12-24 missing=154 price_mismatch=0
- accuracy: SYK 2026-12-24 missing=2 price_mismatch=0
- accuracy: T 2026-12-24 missing=52 price_mismatch=0
- accuracy: UNH 2026-12-24 missing=31 price_mismatch=0
- accuracy: XLK 2026-12-24 missing=33 price_mismatch=0
- accuracy: XOM 2026-12-24 missing=33 price_mismatch=0
- main table check: FAIL (see bars_trim.log)
- database size 471 MB — over the 400 MB alarm; at 500 MB Supabase turns read-only


