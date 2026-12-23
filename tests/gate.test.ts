import { execFileSync } from 'node:child_process';
import { gitPath } from '../src/executables.ts';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { night } from '../src/night/index.ts';
import { report } from '../src/report/index.ts';
import { validate } from '../src/gate/index.ts';

const pause = vi.hoisted(() => vi.fn(async (_ms: number) => {}));
vi.mock('node:timers/promises', () => ({ setTimeout: pause }));
const config = { githubRepo: 'owner/demo', baseBranch: 'main', sonarProject: 'Demo' };
const original = 'export const save = d => 0;\n';
const secret = 'test-only-sentinel';
const issue = { rule: 'js:S1', message: 'Fix this', component: 'Demo:dates.mjs', line: 1 };
const read = (file: string) => readFileSync(file, 'utf8');
const json = (file: string) => JSON.parse(read(file));
const sha = (n: number) => String(n).repeat(40);
let root: string, runs: string, repo: string, fake: string;
let commits: number, opened: number, updates: number, snapshot: string;
let scenario: string;
const run = (name?: string) => night(name, [fake], runs, { gate: !!name }, root);

function github(path: string, init: RequestInit) {
  if (scenario === 'github-error') throw new Error(JSON.stringify(init.headers));
  const body = JSON.parse(String(init.body ?? 'null'));
  if (path === 'git/ref/heads/main') return Response.json({ object: { sha: sha(1) } });
  if (path.startsWith('git/ref/heads/afterhours/')) return opened ? Response.json({ object: { sha: sha(4) } }) : new Response(null, { status: 404 });
  if (path.startsWith('git/commits/')) return Response.json({ tree: { sha: sha(2) } });
  if (path.startsWith('git/trees/')) return Response.json({ tree: [{ path: 'dates.mjs', sha: originalBlob }] });
  if (path === 'git/commits') return Response.json({ sha: sha(3 + ++commits) });
  if (path === 'git/refs') branch = body.ref;
  if (init.method === 'PATCH') updates++;
  if (path === 'pulls' && init.method === 'GET') return Response.json(opened ? [{ number: 7 }] : []);
  if (path === 'pulls') { opened++; return Response.json({ number: 7 }); }
  return Response.json({ sha: sha(3) });
}

let branch: string, originalBlob: string;
function sonar(path: string) {
  if (scenario === 'error' || (scenario === 'transient' && !pause.mock.calls.length)) throw new Error(secret);
  if (path.endsWith('/search') && (scenario === 'outage' || (scenario === 'transient' && pause.mock.calls.length === 1))) {
    return new Response(secret, { status: 503 });
  }
  if (scenario === 'invalid' && path.endsWith('/search')) return Response.json({ issues: [], total: -1 });
  if (path.endsWith('/list')) {
    const dir = join(runs, json(join(runs, 'latest.json')));
    snapshot = read(join(dir, 'state.json'));
    const commit = { sha: scenario === 'stale' ? sha(9) : sha(3 + commits) };
    return Response.json({ pullRequests: scenario === 'timeout' ? [] : [{ key: '7', commit }] });
  }
  const findings = scenario === 'twice' || (scenario === 'repair' && commits === 1);
  if (path.endsWith('/project_status')) {
    const status = scenario === 'none' ? 'NONE' : scenario === 'twice' ? 'ERROR' : 'OK';
    return Response.json({ projectStatus: { status } });
  }
  return Response.json({ issues: findings ? [issue] : [] });
}

const request = vi.fn(async (url: string, init: RequestInit) => {
  const { hostname, pathname } = new URL(url);
  return hostname === 'api.github.com' ? github(pathname.slice('/repos/owner/demo/'.length), init) : sonar(pathname);
});

