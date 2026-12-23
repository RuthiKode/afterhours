import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { report } from '../src/report/index.ts';
import { coordinates } from '../src/report/zones.ts';

let root: string, dir: string;
const render = () => readFileSync(report(root), 'utf8');
const save = (file: string, value: unknown) => writeFileSync(join(dir, file), JSON.stringify(value));
const unsafe = '</pre><script>alert("&")</script>';
const job = { module: unsafe, exportName: 'save', cases: [{ zones: ['Asia/Tokyo', 'Europe/London', 'No/Coords'] }] };
const decision = { job, decision: 'accept', failures: [{ zone: 'Asia/Tokyo' }], attempts: [
  { patch: unsafe, usage: { tokens: 10 }, verdict: { decision: 'reject', counterexamples: [{ error: unsafe }] } },
  { patch: '+fixed', usage: { turn: { input_tokens: 100, cached_input_tokens: 90, output_tokens: 5 } },
    verdict: { decision: 'accept', counterexamples: [] } },
] };

beforeEach(() => {
  root = mkdtempSync(resolve('.fixture-'));
  const id = '1797953706780-4c2898bf-a3f7-4bea-879a-4fe8de49e6d8';
  dir = join(root, id);
  mkdirSync(dir);
  writeFileSync(join(root, 'latest.json'), JSON.stringify(id));
  writeFileSync(join(dir, 'state.json'), 'not valid');
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it('reports only observed results, escapes all dynamic text and counts turn usage once', () => {
  save('0.json', decision);
  save('1.json', { job: { exportName: 'manual' }, decision: 'needs-human', attempts: [], failures: [] });
  writeFileSync(join(dir, 'events.jsonl'), [
    { event: 'cycle', cycle: 1, mode: 'full' }, { event: 'idle', wake: unsafe },
    { event: 'resume', pid: 42 }, { event: 'complete' },
  ].map(e => JSON.stringify(e)).join('\n'));
  const page = render();
  expect(page.match(/<circle /g)).toHaveLength(2);
  for (const text of ['b-fail a-pass', 'No/Coords', 'id="after"', 'Counterexamples', '+fixed',
    '&lt;script&gt;', 'manual · needs-human', 'PID 42', 'idle · until', 'Failing after: 0']) expect(page).toContain(text);
  expect(page).not.toMatch(/<script|https?:|src=/);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('115 Tirion tokens'));
});

it('preserves history but uses the latest verification and does not invent missing usage', () => {
  save('0.json', decision);
  save('2-0.json', { ...decision, cycle: 2, decision: 'regression', attempts: [],
    recheck: { patch: '+fixed', verdict: { decision: 'reject', counterexamples: [{ zone: 'Europe/London' }] } } });
  save('2-1.json', { job: { ...job, exportName: 'other' }, decision: 'escalate', failures: [], attempts: [{ error: unsafe }] });
  const page = render();
  expect(page).toContain('b-pass a-fail');
  expect(page).toContain('Failing after: 1 · Europe/London');
  expect(page).toContain('115+ (partial)');
  expect(page).toContain('not verified');
  expect(page).not.toContain(unsafe);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('0 accepted · 2 need review'));
});

it('shows observed failures without inferring passes from a rejected attempt', () => {
  save('0.json', { ...decision, decision: 'escalate', attempts: [
    { verdict: { decision: 'reject', counterexamples: [{ zone: 'Europe/London' }] } },
  ] });
  const page = render();
  expect(page).toContain('Failing after: 1 · Europe/London');
  expect(page).toContain('b-fail a-unknown');
});

it('restricts the CSP to the exact inline stylesheet', () => {
  const page = render();
  const css = page.match(/<style>(.*?)<\/style>/s)![1];
  const hash = createHash('sha256').update(css).digest('base64');
  expect(page).toContain(`content="default-src 'none'; style-src 'sha256-${hash}'"`);
});

it('handles an empty run or interrupted event stream', () => {
  expect(render()).toContain('No events recorded');
  writeFileSync(join(dir, 'events.jsonl'), '{');
  const page = render();
  for (const text of ['Unfinished', 'No zone observations', 'No decisions recorded']) expect(page).toContain(text);
});

it('has bounded coordinates for the supported city zones', () => {
  for (const zone of Intl.supportedValuesOf('timeZone')) {
    const [lat, lon] = coordinates.get(zone) ?? [NaN, NaN];
    expect(Math.abs(lat), zone).toBeLessThanOrEqual(90);
    expect(Math.abs(lon), zone).toBeLessThanOrEqual(180);
  }
});
