import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as timers from 'node:timers/promises';
import { night } from '../src/night/index.ts';

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async () => {}) }));

let root: string, repo: string, fake: string;
const runNight = (name?: string) => night(name, [fake], join(root, 'runs'), {}, root);
const read = (path: string) => readFileSync(path, 'utf8');
const sample = { args: ['2027-01-01'], expected: '2027-01-01', zones: ['UTC'] };
const target = { module: 'dates.mjs', exportName: 'save', cases: [sample], kind: 'calendar-date',
  heldOut: [{ args: ['2028-02-29'], expected: '2028-02-29' }] };

beforeEach(() => {
  vi.clearAllMocks();
  root = mkdtempSync(resolve('.fixture-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'afterhours.targets.json'), JSON.stringify({ targets: [
    { kind: 'needs-human', exportName: 'ambiguous' },
    { ...target, exportName: 'correct' }, target,
  ] }));
  writeFileSync(join(repo, 'dates.mjs'), `import { appendFileSync } from 'node:fs';
export const correct = d => d;
export const save = d => { appendFileSync('${root}/calls', 'p'); return '2028-02-29'; };\n`);
  fake = join(root, 'fake.mjs');
  writeFileSync(fake, `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
const task = readFileSync('task.md', 'utf8');
appendFileSync('${root}/tasks', JSON.stringify(task)+'\\n');
if (process.env.KILL && task.includes('Counterexamples') && !existsSync('${root}/killed')) {
  writeFileSync('${root}/killed', 'yes');
  process.kill(process.ppid, 'SIGKILL');
  process.exit(0);
}
if (!process.env.KILL && !existsSync('${root}/retry')) { writeFileSync('${root}/retry',''); process.exit(75); }
writeFileSync('other.js','bad change');
console.log(JSON.stringify({ session_id: 's', outcome: 'done', usage: { tokens: 5 } }));
`, { mode: 0o755 });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(timers.setTimeout).mockReset().mockResolvedValue(undefined);
  rmSync(root, { recursive: true, force: true });
});

const sha = '0123456789abcdef'.repeat(2) + '01234567';

async function watchedCommit() {
  writeFileSync(join(repo, 'afterhours.targets.json'), '[]');
  const dir = await runNight('repo');
  return JSON.parse(read(join(dir, 'state.json'))).commit;
}

it('prefers a loose ref over an older packed commit', async () => {
  const git = join(repo, '.git');
  mkdirSync(join(git, 'refs/heads/topic'), { recursive: true });
  writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/topic/v1.2-fix\n');
  writeFileSync(join(git, 'refs/heads/topic/v1.2-fix'), `${sha}\n`);
  writeFileSync(join(git, 'packed-refs'), `${'a'.repeat(40)} refs/heads/topic/v1.2-fix\n`);
  expect(await watchedCommit()).toBe(sha);
});

it('matches the exact packed ref without a loose refs directory', async () => {
  const git = join(repo, '.git');
  mkdirSync(git);
  writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(git, 'packed-refs'),
    `# pack-refs with: peeled\n${'b'.repeat(40)} refs/heads/main-old\n${sha} refs/heads/main\n`);
  expect(await watchedCommit()).toBe(sha);
});

it('reads a detached HEAD', async () => {
  mkdirSync(join(repo, '.git'));
  writeFileSync(join(repo, '.git/HEAD'), `${sha}\n`);
  expect(await watchedCommit()).toBe(sha);
});

it('does not inherit the parent repository commit for a plain directory', async () => {
  expect(await watchedCommit()).toBeNull();
});

it('rejects a ref that traverses outside .git even when it points to a commit id', async () => {
  mkdirSync(join(repo, '.git/refs/heads'), { recursive: true });
  writeFileSync(join(repo, '.git/HEAD'), 'ref: refs/heads/../../../outside\n');
  writeFileSync(join(repo, 'outside'), sha);
  expect(await watchedCommit()).toBeNull();
});

it.each([sha.slice(1), `${sha}0`, `g${sha.slice(1)}`, `${sha}\nextra`])('rejects malformed HEAD %s', async value => {
  mkdirSync(join(repo, '.git'));
  writeFileSync(join(repo, '.git/HEAD'), value);
  expect(await watchedCommit()).toBeNull();
});

