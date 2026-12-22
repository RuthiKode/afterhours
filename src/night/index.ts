import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agent, agentStep, AgentWorkflowRunner, createOmega, defineWorkflow, inputStep,
  outputStep, toolStep, workflowEdge, type AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { probe, type ProbeResult } from '../probe/index.ts';
import { verify } from '../verify/index.ts';
import { repair, type Attempt, type Job, type Log } from './repair.ts';

interface State {
  repo: string;
  queue: Job[];
  index: number;
  failures: ProbeResult[];
  attempts: Attempt[];
  checkpoint?: AgentWorkflowCheckpoint;
}

function save(path: string, value: unknown) {
  writeFileSync(path + '.tmp', JSON.stringify(value));
  renameSync(path + '.tmp', path);
}

function jobs(repo: string): Job[] {
  const manifest = JSON.parse(readFileSync(join(repo, 'afterhours.targets.json'), 'utf8'));
  const targets: (Omit<Job, 'exportName'> & { export: string; exportName?: string })[] =
    Array.isArray(manifest) ? manifest : manifest.targets;
  return targets.map(target => ({ ...target, exportName: target.export ?? target.exportName }));
}

function record(state: State, dir: string, log: Log, decision: string) {
  const { queue, index, failures, attempts } = state;
  const job = queue[index];
  const summary = {
    module: job.module, export: job.exportName, decision,
    failingZonesBefore: new Set(failures.map(f => f.zone)).size,
    failingZonesAfter: decision === 'accept' || decision === 'pass' ? 0 : null,
  };
  save(join(dir, `${index}.json`), { job, failures, attempts, ...summary });
  log('decision', summary);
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
    attempt.verdict = await verify({ repoPath: repo, target: job, patch: attempt.patch,
      originalFailures: state.failures, heldOut: job.heldOut ?? [], allowedFiles: job.allowedFiles ?? [job.module] });
    return { retry: attempt.verdict.decision === 'reject' && attempts.length < 2 };
  };
  const flow = defineWorkflow({ name: `case-${index}`, steps: [
    inputStep(), tool('probe', async () => {
      state.failures = [];
      for (const sample of job.cases) {
        const results = await probe({ ...sample, modulePath: resolve(repo, job.module), cwd: repo,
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
      save(join(dir, 'state.json'), state);
    }
    log(kind, { nodeId, phase: checkpoint?.phase, completed: checkpoint?.completedNodeIds });
  } });
  const input = { input: `Case ${index}` };
  const result = state.checkpoint ? await runner.resume(flow.workflow, input, { checkpoint: state.checkpoint })
    : await runner.run(flow.workflow, input);
  if (result.status !== 'succeeded') throw new Error(JSON.stringify(result.steps.at(-1)));
}

export async function night(target: string | undefined, command = ['tirion'], root = 'runs') {
  const latest = join(root, 'latest.json');
  const id = target ? `${Date.now()}-${randomUUID()}` : JSON.parse(readFileSync(latest, 'utf8'));
  const dir = resolve(root, id);
  const path = join(dir, 'state.json');
  const state: State = target ? { repo: resolve(target), queue: jobs(target), index: 0, attempts: [], failures: [] }
    : JSON.parse(readFileSync(path, 'utf8'));
  const log: Log = (event, data) => appendFileSync(join(dir, 'events.jsonl'),
    JSON.stringify({ timestamp: new Date().toISOString(), index: state.index, event, ...data }) + '\n');
  if (target) {
    mkdirSync(dir, { recursive: true });
    save(path, state);
    save(latest, id);
  }
  log(target ? 'start' : 'resume');
  while (state.index < state.queue.length) {
    const job = state.queue[state.index];
    if (job.status === 'needs-human' || job.kind === 'needs-human') {
      log('needs-human', { exportName: job.exportName });
      record(state, dir, log, 'needs-human');
    } else if (state.checkpoint?.phase !== 'finished') {
      try {
        await runCase(state, dir, command, log);
      } catch (error) {
        log('case-error', { error: String(error) });
        record(state, dir, log, 'harness-error');
      }
    }
    state.index++;
    state.checkpoint = undefined;
    state.failures = [];
    state.attempts = [];
    save(path, state);
  }
  log('complete');
  return dir;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , mode, target] = process.argv;
  if (mode !== '--resume' && !(mode === '--target' && target)) throw new Error('Expected --target <path>');
  const command = process.env.AFTERHOURS_REPAIR_COMMAND;
  console.log(await night(mode === '--resume' ? undefined : target, command ? [command] : undefined));
}
