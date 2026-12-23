# Run logs

## 1797995254294: unattended run with the SonarQube gate, 23 December 2026

Target: [afterhours-demo-app](https://github.com/RuthiKode/afterhours-demo-app) at `c97f889`, whose bugs are seeded on purpose.
Afterhours code: commit `f358be1`.
Command: `npm run night -- --target afterhours-demo-app --hours 6.25 --interval-minutes 20 --gate`
Log: [events.jsonl](1797995254294-d6e36f5c-cedd-42d2-bdca-18620fcdcb8d/events.jsonl)

| | |
|---|---|
| Start | 2026-12-23 03:07:34 UTC (08:37 IST) |
| End | 2026-12-23 09:22:37 UTC (14:52 IST), at the deadline |
| First cycle | 8 functions: 5 repairs accepted through the gate, 1 gate unverified, 1 passed unchanged, 1 sent to a human |
| Pull requests | [8 to 13](https://github.com/RuthiKode/afterhours-demo-app/pulls) on the demo app, left open for review |
| Rest of the run | scheduled re-verification every 20 minutes: 75 re-checks, all accepted |
| Longest gap between events | 20 minutes |
| Restarts | none |

What went wrong: the gate for `saveDueDate` (pull request 8) ended as `gate-unverified` within seconds of opening it.
The fix passed local verification, but Afterhours did not accept it, saved no accepted patch and did not re-check it.
SonarQube Cloud shows that pull request passing when checked after the run.
The cause is not known: the gate code discards the error, and a single failed request ends the gate without a retry.
Tirion fixed this after the run: failed requests are now retried, and an unverified gate records a reason.
The fix has not been through a long run.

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

## 1797994424176: rehearsal of the SonarQube gate, 23 December 2026

Not the six-hour run: one pass with `--gate` on commit `f358be1`, demo app at `c97f889`.
It opened pull requests [2 to 7](https://github.com/RuthiKode/afterhours-demo-app/pulls?q=is%3Apr) on the demo app.
All six passed the gate with 0 issues, so the path that sends findings back to repair was not exercised here; tests cover it.
The process was cut off while waiting for SonarQube on pull request 6. `npm run resume` (the `resume` event)
reused that pull request and did not open a second one. The pull requests were closed afterwards.
