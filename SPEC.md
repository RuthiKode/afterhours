# AFTERHOURS: build spec

Autonomous agents that find date and timezone bugs overnight, fix them, and try to disprove their own fixes.

Planning document, written with Claude Code on 22 December 2026. Product code is to be written with Tirion. List Claude Code in the README under "other tools".

## Hard rules (from the event rules)

- Build with Tirion. Agents run on Omega.
- Public repo, open-source licence, README, no secrets committed.
- `main` passes the event's SonarQube Cloud quality gate. Never change or weaken the gate.
- At least 6 hours unattended, with a timestamped log in `runs/`.
- Survives "pull the plug": restart resumes from the last saved step and repeats no finished work.
- No faked logs, no staged demo. Every number shown comes from `runs/`.
- Deadline: 23 December 2026, 23:59 IST.

## Stack

TypeScript on Node 22.18+, run in WSL2 (Omega's Windows support is partial). `@future-agi/omega-core` only for orchestration. Vitest with lcov coverage. No web framework.

## Two repositories

- `afterhours`: the agents. This one must pass the gate.
- `afterhours-demo-app`: a small subscription and payment-reminder library with tests that pass under `TZ=UTC` and seeded date bugs. The README of both says the bugs are seeded.

## Pieces

1. **Probe** (deterministic, no LLM). Runs one exported function in a child process per timezone and calendar date, compares with the expected value, and records input, zone, expected, actual and a one-line reproduction command.
2. **Scout** (LLM). Lists date-handling functions and states the meaning of each value: calendar date, instant, or local scheduled time. Ambiguous meaning goes to "needs a human", never to repair.
3. **Repair** (Tirion headless). Command: `tirion --prompt @task.md --format result-json --prompt-permission-mode fail-on-ask --timeout 900`. Exit 75 retries with backoff. Store `session_id`, `outcome` and `usage`.
4. **Verifier** (deterministic). Applies the patch in a scratch copy and runs: the original counterexample, the full zone matrix, held-out zones and dates the repair prompt never saw, the existing tests, and a check that only allowed files changed. On failure it returns counterexamples to Repair. Two attempts, then escalate.
5. **Gate**. Sonar analysis of the fix branch. Findings go back to Repair inside the same attempt limit.
6. **Report**. One self-contained HTML file: failures per zone on a simple SVG map, before and after counts, rejected patches, decisions needing a human, run timeline and resume events.

## Workflow and state

- One Omega workflow per work item: probe, repair, verify, gate, record.
- Save a checkpoint after every step (write to a temp file, then rename), as in Omega cookbook recipe 39. `omega workflow run` alone does not do this.
- Work queue: function x date-set x zone batch, then repair and verify cycles. Keep batches small because the step in flight reruns after a crash.
- Idempotency key per patch, branch and pull request.
- Scheduled cycles after the queue drains (recipe 41). Log idle time as idle. No padding.

## Commands

- `npm run night`: start a new run.
- `npm run resume`: continue the last run.
- `npm run report`: build the HTML report from `runs/`.

## Build order for Tirion (one prompt each, review between)

1. Scaffold, licence, Vitest, lint, Sonar config.
2. Demo app with seeded bugs.
3. Probe and its tests.
4. Verifier and its tests, including a case that rejects the "use local noon" fix.
5. Omega workflow, checkpoints, resume test that kills the process mid-run.
6. Repair step calling Tirion headless.
7. Gate step.
8. Report page.
9. README.

Stop after step 7 and prove one full loop before starting step 8.

## Measured on this machine (Node 24, 22 December 2026, date 10 January 2027)

| Pattern | Zones wrong, of 418 |
| --- | --- |
| Local midnight converted with `toISOString()` | 231 |
| Date-only string read as local date | 161 |
| "Local noon" workaround | 8 |
