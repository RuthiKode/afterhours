import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { openRun, runPath, writeArtifact } from '../runs.ts';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agent, agentStep, AgentWorkflowRunner, createOmega, defineWorkflow, inputStep,
  outputStep, toolStep, workflowEdge, type AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { probe, type ProbeResult } from '../probe/index.ts';
import { verify } from '../verify/index.ts';
import { repair, type Attempt, type Job, type Log } from './repair.ts';

import { gate, validate, type Config } from '../gate/index.ts';

interface State {
  gate?: Config;
  cycle: number;
  deadline?: number;
  interval: number;
  wake?: number;
  commit: string | null;
  latest: Record<number, string>;
  retries: Record<string, number>;
  done?: boolean;
  repo: string;
  queue: Job[];
  index: number;
  failures: ProbeResult[];
  attempts: Attempt[];
  checkpoint?: AgentWorkflowCheckpoint;
}

function save(dir: string, name: string, value: unknown) {
  writeArtifact(dir, name, JSON.stringify(value));
}

function targetDirectory(name: string, home: string) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw new Error('Expected --target to be a directory name directly under your home directory, not a path');
  }
  const repo = join(home, basename(name));
  if (!lstatSync(repo).isDirectory()) throw new Error('Expected a target directory, not a file or symlink');
  manifestPath(repo);
  return repo;
}

function manifestPath(repo: string) {
  const file = join(repo, 'afterhours.targets.json');
  if (!lstatSync(file).isFile()) throw new Error('Expected a local afterhours.targets.json');
  return file;
}

function targetFile(repo: string, name: string) {
  if (typeof name !== 'string') throw new Error('Expected a relative target file');
  let file = repo;
  const segments = name.replace(/^\.\//, '').split('/').map(segment => {
    if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(segment)) throw new Error('Invalid target file segment');
    const part = basename(segment);
    file = join(file, part);
    if (lstatSync(file).isSymbolicLink()) throw new Error('Unexpected target symlink');
    return part;
  });
  if (!lstatSync(file).isFile()) throw new Error('Expected a target file');
  return (name.startsWith('./') ? './' : '') + segments.join('/');
}

function validateJob(repo: string, job: Job) {
  if (typeof job.exportName !== 'string' || !/^[\w$]+$/.test(job.exportName)) throw new Error('Invalid export name');
  if (job.module !== undefined || (job.kind !== 'needs-human' && job.status !== 'needs-human')) {
    job.module = targetFile(repo, job.module);
  }
  if (job.allowedFiles !== undefined) {
    if (!Array.isArray(job.allowedFiles)) throw new Error('Invalid allowedFiles');
    job.allowedFiles = job.allowedFiles.map(file => targetFile(repo, file));
  }
}

function jobs(repo: string, enabled = false) {
  const file = manifestPath(repo);
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  const targets: (Omit<Job, 'exportName'> & { export: string; exportName?: string })[] =
    Array.isArray(manifest) ? manifest : manifest.targets;
  const queue: Job[] = targets.map(target => ({ ...target, exportName: target.export ?? target.exportName }));
  return { queue, gate: enabled ? validate(manifest.gate ?? {}) : undefined };
}

function decisionFile({ cycle, index }: State) {
  if (!Number.isSafeInteger(cycle) || cycle < 1 || !Number.isSafeInteger(index) || index < 0) {
    throw new Error('Invalid decision cursor');
  }
  return decisionName(cycle === 1 ? `${index}.json` : `${cycle}-${index}.json`);
}

function decisionName(name: string) {
  if (typeof name !== 'string' || !/^(?:\d+-)?\d+\.json$/.test(name)) throw new Error('Invalid decision name');
  return basename(name);
}