it('checks accepted diffs without repair, caps escalation retries and reloads a new HEAD', async () => {
  vi.spyOn(Intl, 'supportedValuesOf').mockReturnValue(['UTC', 'Asia/Tokyo']);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  const commit = () => {
    git('add', '.');
    git('-c', 'user.email=test@example.org', '-c', 'user.name=test', 'commit', '-qm', 'fixture');
  };
  git('init', '-q');
  const manifest = join(repo, 'afterhours.targets.json');
  writeFileSync(manifest, JSON.stringify([target, { ...target, exportName: 'broken' }]));
  writeFileSync(join(repo, 'dates.mjs'), `export const save = () => 'bad';\nexport const broken = () => 'bad';\n`);
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  commit();
  writeFileSync(fake, `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const good = readFileSync('task.md','utf8').includes(':save ');
appendFileSync('${root}/tasks', good ? 's' : 'b');
if (good) writeFileSync('dates.mjs', readFileSync('dates.mjs','utf8').replace("() => 'bad'",'d => d'));
console.log('{}');`);
  let now = Date.now(), sleeps = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.mocked(timers.setTimeout).mockImplementation(async ms => {
    now += Number(ms);
    if (++sleeps === 4) {
      writeFileSync(manifest, JSON.stringify([{ ...target, kind: 'needs-human' }]));
      commit();
    }
  });
  const dir = await night('repo', [fake], join(root, 'runs'), { hours: 1.5, intervalMinutes: 20 }, root);
  expect(read(join(root, 'tasks'))).toBe('sbbbbbb');
  expect(read(join(dir, 'patches/save.diff'))).toContain('+export const save');
  expect(JSON.parse(read(join(dir, '4-0.json')))).toMatchObject({ decision: 'accept', attempts: [],
    recheck: { verdict: { decision: 'accept' } }, after: ['UTC', 'Asia/Tokyo'] });
  expect(JSON.parse(read(join(dir, '5-0.json'))).decision).toBe('needs-human');
  expect(JSON.parse(read(join(dir, 'state.json')))).toMatchObject({ done: true, cycle: 5, deadline: now });
}, 30000);

