# Afterhours

Afterhours checks JavaScript and TypeScript functions for date bugs that a UTC-only test suite can miss. For example, converting local midnight to an ISO timestamp can move a billing date back one day in Tokyo. Afterhours asks Tirion for a fix, tries to disprove it, and saves a diff for review rather than applying it to your checkout.

## Morning report from a real run

Two unattended runs of 6 h 15 min each against the [demo app](https://github.com/RuthiKode/afterhours-demo-app) with seeded bugs. Both [run logs](runs/README.md) are in this repository.

- **With the SonarQube gate** (23 December 2026, commit `f358be1`): five repairs were accepted on pull requests that passed the gate with 0 issues. One repair stayed `gate-unverified` and was not accepted. One correct function passed and one ambiguous function went to a human.
- **Without the gate** (22-23 December 2026, commit `57fa7f2`): six repairs were accepted, one function passed and one went to a human. The screenshots below and the [full HTML report](https://github.com/RuthiKode/afterhours/releases/download/run-2026-12-22/afterhours-morning-report.html) come from this run.

Zones where at least one check failed, before repair:

![Morning report, world map before repair](docs/report-before.png)

The same zones after repair:

![Morning report, world map after repair](docs/report-after.png)

## Workflow

1. **Probe.** Run each visible example in a fresh Node process per time zone. Compare the result with the manifest's expected value and record failures with reproduction commands.
2. **Repair.** Give headless Tirion the visible failures in a disposable copy. Remove held-out cases from the scratch manifest and redact private dates from feedback.
3. **Verify.** Apply the diff in a fresh copy. Reject out-of-scope changes, including edits to tests or the manifest. Check original failures, visible and held-out examples across Node's supported zones, and run the target's `npm test` in UTC. A rejection can send counterexamples back for one more attempt.
4. **Gate (optional).** Publish a locally verified fix as a GitHub pull request and check SonarQube Cloud on that exact commit.
5. **Record.** Save decisions, attempts and counterexamples in `runs/<id>/`. Accepted diffs go in `patches/<export>.diff`. Review the report before using a patch; a later check can find a regression.

## Run it

Use Linux or WSL2 with Node 22.18+, npm alongside Node, system Git, installed project and target dependencies, and a configured `tirion` CLI available for noninteractive repairs. Run these commands from the Afterhours root. The example assumes you checked out the [demo app](https://github.com/RuthiKode/afterhours-demo-app), a subscription and payment-reminder library with **deliberately seeded bugs**, at `~/afterhours-demo-app`.

Pass `--target` a directory **name**, not a path. It must name a real directory directly under your home directory, not a symlink. Start with an ASCII letter or digit and use only letters, digits, dots, underscores and hyphens. For example, use `demo` for `~/demo`; `/home/x/demo` and `../demo` are rejected.

```sh
# Install
npm ci

# One pass
npm run night -- --target afterhours-demo-app

# Alternatively, start a new six-hour run
npm run night -- --target afterhours-demo-app --hours 6 --interval-minutes 20

# Continue the latest interrupted run, or report on it at any time
npm run resume
npm run report
```

The target directory must contain `afterhours.targets.json`. A minimal example:

```json
{
  "targets": [{
    "module": "./billing.ts",
    "export": "saveDueDate",
    "kind": "calendar-date",
    "cases": [{ "args": ["2027-01-10"], "expected": "2027-01-10" }],
    "heldOut": [{ "args": ["2028-02-29"], "expected": "2028-02-29" }]
  }]
}
```

Use relative module and `allowedFiles` paths inside the target, such as `./src/billing.ts`. After an optional `./`, each slash-separated segment must start with an ASCII letter, digit or underscore and contain only those characters, dots and hyphens. Symlinks are not allowed. By default only the module may change. Use distinct export names for distinct patch filenames. Optional `zones` on a case or target narrow the initial probe, not verification.

Timed runs log idle periods between cycles. A changed Git HEAD triggers a fresh queue; otherwise Afterhours rechecks accepted patches without calling Tirion and, only in ungated runs, retries escalated items at most twice per night. Uncommitted changes alone don't trigger a full scan. The deadline stops new work between items, not an item already running.

`npm run report` prints a summary and the path to `runs/<id>/report.html`. The self-contained report uses decision files and `events.jsonl` for the before/after map, patch history, review queue, token counts and restart timeline. Unknown results are not passes.

## Optional SonarQube Cloud gate

Run `npm run night -- --target afterhours-demo-app --gate` to publish verified fixes for human review. Configure automatic pull request analysis on the public SonarQube Cloud project. Add this top-level property alongside `targets` in `afterhours.targets.json`, replacing the example values:

```json
"gate": { "githubRepo": "owner/name", "baseBranch": "main", "sonarProject": "Key" }
```

Store a fine-grained GitHub token in `~/.config/afterhours/github-token` (owner-only, mode `600`). Grant **Contents: write** and **Pull requests: write** on the one target repository only. **Tirion and target tests run with your permissions and could read this file.** Use only trusted targets and tools, even when the flag is off.

Start with target files matching the remote base. Each function gets one `afterhours/<short run id>/<exportName>` branch and PR. A second repair replaces that branch's contents from the base, not from the first fix. Afterhours never merges. Resume keeps the gate setting and reuses the saved PR and head SHA. Scheduled re-verification is local only.

Afterhours polls every 20 seconds for up to 15 minutes. Only a matching analysis with status `OK` and zero unresolved issues qualifies. Findings or `ERROR` share the verifier's two-attempt limit; exhausted attempts escalate. Missing or stale analysis, `NONE`, and API failures produce `gate-unverified`, never acceptance. Check the PR, SHA, status and issue count in the function history.

## Crash recovery

`runs/latest.json` points to the most recently started run. Afterhours writes Omega checkpoints and queue state to a temporary file and renames it to `state.json`. State stores the target name, not its path. Resume looks it up again under your home directory; start a new run for older state files containing a path. Resume restores the cursor, cycle, original deadline and scheduled wake time. A saved decision counts even if the process died before advancing the cursor. An interrupted step can run again, including a billable repair call. Resume only after the old process stops; starting another night changes the latest pointer.

## Limits

- **No read sandbox.** Scratch copies isolate ordinary edits, not filesystem access. Target modules, tests and repair tools run with your permissions. Only use trusted checkouts. Treat run files as sensitive; redaction isn't a confidentiality boundary.
- The manifest supplies the functions and expected semantics. Afterhours doesn't infer whether a value means a calendar day, instant or scheduled local time. Mark ambiguous entries `"status": "needs-human"` to skip automated repair.
- Acceptance means the recorded checks passed, not that the fix is universally correct. Inspect escalations, regressions and harness errors manually. Publication and cloud checks happen only with `--gate`; review unverified PRs manually.

## Tools used

Tirion wrote the code. Claude Code wrote the spec and prompts, drove Tirion, installed dependencies and reviewed results.