function record(state: State, dir: string, log: Log, decision: string, recheck?: Attempt) {
  const { queue, index, failures, attempts } = state;
  const job = queue[index];
  const summary = {
    module: job.module, export: job.exportName, decision,
    failingZonesBefore: new Set(failures.map(f => f.zone)).size,
    failingZonesAfter: decision === 'accept' || decision === 'pass' ? 0 : null,
  };
  const patch = recheck?.patch ?? attempts.at(-1)?.patch;
  if (decision === 'accept' && patch && !recheck) {
    const name = encodeURIComponent(basename(job.exportName));
    const folder = runPath(dir, 'patches');
    mkdirSync(folder, { recursive: true });
    writeArtifact(folder, `${name}.diff`, patch);
  }
  const file = decisionFile(state);
  const before = [...new Set(job.cases?.flatMap(c => c.zones ?? job.zones ?? Intl.supportedValuesOf('timeZone')))];
  const after = decision === 'accept' || recheck ? [...new Set([...Intl.supportedValuesOf('timeZone'),
    ...failures.map(f => f.zone), ...[...job.cases, ...job.heldOut ?? []].flatMap(c => c.zones ?? [])])] : undefined;
  save(dir, file, { job, failures, attempts, recheck, before, after, cycle: state.cycle, ...summary });
  log('decision', { ...summary, file });
}

function verifyPatch(state: State, repo: string, patch: string) {
  const job = state.queue[state.index];
  return verify({ repoPath: repo, target: job, patch, originalFailures: state.failures,
    heldOut: job.heldOut ?? [], allowedFiles: job.allowedFiles ?? [job.module] });
}

function outcome(state: State) {
  if (state.failures.some(f => f.harnessError)) return 'harness-error';
  const attempt = state.attempts.at(-1);
  if (!attempt) return 'pass';
  if (attempt.verdict?.decision !== 'accept') return 'escalate';
  const decision = state.gate ? attempt.gate?.decision ?? 'gate-unverified' : 'accept';
  return decision === 'reject' ? 'escalate' : decision;
}

async function checkGate(state: State, repo: string, dir: string, log: Log) {
  const attempt = state.attempts.at(-1)!;
  if (!state.gate || attempt.verdict?.decision !== 'accept') return { retry: false };
  const job = state.queue[state.index];
  const change = { repo, run: basename(dir), job, patch: attempt.patch };
  attempt.gate = await gate(state.gate, change, attempt.pull, pull => {
    attempt.pull = pull;
    save(dir, 'state.json', state);
    log('pull', { exportName: job.exportName, ...pull });
  });
  const { status, issueCount, decision, reason } = attempt.gate;
  log('gate', { exportName: job.exportName, ...attempt.pull, status, issueCount, decision, reason });
  return { retry: decision === 'reject' && state.attempts.length < 2 };
}

async function runCase(state: State, repo: string, dir: string, command: string[], log: Log) {
  const { queue, index, attempts } = state;
  const job = queue[index];
  const worker = agent({ name: 'Repairer', model: 'tirion', instructions: 'Fix the failing case.' });
  const tool = (name: string, execute: () => Promise<Record<string, boolean>>) =>
    toolStep(name, { name, description: name, inputSchema: { type: 'object' }, execute }, { arguments: {} });
  const check = async () => {
    const attempt = attempts.at(-1)!;
    if (!attempt.error) attempt.verdict = await verifyPatch(state, repo, attempt.patch);
    const accepted = attempt.verdict?.decision === 'accept';
    return { accepted, retry: !accepted && attempts.length < 2 };
  };
  const publish = () => checkGate(state, repo, dir, log);
  const retry = (from: string) => workflowEdge(from, 'repair2', { condition: { path: 'output.content.retry' } });
  const recordAfter = (from: string) => workflowEdge(from, 'record', { kind: 'fallback' });
  const accepted = (from: string, to: string) => workflowEdge(from, to, { condition: { path: 'output.content.accepted' } });
  const flow = defineWorkflow({ name: `case-${index}`, steps: [
    inputStep(), tool('probe', async () => {
      state.failures = [];
      for (const sample of job.cases) {
        const results = await probe({ ...sample, modulePath: join(repo, job.module), cwd: repo,
          exportName: job.exportName, zones: sample.zones ?? job.zones ?? Intl.supportedValuesOf('timeZone') });
        state.failures.push(...results.filter(r => !r.pass));
      }
      return { failing: state.failures.length > 0 && !state.failures.some(f => f.harnessError) };
    }), agentStep('repair', worker), tool('verify', check), agentStep('repair2', worker), tool('verify2', check),
    ...state.gate ? [tool('gate', publish), tool('gate2', publish)] : [],
    tool('record', async () => {
      record(state, dir, log, outcome(state));
      return { recorded: true };
    }), outputStep('output'),
  ], edges: [
    workflowEdge('input', 'probe'),
    workflowEdge('probe', 'repair', { condition: { path: 'output.content.failing' } }),
    recordAfter('probe'), workflowEdge('repair', 'verify'), retry('verify'),
    ...state.gate ? [accepted('verify', 'gate'), retry('gate'), recordAfter('gate'),
      accepted('verify2', 'gate2'), workflowEdge('gate2', 'record')] : [],
    recordAfter('verify'), workflowEdge('repair2', 'verify2'),
    state.gate ? recordAfter('verify2') : workflowEdge('verify2', 'record'), workflowEdge('record', 'output'),
  ] });
  const app = createOmega({ tools: flow.tools, providers: [{ id: 'tirion', supports: ['text'], async generate() {
    const attempt = await repair(repo, join(dir, '.afterhours-work'), job, state.failures, attempts.at(-1), command, log);
    attempts.push(attempt);
    return { content: attempt.error ?? 'Patch ready for verification.' };
  } }] });
  const runner = new AgentWorkflowRunner({ runtime: app.runtime, agents: [worker.spec], onEvent(event) {
    const { checkpoint, kind, nodeId } = event;
    if (checkpoint && checkpoint.phase !== 'failed') {
      state.checkpoint = checkpoint;
      save(dir, 'state.json', state);
    }
    log(kind, { nodeId, phase: checkpoint?.phase, completed: checkpoint?.completedNodeIds });
  } });
  const input = { input: `Case ${index}` };
  const result = state.checkpoint ? await runner.resume(flow.workflow, input, { checkpoint: state.checkpoint })
    : await runner.run(flow.workflow, input);
  if (result.status !== 'succeeded') throw new Error(JSON.stringify(result.steps.at(-1)));
}