it('survives a kill during idle and stops cleanly on TERM and INT', async () => {
  writeFileSync(join(repo, 'afterhours.targets.json'), JSON.stringify([{ kind: 'needs-human', exportName: 'x' }]));
  const runs = join(root, 'runs');
  const start = (...args: string[]) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { main } from ${JSON.stringify(resolve('src/night/index.ts'))};
      await main(process.cwd());
    `, '--', ...args], { cwd: root });
    return { child, exited: once(child, 'exit') };
  };
  const latest = join(runs, 'latest.json');
  const wait = async (ready: () => boolean) => {
    for (let i = 0; i < 300 && !ready(); i++) await new Promise(r => setTimeout(r, 20));
    expect(ready()).toBe(true);
  };
  const dir = () => join(runs, JSON.parse(read(latest)));
  const events = () => read(join(dir(), 'events.jsonl'));
  const first = start('--target', 'repo', '--hours', '1', '--interval-minutes', '10');
  try {
    await wait(() => existsSync(latest) && existsSync(join(dir(), 'events.jsonl')) && events().includes('idle'));
  } finally {
    first.child.kill('SIGKILL');
    expect(await first.exited).toEqual([null, 'SIGKILL']);
  }
  const checkpoint = read(join(dir(), 'state.json'));
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    const { child, exited } = start('--resume');
    try {
      await wait(() => events().split('\n').slice(0, -1).some(line => {
        const entry = JSON.parse(line);
        return entry.event === 'resume' && entry.pid === child.pid;
      }));
    } finally {
      child.kill(signal);
      expect(await exited).toEqual([0, null]);
    }
  }
  expect(read(join(dir(), 'state.json'))).toBe(checkpoint);
  expect(events().match(/"event":"decision"/g)).toHaveLength(1);
  expect(events().match(/"event":"idle"/g)).toHaveLength(1);
}, 20000);

it('accepts one real patch for all failing dates and skips healthy, manual and broken targets', async () => {
  const zones = vi.spyOn(Intl, 'supportedValuesOf').mockReturnValue(['UTC', 'Asia/Tokyo']);
  try {
    const cases = ['2027-01-01', '2027-03-10'].map(expected => ({ args: [expected], expected }));
    const billing = { module: './billing.ts', export: 'saveDueDate', kind: 'calendar-date', cases };
    writeFileSync(join(repo, 'afterhours.targets.json'), JSON.stringify({ targets: [
      { ...billing, heldOut: [{ args: ['2028-02-29'], expected: '2028-02-29' }] },
      { ...billing, export: 'correct', status: 'correct' },
      { ...billing, export: 'manual', status: 'needs-human' },
      { ...billing, export: 'missing' },
      { ...billing, module: './missing.ts' },
    ] }));
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }));
    writeFileSync(join(repo, 'billing.ts'), `export const correct = (d: string) => d;
export const saveDueDate = (d: string) => new Date(d + 'T00:00:00').toISOString().slice(0, 10);\n`);
    writeFileSync(fake, `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
appendFileSync('${root}/tasks', JSON.stringify(readFileSync('task.md', 'utf8')) + '\\n');
writeFileSync('billing.ts', readFileSync('billing.ts', 'utf8').replace(/new Date.*/, 'd;'));
console.log('{}');`);
    const dir = await runNight('repo');
    const records = [0, 1, 2, 3, 4].map(i => JSON.parse(read(join(dir, `${i}.json`))));
    expect(records.map(r => r.decision)).toEqual(['accept', 'pass', 'needs-human', 'harness-error', 'harness-error']);
    expect(records[0]).toMatchObject({ module: './billing.ts', export: 'saveDueDate',
      failingZonesBefore: 1, failingZonesAfter: 0, attempts: [{ patch: expect.stringContaining('+export const saveDueDate') }] });
    const task = JSON.parse(read(join(root, 'tasks')));
    for (const sample of cases) expect(task).toContain(sample.expected);
    expect(task).not.toContain('2028-02-29');
  } finally {
    zones.mockRestore();
  }
}, 20000);

it('rejects regressions in passing and held-out cases and keeps private feedback hidden', async () => {
  const zones = vi.spyOn(Intl, 'supportedValuesOf').mockReturnValue(['UTC']);
  try {
    const good = { args: ['2027-04-01'], expected: '2027-04-01' };
    writeFileSync(join(repo, 'afterhours.targets.json'), JSON.stringify({ targets: [{
      module: './dates.mjs', export: 'save', kind: 'calendar-date', allowedFiles: ['./dates.mjs'],
      zones: ['UTC'], cases: [good, sample], heldOut: target.heldOut,
    }] }));
    writeFileSync(join(repo, 'dates.mjs'), "export const save = () => '2027-04-01';\n");
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    writeFileSync(fake, `#!/usr/bin/env node
import { writeFileSync, readFileSync } from 'node:fs';
writeFileSync('${root}/last', readFileSync('task.md'));
writeFileSync('dates.mjs', "export const save = () => '2027-01-01';\\n");
console.log('{}');`);
    const dir = await runNight('repo');
    const record = JSON.parse(read(join(dir, '0.json')));
    expect(record.decision).toBe('escalate');
    expect(record.attempts[0].verdict.counterexamples).toMatchObject([good, target.heldOut[0]]);
    const task = read(join(root, 'last'));
    expect(task).toContain('Failed a private date case');
    expect(task).not.toContain('2028-02-29');
  } finally {
    zones.mockRestore();
  }
}, 20000);

it('keeps public targets in scratch and includes manifest edits in the rejected patch', async () => {
  writeFileSync(fake, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const file = 'afterhours.targets.json';
writeFileSync('${root}/public', readFileSync(file));
writeFileSync(file, '[]');
console.log('{}');`);
  const dir = await runNight('repo');
  const manifest = JSON.parse(read(join(root, 'public')));
  expect(manifest.targets[2].cases).toEqual([sample]);
  expect(JSON.stringify(manifest)).not.toContain('heldOut');
  expect(read(join(repo, 'afterhours.targets.json'))).toContain('heldOut');
  expect(JSON.parse(read(join(dir, '2.json'))).attempts[0].patch).toContain('afterhours.targets.json');
});

