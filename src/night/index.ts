import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { openRun, runPath, writeArtifact } from '../runs.ts';
import { gitPath } from '../executables.ts';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agent, agentStep, AgentWorkflowRunner, createOmega, defineWorkflow, inputStep,
  outputStep, toolStep, workflowEdge, type AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { probe, type ProbeResult } from '../probe/index.ts';
import { verify } from '../verify/index.ts';
import { repair, type Attempt, type Job, type Log } from './repair.ts';

interface State {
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

const home = realpathSync(userInfo().homedir);
const parent = resolve('..');

function targetDirectory(target: string) {
  const repo = realpathSync(resolve(target));
  if (!repo.startsWith(home + sep) && !repo.startsWith(parent + sep)) throw new Error('Target outside allowed directories');
  if (!statSync(repo).isDirectory()) throw new Error('Expected a target directory');
  manifestPath(repo);
  return repo;
}

function manifestPath(repo: string) {
  const base = realpathSync(resolve(repo));
  if (!base.startsWith(home + sep) && !base.startsWith(parent + sep)) throw new Error('Invalid target directory');
  const file = resolve(base, 'afterhours.targets.json');
  if (!file.startsWith(base + sep)) throw new Error('Invalid manifest path');
  if (!lstatSync(file).isFile()) throw new Error('Expected a local afterhours.targets.json');
  return file;
}

function targetFile(repo: string, name: string) {
  if (typeof name !== 'string' || isAbsolute(name) || name.includes('\\') || name.split('/').includes('..')) {
    throw new Error('Expected a relative target file');
  }
  const file = realpathSync(resolve(repo, name));
  const path = relative(repo, file);
  if (!path || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path) || !statSync(file).isFile()) {
    throw new Error('Expected a file inside the target');
  }
  return file;
}

function validateJob(repo: string, job: Job) {
  if (typeof job.exportName !== 'string' || !/^[\w$]+$/.test(job.exportName)) throw new Error('Invalid export name');
  if (job.module !== undefined || (job.kind !== 'needs-human' && job.status !== 'needs-human')) {
    targetFile(repo, job.module);
  }
  for (const file of job.allowedFiles ?? []) targetFile(repo, file);
}

function jobs(repo: string): Job[] {
  const file = manifestPath(repo);
  if (!file.startsWith(repo + sep)) throw new Error('Invalid manifest path');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  const targets: (Omit<Job, 'exportName'> & { export: string; exportName?: string })[] =
    Array.isArray(manifest) ? manifest : manifest.targets;
  return targets.map(target => ({ ...target, exportName: target.export ?? target.exportName }));
}

