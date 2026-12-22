import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { verify, type VerifyInput } from '../src/verify/index.ts';

const date = '2027-01-10';
const original = 'export const save = d => new Date(d + "T00:00:00").toISOString().slice(0, 10);';
const test = 'import { save } from "./dates.js"; if (save("2024-02-29") !== "2024-02-29") throw Error("leap day");';
function patch(file: string, before: string, after: string) {
  return `--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-${before}\n+${after}\n`;
}
let input: VerifyInput;
beforeEach(() => {
  const repoPath = mkdtempSync(resolve('.fixture-'));
  writeFileSync(join(repoPath, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test save.test.js' } }));
  writeFileSync(join(repoPath, 'dates.js'), original + '\n');
  writeFileSync(join(repoPath, 'save.test.js'), test + '\n');
  const sample = { args: [date], expected: date };
  input = {
    repoPath, allowedFiles: ['dates.js'], heldOut: [],
    target: { module: 'dates.js', exportName: 'save', cases: [sample] },
    originalFailures: [{ ...sample, zone: 'Asia/Tokyo' }],
    patch: patch('dates.js', original, 'export const save = d => d;'),
  };
});
afterEach(() => rmSync(input.repoPath, { recursive: true, force: true }));

it('rejects verification without any cases', async () => {
  input.target.cases = [];
  delete input.originalFailures;
  expect(await verify(input)).toMatchObject({ decision: 'reject', counterexamples: [
    { stage: 'probe', error: expect.stringContaining('No cases') },
  ] });
});

it('rejects local noon even though it fixes Tokyo', async () => {
  input.patch = patch('dates.js', original, original.replace('T00', 'T12'));
  const result = await verify(input);
  expect(result.decision).toBe('reject');
  expect(result.counterexamples).toContainEqual(expect.objectContaining({
    zone: 'Pacific/Kiritimati', expected: date, actual: '2027-01-09',
  }));
}, 120_000);

it('accepts a calendar date fix without altering the source', async () => {
  input.heldOut = [{ args: ['2028-02-29'], expected: '2028-02-29' }];
  expect(await verify(input)).toEqual({ decision: 'accept', counterexamples: [] });
  expect(readFileSync(join(input.repoPath, 'dates.js'), 'utf8')).toBe(original + '\n');
}, 120_000);

it('reports held-out mismatches and target test failures', async () => {
  input.patch = patch('dates.js', original, `export const save = () => '${date}';`);
  input.heldOut = [{ args: ['2028-02-29'], expected: '2028-02-29' }];
  const result = await verify(input);
  expect(result.decision).toBe('reject');
  expect(result.counterexamples).toContainEqual(expect.objectContaining({ expected: '2028-02-29', actual: date }));
  expect(result.counterexamples).toContainEqual(expect.objectContaining({ stage: 'tests', error: expect.stringContaining('leap day') }));
}, 120_000);

it.each(['save.test.js', 'afterhours.targets.json', 'other.js'])('rejects changes to %s', async file => {
  if (file !== 'other.js') input.allowedFiles = [...input.allowedFiles, file];
  if (file !== 'save.test.js') writeFileSync(join(input.repoPath, file), test + '\n');
  input.patch += patch(file, test, '// bypass');
  expect(await verify(input)).toEqual({ decision: 'reject', counterexamples: [
    { stage: 'patch', error: expect.stringContaining(`Forbidden changes: ${file}`) },
  ] });
});