it('records incomplete and malformed repairs once for the whole function', async () => {
  writeFileSync(join(repo, 'afterhours.targets.json'), JSON.stringify([{ ...target,
    cases: [sample, { ...sample, expected: '2028-02-29' }] }]));
  writeFileSync(fake, `#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs';
console.error('x'.repeat(10000) + 'diagnostic');
if (existsSync('${root}/first')) console.log('bad json');
else {
  writeFileSync('${root}/first', '');
  console.log(JSON.stringify({ session_id: 'partial', outcome: 'incomplete' }));
  process.exitCode = 1;
}`);
  const dir = await runNight('repo');
  const record = JSON.parse(read(join(dir, '0.json')));
  expect(record.decision).toBe('escalate');
  expect(record.attempts).toMatchObject([
    { session_id: 'partial', outcome: 'incomplete', error: expect.stringContaining('1') },
    { error: expect.stringContaining('JSON') },
  ]);
  for (const attempt of record.attempts) {
    expect(attempt.stderr).toContain('diagnostic');
    expect(attempt.stderr.length).toBeLessThan(10000);
  }
  expect(record.job.cases).toHaveLength(2);
  expect(record.failures).toHaveLength(1);
});

it('requires a directory with a regular local manifest before starting', async () => {
  const runs = join(root, 'runs');
  await expect(runNight('fake.mjs')).rejects.toThrow('directory');
  const manifest = join(repo, 'afterhours.targets.json');
  rmSync(manifest);
  await expect(runNight('repo')).rejects.toThrow('afterhours.targets.json');
  symlinkSync(fake, manifest);
  await expect(runNight('repo')).rejects.toThrow('local');
  expect(existsSync(runs)).toBe(false);
});

