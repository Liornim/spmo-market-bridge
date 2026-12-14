# Supabase egress — budget and who reads what

The Supabase project is on the free plan, which meters every byte read out of it (egress), about
5 GB a month. Past that, Supabase restricts the project and every request answers HTTP 402
`exceed_egress_quota`. That happened 22.11–2.12.2026: the daily export could not read the archive,
no `candles-*` release was made for 11 days, and core-state stopped on a gap in the history (fixed by a
one-off 26-day export on 14.12).

## Measuring it

`tools/egress_meter.mjs` is loaded into every Node step of `nightly.yml` and `export.yml`
(`NODE_OPTIONS=--import …`). It counts the response bytes of every call to `SUPABASE_URL` and appends
one line per script to `.github/audit/egress.csv` (`date,workflow,script,requests,mb`). The nightly
report (`.github/audit/LATEST.md`) has a line "Supabase egress this run" with the per-step MB, and
warns above 150 MB per run (≈ 5 GB at 30 runs a month).

## What changed on 14.12.2026 (and why)

| Consumer | Before | After |
|---|---|---|
| `archive_audit.mjs` (nightly) | read the WHOLE archive every night (~35 days × 131 symbols), whatever `AUDIT_FROM` said | reads from `AUDIT_FROM` (the sync window) only. Holidays and 13:00 early closes come from `tools/nyse.mjs` (Thanksgiving was reported as 131 EMPTY days) |
| `bars_from_archive.mjs` (nightly) | 7 sessions × 2 tables, every symbol | only the newest session, the days `archive_sync` changed tonight (`CHANGED_FILE`), and days whose HEAD counts differ |
| `archive_from_bars.mjs` (nightly) | read every row of `bars` to copy what the archive lacks | HEAD counts first; reads `bars` only for a symbol whose archive is short (`COPY_ALL=1` = old behaviour) |
| sync window (nightly) | 7 days weekdays, 30 on Sunday | 5 days weekdays (3–4 sessions), 21 on Sunday |
| accuracy sample (nightly) | 3 days per symbol | 1 on weekdays, 3 on Sunday |
| database keeps | 35 days | 25 days (`KEEP_DAYS`; older days are in the R2 history files). Manual "Update DB" requests are capped at 24 days back |
| `export_all.mjs` (daily release) | the whole 10-day window from Supabase | starts from the previous release (GitHub) and reads only its last 2 sessions + the days the nightly syncs changed since (`.github/audit/changed/*.json`). Full window on Sunday, on a manual run, or when tonight's nightly report is missing |
| Worker `/archive/dates` (scanner page, every 5 min) | every candle of 10 symbols (~136K rows, ~10 MB) to list which days exist | 3 sample minutes per weekday per probe (~6 KB), answer kept 5 min per isolate (`?fresh=1` skips it) |
| Worker `/board?universe=1` | re-read each archive symbol's session every 5 min | a finished session is kept 30 min per isolate |
| Worker `/archive/check`, `/days`, trim, diagnostics | full rows to count minutes per day | `select=unix` only |

Also on 14.12: `export.yml` no longer skips (green) when GitHub starts the cron late — a late run
exports instead; it skips only 00:00–01:59 Israel time.

## Other limit to watch

Database size: 486 MB of the free plan's 500 MB (nightly report, "database size"). Postgres reuses the
space of pruned rows, so keeping 25 days instead of 35 should stop the growth, but the reported size only
shrinks after a VACUUM FULL in the Supabase dashboard.