function gitFile(repo: string, name: string) {
  let path = join(repo, '.git');
  for (const part of name.split('/')) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return undefined;
    path = join(path, part);
  }
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
  return readFileSync(path, 'utf8').replace(/\r?\n$/, '');
}

const commitId = /^[0-9a-f]{40}$/i;

function head(name: string, home: string) {
  const repo = targetDirectory(name, home);
  try {
    const value = gitFile(repo, 'HEAD');
    if (!value) return null;
    if (commitId.test(value)) return value;
    const ref = /^ref: (refs\/[\w.-]+(?:\/[\w.-]+)*)$/.exec(value)?.[1];
    if (!ref || ref.includes('..') || ref.endsWith('.') ||
      ref.split('/').some(part => part.startsWith('.') || part.endsWith('.lock'))) return null;

    const loose = gitFile(repo, ref);
    if (loose !== undefined) return commitId.test(loose) ? loose : null;
    for (const line of gitFile(repo, 'packed-refs')?.split(/\r?\n/) ?? []) {
      if (line.slice(40) === ` ${ref}` && commitId.test(line.slice(0, 40))) return line.slice(0, 40);
    }
    return null;
  } catch {
    return null; // Git metadata may be unreadable or disappear between checks.
  }
}

function readDecision(dir: string, name: string) {
  const path = runPath(dir, decisionName(name));
  return JSON.parse(readFileSync(path, 'utf8'));
}

async function processItem(state: State, repo: string, dir: string, command: string[], log: Log) {
  const job = state.queue[state.index];
  const previous = state.latest[state.index];
  const key = JSON.stringify([job.module, job.exportName]);
  const file = decisionFile(state);
  const path = runPath(dir, file);
  // A decision is itself a durable commit, even if killed before advancing the cursor.
  if (!existsSync(path)) {
    try {
      validateJob(repo, job);
    } catch (error) {
      log('case-error', { error: String(error) });
      record(state, dir, log, 'harness-error');
      state.latest[state.index] = file;
      return;
    }
    if (previous) {
      const last = readDecision(dir, previous);
      if (last.decision === 'accept' || last.recheck) {
        state.failures = last.failures;
        const patch = last.recheck?.patch ?? last.attempts.at(-1).patch;
        log('reverify', { exportName: job.exportName });
        const verdict = await verifyPatch(state, repo, patch);
        record(state, dir, log, verdict.decision === 'accept' ? 'accept' : 'regression', { patch, verdict });
      } else if (state.gate || last.decision !== 'escalate' || state.retries[key] >= 2) return;
      else log('retry', { exportName: job.exportName, retry: (state.retries[key] ?? 0) + 1 });
    }
    if (job.status === 'needs-human' || job.kind === 'needs-human') {
      log('needs-human', { exportName: job.exportName });
      record(state, dir, log, 'needs-human');
    } else if (!existsSync(path)) {
      try {
        await runCase(state, repo, dir, command, log);
      } catch (error) {
        log('case-error', { error: String(error) });
        record(state, dir, log, 'harness-error');
      }
    }
  }
  if (previous && !readDecision(dir, file).recheck) {
    state.retries[key] = (state.retries[key] ?? 0) + 1;
  }
  state.latest[state.index] = file;
}

