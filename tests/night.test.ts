import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as timers from 'node:timers/promises';
import { night } from '../src/night/index.ts';

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async () => {}) }));

let root: string, repo: string, fake: string;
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
}
if (!process.env.KILL && !existsSync('${root}/retry')) { writeFileSync('${root}/retry',''); process.exit(75); }
writeFileSync('other.js','bad change');
console.log(JSON.stringify({ session_id: 's', outcome: 'done', usage: { tokens: 5 } }));
`, { mode: 0o755 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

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
    const dir = await night(repo, [fake], join(root, 'runs'));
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
    const dir = await night(repo, [fake], join(root, 'runs'));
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
  const dir = await night(repo, [fake], join(root, 'runs'));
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
  const dir = await night(repo, [fake], join(root, 'runs'));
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

it('logs unexpected case errors and continues', async () => {
  writeFileSync(join(repo, 'afterhours.targets.json'), JSON.stringify([
    { ...target, module: null }, { ...target, exportName: 'correct' },
  ]));
  const dir = await night(repo, [fake], join(root, 'runs'));
  expect(read(join(dir, 'events.jsonl'))).toContain('case-error');
  expect(JSON.parse(read(join(dir, '1.json'))).decision).toBe('pass');
});

it('queues targets, backs off, supplies public feedback and escalates two rejected diffs', async () => {
  const dir = await night(repo, [fake], join(root, 'runs'));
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
  await night(undefined, [fake], join(root, 'runs'));
  expect(read(join(root, 'tasks'))).toBe(tasks);
}, 20000);

it('resumes after SIGKILL inside the second repair without replaying committed steps', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [resolve('src/night/index.ts'), ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, AFTERHOURS_REPAIR_COMMAND: fake, KILL: '1' },
  });
  const killed = run('--target', repo);
  expect(killed.signal, killed.stderr).toBe('SIGKILL');
  const resumed = run('--resume');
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
