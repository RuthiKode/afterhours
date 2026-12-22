import { execSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { resolve } from 'node:path';
import { invoke } from '../src/probe/worker.ts';
import { probe } from '../src/probe/index.ts';

const date = '2027-01-10';
const dates = {
  modulePath: 'tests/fixtures/dates.ts', args: [date], expected: date,
  zones: ['UTC', 'Pacific/Auckland', 'Pacific/Kiritimati'],
};
const functions = {
  modulePath: 'tests/fixtures/functions.ts', args: [], expected: null, zones: ['UTC'],
};

it('invokes the worker in process and reports missing exports', async () => {
  const call = (exportName: string) => invoke(JSON.stringify({
    modulePath: resolve(dates.modulePath), args: dates.args, exportName,
  }));
  expect(await call('utc')).toEqual({ actual: date, error: null });
  expect((await call('missing')).error).toContain('Not a function');
});

it.each(['midnight', 'noon'])('exposes the local %s shift in both Pacific zones', async (exportName) => {
  const results = await probe({ ...dates, exportName });
  expect(results.map(r => r.zone)).toEqual(dates.zones);
  expect(results[0]).toMatchObject({ actual: date, pass: true, error: null });
  for (const result of results.slice(1)) {
    expect(result).toMatchObject({ actual: '2027-01-09', expected: date, pass: false, error: null });
    expect(JSON.parse(execSync(result.reproduction, { encoding: 'utf8' }))).toEqual({ actual: result.actual, error: null });
  }
});

it('preserves the calendar date in every supported timezone', async () => {
  const zones = Intl.supportedValuesOf('timeZone');
  const results = await probe({ ...dates, exportName: 'utc', zones });
  expect(results.map(r => r.zone)).toEqual(zones);
  expect(results.filter(r => !r.pass)).toEqual([]);
}, 120_000);

it('isolates stdout and reproduces nested JSON with shell punctuation', async () => {
  const value = { text: "it's $HOME\nnext", items: [null, true, 42] };
  const [result] = await probe({ ...functions, exportName: 'echo', args: [value], expected: value });
  expect(result.pass).toBe(true);
  expect(result.reproduction).not.toContain('\n');
  const output = execSync(result.reproduction, { encoding: 'utf8' });
  expect(JSON.parse(output.trim().split('\n').at(-1)!)).toEqual({ actual: value, error: null });
});

it.each([['fail', 'fixture failure'], ['missing', 'Not a function']])('reports %s instead of matching null', async (exportName, message) => {
  const [result] = await probe({ ...functions, exportName });
  expect(result.pass).toBe(false);
  expect(result.error).toContain(message);
});

it('terminates a hanging function', async () => {
  const [result] = await probe({ ...functions, exportName: 'hang', timeoutMs: 500 });
  expect(result).toMatchObject({ pass: false, actual: null, error: 'Timed out after 500 ms' });
});