export async function night(target: string | undefined, command = ['tirion'], root = 'runs',
  { hours = 0, intervalMinutes = 20, gate: enabled = false } = {}, home = userInfo().homedir) {
  const initial = target === undefined ? undefined : {
    repo: target, ...jobs(targetDirectory(target, home), enabled), index: 0, attempts: [], failures: [],
    deadline: hours ? Date.now() + hours * 3_600_000 : undefined, commit: head(target, home),
  };
  const { base, id, dir } = openRun(root, target !== undefined);
  const path = runPath(dir, 'state.json');
  const state: State = { cycle: 1, latest: {}, retries: {}, interval: intervalMinutes * 60_000,
    ...(initial ?? JSON.parse(readFileSync(path, 'utf8'))) };
  if (!target) targetDirectory(state.repo, home);
  const log: Log = (event, data) => appendFileSync(runPath(dir, 'events.jsonl'),
    JSON.stringify({ timestamp: new Date().toISOString(), index: state.index, cycle: state.cycle, event, ...data }) + '\n');
  if (target) {
    save(dir, 'state.json', state);
    save(base, 'latest.json', id);
  }
  log(target ? 'start' : 'resume', { pid: process.pid, deadline: state.deadline });
  if (state.done) return dir;
  if (target) log('cycle', { mode: 'full', commit: state.commit, size: state.queue.length });
  const expired = () => state.deadline !== undefined && Date.now() >= state.deadline;
  while (!expired()) {
    if (state.index < state.queue.length) {
      await processItem(state, targetDirectory(state.repo, home), dir, command, log);
      state.index++;
      state.checkpoint = undefined;
      state.failures = [];
      state.attempts = [];
      save(dir, 'state.json', state);
      continue;
    }
    if (!state.deadline || expired()) break;
    if (!state.wake) {
      state.wake = Math.min(state.deadline, Date.now() + state.interval);
      save(dir, 'state.json', state);
      log('idle', { wake: new Date(state.wake).toISOString() });
    }
    const remaining = state.wake - Date.now();
    if (remaining > 0) await sleep(Math.min(remaining, 2_147_483_647));
    if (Date.now() < state.wake || expired()) continue;
    const commit = head(state.repo, home);
    const changed = commit !== state.commit;
    if (changed) {
      state.queue = jobs(targetDirectory(state.repo, home)).queue;
      state.latest = {};
      state.commit = commit;
    }
    state.wake = undefined;
    state.cycle++;
    state.index = 0;
    save(dir, 'state.json', state);
    log('cycle', { mode: changed ? 'full' : 'check', commit, size: state.queue.length });
  }
  state.done = true;
  save(dir, 'state.json', state);
  log('complete', { pending: state.queue.length - state.index });
  return dir;
}

export async function main(home = userInfo().homedir) {
  const { values } = parseArgs({ options: { gate: { type: 'boolean' }, target: { type: 'string' }, resume: { type: 'boolean' },
    hours: { type: 'string' }, 'interval-minutes': { type: 'string' } } });
  if (!!values.resume === (values.target !== undefined)) throw new Error('Expected --target <directory name> or --resume');
  const hours = Number(values.hours ?? 0);
  const intervalMinutes = Number(values['interval-minutes'] ?? 20);
  if (![hours, intervalMinutes].every(Number.isFinite) || (values.hours !== undefined && hours <= 0)
    || intervalMinutes * 60_000 < 1) throw new Error('Expected positive hours and interval');
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(0));
  console.log(await night(values.target, undefined, 'runs', { hours, intervalMinutes, gate: values.gate }, home));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