function decisionFile({ cycle, index }: State) {
  if (!Number.isSafeInteger(cycle) || cycle < 1 || !Number.isSafeInteger(index) || index < 0) {
    throw new Error('Invalid decision cursor');
  }
  return cycle === 1 ? `${index}.json` : `${cycle}-${index}.json`;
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
    const name = encodeURIComponent(job.exportName);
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

function verifyPatch(state: State, patch: string) {
  const job = state.queue[state.index];
  return verify({ repoPath: state.repo, target: job, patch, originalFailures: state.failures,
    heldOut: job.heldOut ?? [], allowedFiles: job.allowedFiles ?? [job.module] });
}

async function runCase(state: State, dir: string, command: string[], log: Log) {
  const { repo, queue, index, attempts } = state;
  const job = queue[index];
  const worker = agent({ name: 'Repairer', model: 'tirion', instructions: 'Fix the failing case.' });
  const tool = (name: string, execute: () => Promise<Record<string, boolean>>) =>
    toolStep(name, { name, description: name, inputSchema: { type: 'object' }, execute }, { arguments: {} });
  const check = async () => {
    const attempt = attempts.at(-1)!;
    if (attempt.error) return { retry: attempts.length < 2 };
    attempt.verdict = await verifyPatch(state, attempt.patch);
    return { retry: attempt.verdict.decision === 'reject' && attempts.length < 2 };
  };
  const flow = defineWorkflow({ name: `case-${index}`, steps: [
    inputStep(), tool('probe', async () => {
      state.failures = [];
      for (const sample of job.cases) {
        const results = await probe({ ...sample, modulePath: targetFile(repo, job.module), cwd: repo,
          exportName: job.exportName, zones: sample.zones ?? job.zones ?? Intl.supportedValuesOf('timeZone') });
        state.failures.push(...results.filter(r => !r.pass));
      }
      return { failing: state.failures.length > 0 && !state.failures.some(f => f.harnessError) };
    }), agentStep('repair', worker), tool('verify', check), agentStep('repair2', worker), tool('verify2', check),
    tool('record', async () => {
      const verdict = attempts.at(-1)?.verdict;
      const decision = state.failures.some(f => f.harnessError) ? 'harness-error' :
        !attempts.length ? 'pass' : verdict?.decision === 'accept' ? 'accept' : 'escalate';
      record(state, dir, log, decision);
      return { recorded: true };
    }), outputStep('output'),
  ], edges: [
    workflowEdge('input', 'probe'),
    workflowEdge('probe', 'repair', { condition: { path: 'output.content.failing' } }),
    workflowEdge('probe', 'record', { kind: 'fallback' }),
    workflowEdge('repair', 'verify'),
    workflowEdge('verify', 'repair2', { condition: { path: 'output.content.retry' } }),
    workflowEdge('verify', 'record', { kind: 'fallback' }),
    workflowEdge('repair2', 'verify2'), workflowEdge('verify2', 'record'), workflowEdge('record', 'output'),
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

function head(repo: string) {
  const cwd = realpathSync(resolve(repo));
  if (!cwd.startsWith(home + sep) && !cwd.startsWith(parent + sep)) throw new Error('Invalid Git directory');
  try {
    return execFileSync(gitPath, ['rev-parse', '--verify', 'HEAD'], { cwd, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null; // A plain directory has no commit to watch.
  }
}

function readDecision(dir: string, name: string) {
  if (!/^(?:\d+-)?\d+\.json$/.test(name)) throw new Error('Invalid decision name');
  const path = realpathSync(runPath(dir, name));
  if (!path.startsWith(dir + sep)) throw new Error('Invalid decision path');
  return JSON.parse(readFileSync(path, 'utf8'));
}

async function processItem(state: State, dir: string, command: string[], log: Log) {
  const job = state.queue[state.index];
  const previous = state.latest[state.index];
  const key = JSON.stringify([job.module, job.exportName]);
  const file = decisionFile(state);
  const path = runPath(dir, file);
  // A decision is itself a durable commit, even if killed before advancing the cursor.
  if (!existsSync(path)) {
    try {
      validateJob(state.repo, job);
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
        const verdict = await verifyPatch(state, patch);
        record(state, dir, log, verdict.decision === 'accept' ? 'accept' : 'regression', { patch, verdict });
      } else if (last.decision !== 'escalate' || state.retries[key] >= 2) return;
      else log('retry', { exportName: job.exportName, retry: (state.retries[key] ?? 0) + 1 });
    }
    if (job.status === 'needs-human' || job.kind === 'needs-human') {
      log('needs-human', { exportName: job.exportName });
      record(state, dir, log, 'needs-human');
    } else if (!existsSync(path)) {
      try {
        await runCase(state, dir, command, log);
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
  { hours = 0, intervalMinutes = 20 } = {}) {
  if (target !== undefined) target = targetDirectory(target);
  const { base, id, dir } = openRun(root, target !== undefined);
  const path = runPath(dir, 'state.json');
  const state: State = { cycle: 1, latest: {}, retries: {}, interval: intervalMinutes * 60_000,
    ...(target ? { repo: target, queue: jobs(target), index: 0, attempts: [], failures: [],
      deadline: hours ? Date.now() + hours * 3_600_000 : undefined, commit: head(target) }
      : JSON.parse(readFileSync(path, 'utf8'))) };
  if (!target && !state.done) state.repo = targetDirectory(state.repo);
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
      await processItem(state, dir, command, log);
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
    const commit = head(state.repo);
    const changed = commit !== state.commit;
    if (changed) {
      state.queue = jobs(state.repo);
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { target: { type: 'string' }, resume: { type: 'boolean' },
    hours: { type: 'string' }, 'interval-minutes': { type: 'string' } } });
  if (!!values.resume === !!values.target) throw new Error('Expected --target <path> or --resume');
  const hours = Number(values.hours ?? 0);
  const intervalMinutes = Number(values['interval-minutes'] ?? 20);
  if (![hours, intervalMinutes].every(Number.isFinite) || (values.hours !== undefined && hours <= 0)
    || intervalMinutes * 60_000 < 1) throw new Error('Expected positive hours and interval');
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(0));
  console.log(await night(values.target, undefined, 'runs', { hours, intervalMinutes }));
}