it('rejects an absolute CLI target with a clear error before opening a run', () => {
  const result = spawnSync(process.execPath, [resolve('src/night/index.ts'), '--target', '/home/x/demo'],
    { cwd: root, encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('directory name directly under your home directory');
  expect(existsSync(join(root, 'runs'))).toBe(false);
});

it('accepts only direct directory names under home', async () => {
  for (const name of [repo, '/home/x/demo', '../repo', './repo', 'sub/repo', 'a\\repo', '.repo', '-repo', 'a b', '']) {
    await expect(runNight(name)).rejects.toThrow('directory name');
  }
  symlinkSync(repo, join(root, 'alias'));
  await expect(runNight('alias')).rejects.toThrow('symlink');
  expect(existsSync(join(root, 'runs'))).toBe(false);
});

it('rejects forged run pointers and linked run directories', async () => {
  const runs = join(root, 'runs');
  mkdirSync(runs);
  const latest = join(runs, 'latest.json');
  for (const id of ['../repo', repo, 'run', ['run']]) {
    writeFileSync(latest, JSON.stringify(id));
    await expect(runNight()).rejects.toThrow('Invalid run id');
  }
  const id = '1797953706780-4c2898bf-a3f7-4bea-879a-4fe8de49e6d8';
  symlinkSync(repo, join(runs, id));
  writeFileSync(latest, JSON.stringify(id));
  await expect(runNight()).rejects.toThrow('Invalid run path');
});

it('stores only the name and rejects forged paths and previous decisions on resume', async () => {
  writeFileSync(join(repo, 'afterhours.targets.json'), JSON.stringify([{ kind: 'needs-human', exportName: 'x' }]));
  const dir = await runNight('repo');
  const path = join(dir, 'state.json');
  const state = JSON.parse(read(path));
  expect(state.repo).toBe('repo');
  writeFileSync(path, JSON.stringify({ ...state, done: false, repo }));
  await expect(runNight()).rejects.toThrow('directory name');
  writeFileSync(path, JSON.stringify({ ...state, done: false, cycle: 2, index: 0, latest: { 0: '../latest.json' } }));
  await expect(runNight()).rejects.toThrow('Invalid decision name');
});

it('blocks traversal, external symlinks and unsafe patch names before probing or repairing', async () => {
  symlinkSync(fake, join(repo, 'link.mjs'));
  symlinkSync(repo, join(repo, 'alias'));
  writeFileSync(join(repo, 'bad name.mjs'), 'export const save = d => d;');
  const unsafe = [{ module: 'bad name.mjs' }, { allowedFiles: ['bad name.mjs'] },
    { module: 'alias/dates.mjs' }, { module: 'a//dates.mjs' }, { allowedFiles: ['../fake.mjs'] },
    { allowedFiles: 'dates.mjs' }, { module: '../fake.mjs' }, { module: fake }, { module: 'link.mjs' },
    { export: '../save' }, { exportName: '/save' }, { allowedFiles: ['link.mjs'] }];
  writeFileSync(join(repo, 'afterhours.targets.json'), JSON.stringify(unsafe.map(fields => ({ ...target, ...fields }))));
  const dir = await runNight('repo');
  for (const i of unsafe.keys()) expect(JSON.parse(read(join(dir, `${i}.json`))).decision).toBe('harness-error');
  expect(existsSync(join(root, 'calls'))).toBe(false);
  expect(existsSync(join(root, 'tasks'))).toBe(false);
});

it('accepts nested module and allowed file names', async () => {
  mkdirSync(join(repo, 'src'));
  const module = './src/save-date_v2.mjs';
  writeFileSync(join(repo, module), 'export const save = d => d;');
  writeFileSync(join(repo, 'afterhours.targets.json'), JSON.stringify([{ ...target, module, allowedFiles: [module] }]));
  const dir = await runNight('repo');
  expect(JSON.parse(read(join(dir, '0.json')))).toMatchObject({ module, decision: 'pass' });
});

it('logs unexpected case errors and continues', async () => {
  writeFileSync(join(repo, 'afterhours.targets.json'), JSON.stringify([
    { ...target, module: null }, { ...target, exportName: 'correct' },
  ]));
  const dir = await runNight('repo');
  expect(read(join(dir, 'events.jsonl'))).toContain('case-error');
  expect(JSON.parse(read(join(dir, '1.json'))).decision).toBe('pass');
});

it('queues targets, backs off, supplies public feedback and escalates two rejected diffs', async () => {
  const dir = await runNight('repo');
  const events = read(join(dir, 'events.jsonl'));
  expect(events).toContain('needs-human');
  expect(events).toContain('backoff');
  expect(timers.setTimeout).toHaveBeenCalledWith(30_000);
  expect(JSON.parse(read(join(dir, '1.json'))).decision).toBe('pass');
  const record = JSON.parse(read(join(dir, '2.json')));
  expect(record.decision).toBe('escalate');
  expect(record.attempts).toHaveLength(2);
  expect(record.attempts[0]).toMatchObject({ session_id: 's', patch: expect.stringContaining('+bad change') });
  const tasks = read(join(root, 'tasks'));
  expect(tasks).not.toContain('2028-02-29');
  expect(tasks).toContain('Forbidden changes: other.js');
  await runNight();
  expect(read(join(root, 'tasks'))).toBe(tasks);
}, 20000);

it('resumes after SIGKILL inside the second repair without replaying committed steps', () => {
  const run = (target?: string) => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { night } from ${JSON.stringify(resolve('src/night/index.ts'))};
    console.log(await night(${JSON.stringify(target)}, [${JSON.stringify(fake)}], 'runs', {}, process.cwd()));
  `], { cwd: root, encoding: 'utf8', env: { ...process.env, KILL: '1' } });
  const killed = run('repo');
  expect(killed.signal, killed.stderr).toBe('SIGKILL');
  const resumed = run();
  expect(resumed.status, resumed.stderr).toBe(0);
  expect(read(join(root, 'calls'))).toBe('p');
  const tasks = read(join(root, 'tasks')).trim().split('\n');
  expect(tasks).toHaveLength(3);
  expect(tasks[1]).toEqual(tasks[2]);
  const dir = resumed.stdout.trim();
  expect(JSON.parse(read(join(dir, '2.json'))).decision).toBe('escalate');
  const events = read(join(dir, 'events.jsonl')).trim().split('\n').map(line => JSON.parse(line));
  expect(events.filter(e => e.event === 'resume')).toHaveLength(1);
  expect(events.every(e => Date.parse(e.timestamp))).toBe(true);
  const starts = events.filter(e => e.index === 2 && e.event === 'workflow.step.started');
  expect(starts.map(e => e.nodeId)).toEqual([
    'input', 'probe', 'repair', 'verify', 'repair2', 'repair2', 'verify2', 'record', 'output',
  ]);
}, 20000);
