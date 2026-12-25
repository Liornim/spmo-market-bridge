# Nightly 2026-12-25: FAIL

- archive sync with Alpaca: PASS — source: Alpaca SIP (all US exchanges), 2026-12-19..2026-12-24; minutes from Alpaca: 179731 (+ 1049 no-trade minutes carried flat); minutes inserted: 27510; minutes with prices corrected to Alpaca: 4; minutes with volume corrected to Alpaca: 150; rows deleted (not a session minute): 0; not on Alpaca (archive untouched): none; symbols failed: 0
- archive audit: 524 symbol-sessions, 524 complete, 0 before the symbol's first data day (not gaps), 0 known-unfillable (in the old baseline), 0 NEW problems
- independent count check: 524 symbol-sessions, 524 OK, 0 before the symbol's first data day, 0 known-unfillable, 0 NEW problems
- audit vs count-check agreement: 524/524
- accuracy vs Alpaca: 131 sampled symbol-days, 44218 minutes compared — missing 1686, extra 0, price mismatches 0, volume mismatches 0, no source 0
- main table: FAIL — sessions 2026-12-16, 2026-12-17, 2026-12-18, 2026-12-21, 2026-12-22, 2026-12-23, 2026-12-24
- main table <- archive: PASS — symbol-sessions read: 258, skipped (unchanged, counts equal): 659; minutes inserted: 27510; minutes corrected to the archive: 154; symbols failed: 0
- history files (R2): PASS — range: 2021-12..2026-11; files written: 0 (regular minutes 0, pre/after minutes 0, 0.0 MB); already there (skipped): 7793; symbol-months without trades (not listed yet): 67; files in the bucket: 8047, 966.6 MB; failed: 0
- database prune: PASS — cutoff: days before 2026-11-29 (keep 25 days); symbol-days deleted (identical to their history file): 0 (0 rows); kept because the month has no file yet: 0; kept because the file differs: 0
- pre/after-market: PASS — inserted 9828, prices corrected 0, rows in archive_ext_bars 375465
- database size: 471 MB of 500 MB (free plan)
- Supabase egress this run: 43 MB — archive_audit 13.7, archive_sync 11.6, bars_from_archive 10.3, ext_sync 4.2, qa_accuracy_check 3.4, names_sync 0.0, hist_build 0.0, archive_from_bars 0.0, bars_trim 0.0, db_prune 0.0, qa_count_check 0.0

## Failures
- accuracy: AAPL 2026-12-24 missing=141 price_mismatch=0
- accuracy: ADI 2026-12-24 missing=5 price_mismatch=0
- accuracy: AVGO 2026-12-24 missing=145 price_mismatch=0
- accuracy: AXP 2026-12-24 missing=17 price_mismatch=0
- accuracy: BAC 2026-12-24 missing=62 price_mismatch=0
- accuracy: BITX 2026-12-24 missing=160 price_mismatch=0
- accuracy: BLK 2026-12-24 missing=5 price_mismatch=0
- accuracy: BMY 2026-12-24 missing=16 price_mismatch=0
- accuracy: BRK-B 2026-12-24 missing=38 price_mismatch=0
- accuracy: BSX 2026-12-24 missing=16 price_mismatch=0
- accuracy: COP 2026-12-24 missing=4 price_mismatch=0
- accuracy: CVX 2026-12-24 missing=15 price_mismatch=0
- accuracy: DELL 2026-12-24 missing=72 price_mismatch=0
- accuracy: DIS 2026-12-24 missing=21 price_mismatch=0
- accuracy: GOOGL 2026-12-24 missing=151 price_mismatch=0
- accuracy: GS 2026-12-24 missing=11 price_mismatch=0
- accuracy: HOOD 2026-12-24 missing=139 price_mismatch=0
- accuracy: IBM 2026-12-24 missing=11 price_mismatch=0
- accuracy: ICE 2026-12-24 missing=5 price_mismatch=0
- accuracy: LMT 2026-12-24 missing=9 price_mismatch=0
- accuracy: META 2026-12-24 missing=103 price_mismatch=0
- accuracy: MRVL 2026-12-24 missing=147 price_mismatch=0
- accuracy: PG 2026-12-24 missing=19 price_mismatch=0
- accuracy: PGR 2026-12-24 missing=3 price_mismatch=0
- accuracy: PLD 2026-12-24 missing=5 price_mismatch=0
- accuracy: QCOM 2026-12-24 missing=9 price_mismatch=0
- accuracy: SCHW 2026-12-24 missing=5 price_mismatch=0
- accuracy: SHOP 2026-12-24 missing=23 price_mismatch=0
- accuracy: SMCI 2026-12-24 missing=117 price_mismatch=0
- accuracy: SO 2026-12-24 missing=7 price_mismatch=0
- accuracy: UBER 2026-12-24 missing=49 price_mismatch=0
- accuracy: UNH 2026-12-24 missing=31 price_mismatch=0
- accuracy: VRTX 2026-12-24 missing=2 price_mismatch=0
- accuracy: VZ 2026-12-24 missing=44 price_mismatch=0
- accuracy: WFC 2026-12-24 missing=11 price_mismatch=0
- accuracy: XLF 2026-12-24 missing=35 price_mismatch=0
- accuracy: XOM 2026-12-24 missing=33 price_mismatch=0
- main table check: FAIL (see bars_trim.log)
- database size 471 MB — over the 400 MB alarm; at 500 MB Supabase turns read-only


