# Run logs

## 1797958251366: unattended run, 22–23 December 2026

Target: [afterhours-demo-app](https://github.com/RuthiKode/afterhours-demo-app) at `f2b2b4b`, whose bugs are seeded on purpose.
Afterhours code: commit `57fa7f2`.
Command: `npm run night -- --target afterhours-demo-app --hours 6.25 --interval-minutes 20`

| | |
|---|---|
| Start | 2026-12-22 16:50:51 UTC (22:20 IST) |
| End | 2026-12-22 23:06:06 UTC (04:36 IST), at the deadline |
| Repairs finished | 16:58:34 UTC, about 8 minutes after the start |
| First cycle | 8 functions: 6 repairs accepted, 1 passed unchanged, 1 sent to a human |
| Rest of the run | scheduled re-verification every 20 minutes: 85 re-checks, all accepted |
| Restarts | none |

Cycle 16 was cut short by the deadline after one function, so the report says "7 pending".

Files:

- `events.jsonl`: event log, one JSON object per line
- `state.json`: final state
- `patches/`: the accepted diffs

These files are unmodified. The per-function record files (about 15 MB) are not committed
because their reproduction commands contain the local home directory path.

The HTML morning report is generated output, so it is not committed.
`npm run report` builds it from a complete local run folder, including the record files left
out above, so it cannot be rebuilt from this repository alone. Screenshots are in the
[main README](../README.md#morning-report-from-a-real-run).
