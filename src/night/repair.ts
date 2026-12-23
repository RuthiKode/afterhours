import { gitPath } from '../executables.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { copyRepo, type Target, type TestCase, type Verdict } from '../verify/index.ts';
import type { Pull, Result } from '../gate/index.ts';
import type { ProbeResult } from '../probe/index.ts';

export interface Job extends Target {
  status?: 'correct' | 'needs-human';
  allowedFiles?: string[];
  heldOut?: TestCase[];
  zones?: string[];
}
export interface Attempt {
  pull?: Pull;
  gate?: Result;
  patch: string;
  error?: string;
  stderr?: string;
  session_id?: string;
  outcome?: string;
  usage?: unknown;
  verdict?: Verdict;
}
export type Log = (event: string, data?: object) => void;

function task(job: Job, failures: ProbeResult[], previous?: Attempt) {
  const feedback = previous?.gate?.feedback ?? previous?.verdict?.counterexamples.map(example => {
    if ('stage' in example) return example;
    if (!job.cases.some(c => JSON.stringify(c.args) === JSON.stringify(example.args))) {
      return { error: 'Failed a private date case. Generalize the fix.' };
    }
    return example;
  });
  const examples = failures.map(({ reproduction, ...example }) => example);
  let text = `Fix ${job.module}:${job.exportName} (${job.kind}). Only edit ${JSON.stringify(job.allowedFiles ?? [job.module])}.\nFailures: ${JSON.stringify(examples)}\n`;
  if (feedback) text += `Previous fix rejected. Counterexamples: ${JSON.stringify(feedback.slice(0, 20))}\n`;
  // Also strip dates echoed by errors, actual values or target test output.
  for (const date of JSON.stringify(job.heldOut ?? []).match(/\d{4}-\d{2}-\d{2}/g) ?? []) {
    text = text.replaceAll(date, '[private date]');
  }
  return text;
}

export async function repair(repo: string, cwd: string, job: Job, failures: ProbeResult[],
  previous: Attempt | undefined, command: string[], log: Log): Promise<Attempt> {
  const git = (...args: string[]) => execFileSync(gitPath, args, { cwd, encoding: 'utf8' });
  for (let retry = 0; ; retry++) {
    rmSync(cwd, { recursive: true, force: true });
    mkdirSync(cwd);
    try {
      copyRepo(repo, cwd);
      const manifest = join(cwd, 'afterhours.targets.json');
      const targets = JSON.parse(readFileSync(manifest, 'utf8'), (key, value) => key === 'heldOut' ? undefined : value);
      rmSync(manifest);
      writeFileSync(manifest, JSON.stringify(targets));
      writeFileSync(join(cwd, 'task.md'), task(job, failures, previous), { flag: 'wx' });
      git('init', '-q');
      git('add', '-f', '--all');
      const before = git('write-tree').trim();
      const result = spawnSync(command[0], [...command.slice(1), '--prompt', '@task.md', '--mode', 'build',
        '--format', 'result-json', '--prompt-permission-mode', 'fail-on-ask', '--timeout', '900'],
      { cwd, encoding: 'utf8', timeout: 930_000, maxBuffer: 16_777_216 });
      const quota = result.status === 75 || /quota|rate.limit|too many requests/i.test(result.stderr + result.stdout);
      const ms = [30_000, 120_000, 600_000][retry];
      if (quota && ms) {
        log('backoff', { ms });
        await delay(ms);
        continue;
      }
      const error = quota ? 'Repair quota retries exhausted' : result.error?.message ??
        (result.status !== 0 ? `Repair exited ${result.status ?? result.signal}` : undefined);
      const stderr = result.stderr?.slice(-4096) ?? '';
      let report;
      try {
        report = JSON.parse(result.stdout);
      } catch {
        report = null;
      }
      if (!report || typeof report !== 'object' || Array.isArray(report)) {
        return { patch: '', error: error ?? 'Invalid repair JSON', stderr };
      }
      const { session_id, outcome, usage } = report;
      if (error) return { patch: '', session_id, outcome, usage, error, stderr };
      git('add', '-f', '--all');
      const patch = git('diff', '--cached', '--no-renames', before);
      return { patch, session_id, outcome, usage };
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
}