beforeEach(() => {
  vi.clearAllMocks();
  pause.mockReset().mockResolvedValue(undefined);
  commits = opened = updates = 0;
  scenario = branch = snapshot = '';
  root = mkdtempSync(resolve('.fixture-'));
  runs = join(root, 'runs');
  repo = join(root, 'repo');
  fake = join(root, 'fake.mjs');
  vi.stubEnv('HOME', root);
  vi.stubGlobal('fetch', request);
  vi.spyOn(Intl, 'supportedValuesOf').mockReturnValue(['UTC']);
  mkdirSync(join(root, '.config/afterhours'), { recursive: true });
  writeFileSync(join(root, '.config/afterhours/github-token'), secret);
  mkdirSync(repo);
  writeFileSync(join(repo, 'afterhours.targets.json'), JSON.stringify({ gate: config, targets: [
    { module: 'dates.mjs', export: 'save', cases: [{ args: [1], expected: 1 }] },
  ] }));
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  writeFileSync(join(repo, 'dates.mjs'), original);
  originalBlob = execFileSync(gitPath, ['hash-object', '--stdin'], { input: original, encoding: 'utf8' }).trim();
  writeFileSync(fake, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const task = readFileSync('task.md', 'utf8');
writeFileSync('${root}/task', task);
writeFileSync('dates.mjs', task.includes('js:S1') ? 'export function save(d) { return d; }' : 'export const save = d => d;');
console.log('{}');`, { mode: 0o755 });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it.each(['pass', 'repair', 'twice', 'timeout', 'stale', 'error', 'none', 'transient', 'outage', 'invalid'])('gates a verified patch: %s', async mode => {
  scenario = mode;
  const dir = await run('repo');
  const decision = json(join(dir, '0.json'));
  const retries = ['repair', 'twice'].includes(mode);
  const expected = mode === 'twice' ? 'escalate' : ['repair', 'pass', 'transient'].includes(mode) ? 'accept' : 'gate-unverified';
  expect(decision.decision).toBe(expected);
  expect(decision.attempts).toHaveLength(retries ? 2 : 1);
  expect(opened).toBe(1);
  expect(updates).toBe(retries ? 1 : 0);
  expect(branch).toMatch(/^refs\/heads\/afterhours\/[a-f0-9]{8}\/save$/);
  expect(read(join(repo, 'dates.mjs'))).toBe(original);
  if (retries) expect(read(join(root, 'task'))).toContain('"rule":"js:S1","message":"Fix this","file":"dates.mjs","line":1');
  if (['timeout', 'stale', 'error'].includes(mode)) expect(pause).toHaveBeenCalledTimes(45);
  if (mode === 'transient' || mode === 'outage') expect(pause).toHaveBeenCalledTimes(2);
  if (expected === 'gate-unverified') {
    const reasons: Record<string, string> = {
      timeout: 'no-matching-analysis', stale: 'no-matching-analysis', error: 'sonar-request-failed',
      outage: 'sonar-request-failed', invalid: 'invalid-analysis', none: 'gate-none',
    };
    expect(decision.attempts[0].gate.reason).toBe(reasons[mode]);
    const events = read(join(dir, 'events.jsonl')).trim().split('\n').map(line => JSON.parse(line));
    expect(events).toContainEqual(expect.objectContaining({ event: 'gate', decision: expected, reason: reasons[mode] }));
  }
  for (const file of ['events.jsonl', 'state.json', '0.json']) expect(read(join(dir, file))).not.toContain(secret);
  for (const [url, init] of request.mock.calls) {
    expect(init.redirect).toBe('error');
    expect(JSON.stringify(init).includes(secret)).toBe(url.startsWith('https://api.github.com/'));
  }
});

it('resumes from the exact pre-poll state without any GitHub calls', async () => {
  const dir = await run('repo');
  expect(JSON.parse(snapshot).attempts[0].pull).toMatchObject({ number: 7, sha: sha(4) });
  writeFileSync(join(dir, 'state.json'), snapshot);
  rmSync(join(dir, '0.json'));
  request.mockClear();
  await run();
  expect(json(join(dir, '0.json')).decision).toBe('accept');
  expect(request.mock.calls.map(([url]) => new URL(url).hostname)).toEqual(Array(3).fill('sonarcloud.io'));
  const html = read(report(runs));
  for (const text of ['https://github.com/owner/demo/pull/7', sha(4), 'SonarQube OK', 'issues: 0']) expect(html).toContain(text);
});

it('rechecks accepted fixes locally and does not retry escalations on a schedule', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  pause.mockImplementation(async ms => { now += ms; });
  const timed = () => night('repo', [fake], runs, { gate: true, hours: 0.5 }, root);
  const dir = await timed();
  expect(json(join(dir, '2-0.json')).recheck.verdict.decision).toBe('accept');
  expect(commits).toBe(1);
  scenario = 'twice';
  const second = await timed();
  expect(json(join(second, 'state.json')).latest[0]).toBe('0.json');
  expect(commits).toBe(3);
});

it('discards GitHub errors that include request credentials', async () => {
  scenario = 'github-error';
  const dir = await run('repo');
  expect(json(join(dir, '0.json')).decision).toBe('gate-unverified');
  expect(JSON.stringify(request.mock.calls)).toContain(secret);
  expect(read(join(dir, 'events.jsonl')) + read(join(dir, 'state.json')) + read(join(dir, '0.json'))).not.toContain(secret);
});

it('does not publish rejected patches', async () => {
  writeFileSync(fake, `#!/usr/bin/env node\nconsole.log('{}');`);
  const dir = await run('repo');
  expect(json(join(dir, '0.json')).decision).toBe('escalate');
  expect(request).not.toHaveBeenCalled();
});

it.each(['githubRepo', 'baseBranch', 'sonarProject'])('rejects URL injection in %s', key => {
  expect(() => validate({ ...config, [key]: 'x/../y?z' })).toThrow('Invalid gate configuration');
});
