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
  reason?: 'publish-failed' | 'sonar-request-failed' | 'no-matching-analysis' | 'invalid-analysis' | 'gate-none';
  feedback?: object[];
}

class RequestFailed extends Error {}

async function sonar(path: string, deadline: number, attempts = 3) {
  for (let i = 0; i < attempts && Date.now() < deadline; i++) {
    try {
      const response = await fetch(`https://sonarcloud.io/api/${path}`, {
        redirect: 'error', signal: AbortSignal.timeout(Math.max(1, Math.min(30_000, deadline - Date.now()))),
      });
      if (response.ok) return await response.json();
    } catch (error) {
      if (error instanceof SyntaxError) throw error;
    }
    if (i + 1 < attempts) await sleep(Math.max(0, Math.min(2_000, deadline - Date.now())));
  }
  throw new RequestFailed();
}

async function waitForHead(project: string, pull: Pull) {
  const deadline = Date.now() + 900_000;
  let failed = false;
  for (let poll = 0; poll < 45 && Date.now() < deadline; poll++) {
    try {
      const { pullRequests }: { pullRequests: Analysis[] } = await sonar(`project_pull_requests/list?project=${project}`, deadline, 1);
      const analysis = pullRequests.find(pr => String(pr.key) === String(pull.number));
      if (analysis?.commit?.sha === pull.sha) return true;
      failed = false;
    } catch (error) {
      if (!(error instanceof RequestFailed)) throw error;
      failed = true;
    }
    await sleep(Math.max(0, Math.min(20_000, deadline - Date.now())));
  }
  if (failed) throw new RequestFailed();
  return false;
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
  if (status === 'NONE') return { status, issueCount, decision: 'gate-unverified', reason: 'gate-none' };
  if (status === 'OK' && !issueCount) return { status, issueCount, decision: 'accept' };
  if (!feedback.length) feedback.push({ stage: 'gate', status, issueCount });
  return { status, issueCount, decision: 'reject', feedback };
}

export async function gate(config: Config, change: Change, saved: Pull | undefined, checkpoint: (pull: Pull) => void): Promise<Result> {
  let reason: Result['reason'] = 'publish-failed';
  try {
    const validated = validate(config);
    const pull = saved ?? await publish(validated, change);
    if (!saved) checkpoint(pull);
    sha(pull.sha);
    if (!Number.isSafeInteger(pull.number) || pull.number <= 0) throw new Error('Invalid saved PR');
    const project = encodeURIComponent(validated.sonarProject);
    reason = 'invalid-analysis';
    if (await waitForHead(project, pull)) return await results(project, pull.number);
    reason = 'no-matching-analysis';
  } catch (error) {
    // Never propagate request errors, headers or response bodies into run artifacts.
    if (error instanceof RequestFailed) reason = 'sonar-request-failed';
  }
  return { status: 'unverified', issueCount: null, decision: 'gate-unverified', reason };
}
