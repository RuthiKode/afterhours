import { setTimeout as sleep } from 'node:timers/promises';
import { publish, sha, validate, type Change, type Config, type Pull } from './github.ts';
export type { Config, Pull } from './github.ts';
export { validate } from './github.ts';

type Issue = { rule: string; message: string; component: string; line?: number };
type Analysis = { key: string; commit?: { sha: string } };
export interface Result {
  status: 'OK' | 'ERROR' | 'NONE' | 'unverified';
  issueCount: number | null;
  decision: 'accept' | 'reject' | 'gate-unverified';
  feedback?: object[];
}

async function sonar(path: string, deadline: number) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('Analysis timeout');
  const response = await fetch(`https://sonarcloud.io/api/${path}`, {
    redirect: 'error', signal: AbortSignal.timeout(Math.min(30_000, remaining)),
  });
  if (!response.ok) throw new Error('Sonar request failed');
  return response.json();
}

async function waitForHead(project: string, pull: Pull) {
  const deadline = Date.now() + 900_000;
  for (let poll = 0; poll < 45; poll++) {
    const { pullRequests }: { pullRequests: Analysis[] } = await sonar(`project_pull_requests/list?project=${project}`, deadline);
    const analysis = pullRequests.find(pr => String(pr.key) === String(pull.number));
    if (analysis?.commit?.sha === pull.sha) return;
    await sleep(Math.max(0, Math.min(20_000, deadline - Date.now())));
  }
  throw new Error('No matching analysis');
}

function finding({ rule, message, component, line }: Issue) {
  if (![rule, message, component].every(s => typeof s === 'string') ||
      (line != null && !Number.isSafeInteger(line))) throw new Error('Invalid issue');
  return { rule, message, file: component.slice(component.lastIndexOf(':') + 1), line: line ?? null };
}

async function results(project: string, number: number): Promise<Result> {
  const query = `${project}&pullRequest=${number}`;
  const deadline = Date.now() + 60_000;
  const { status } = (await sonar(`qualitygates/project_status?projectKey=${query}`, deadline)).projectStatus;
  const data = await sonar(`issues/search?componentKeys=${query}&resolved=false&ps=100`, deadline);
  const feedback = data.issues.map(finding);
  const issueCount = data.paging?.total ?? data.total ?? feedback.length;
  if (!Number.isSafeInteger(issueCount) || issueCount < feedback.length || !['OK', 'ERROR', 'NONE'].includes(status)) {
    throw new Error('Invalid analysis');
  }
  if (status === 'NONE') return { status, issueCount, decision: 'gate-unverified' };
  if (status === 'OK' && !issueCount) return { status, issueCount, decision: 'accept' };
  if (!feedback.length) feedback.push({ stage: 'gate', status, issueCount });
  return { status, issueCount, decision: 'reject', feedback };
}

export async function gate(config: Config, change: Change, saved: Pull | undefined, checkpoint: (pull: Pull) => void): Promise<Result> {
  try {
    const validated = validate(config);
    const pull = saved ?? await publish(validated, change);
    if (!saved) checkpoint(pull);
    sha(pull.sha);
    if (!Number.isSafeInteger(pull.number) || pull.number <= 0) throw new Error('Invalid saved PR');
    const project = encodeURIComponent(validated.sonarProject);
    await waitForHead(project, pull);
    return await results(project, pull.number);
  } catch {
    // Never propagate request errors, headers or response bodies into run artifacts.
    return { status: 'unverified', issueCount: null, decision: 'gate-unverified' };
  }
}
