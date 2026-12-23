import { gitPath, npmCli } from '../executables.ts';
import { spawnSync } from 'node:child_process';
import { cpSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { probe, type ProbeInput, type ProbeResult } from '../probe/index.ts';

export type TestCase = Pick<ProbeInput, 'args' | 'expected'> & { zones?: readonly string[] };
export interface Target {
  module: string;
  exportName: string;
  kind?: string;
  cases: readonly TestCase[];
}

export interface VerifyInput {
  repoPath: string;
  target: Target;
  patch: string;
  allowedFiles: readonly string[];
  heldOut: readonly TestCase[];
  originalFailures?: readonly Pick<ProbeResult, 'zone' | 'args' | 'expected'>[];
}

type Failure = Omit<ProbeResult, 'reproduction'> | { stage: 'patch' | 'tests' | 'probe'; error: string };
export interface Verdict {
  decision: 'accept' | 'reject';
  counterexamples: Failure[];
}

export function copyRepo(repo: string, cwd: string) {
  for (const name of readdirSync(repo)) {
    if (name === '.git' || name.startsWith('.afterhours-')) continue;
    cpSync(join(repo, name), join(cwd, name), { recursive: true, verbatimSymlinks: true });
  }
}

export function apply(cwd: string, patch: string, allowed: readonly string[]) {
  function git(args: string[], input?: string) {
    const result = spawnSync(gitPath, args, { cwd, input, encoding: 'utf8' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr || `git ${args[0]} failed`);
    return result.stdout;
  }
  // A private index includes ignored/untracked inputs and both sides of renames.
  git(['init', '-q']);
  git(['add', '-f', '--all']);
  const before = git(['write-tree']).trim();
  git(['apply', '--index', '-'], patch);
  const changed = git(['diff', '--cached', '--no-renames', '--name-only', '-z', before]).split('\0').filter(Boolean);
  if (!changed.length) throw new Error('Patch changed no files');
  const protectedPath = /(^|\/)(afterhours\.targets\.json|__tests__|tests?|specs?)(\/|[._-]|$)|[._-](test|spec)s?\./i;
  const allowedPaths = new Set(allowed.map(path => path.replace(/^(\.\/)+/, '')));
  const forbidden = changed.filter(path => !allowedPaths.has(path) || protectedPath.test(path));
  if (forbidden.length) throw new Error(`Forbidden changes: ${forbidden.join(', ')}`);
  return { changed, before, git };
}

async function checkCases(cwd: string, input: VerifyInput): Promise<Failure[]> {
  const { target, originalFailures = [], heldOut } = input;
  const modulePath = realpathSync(resolve(cwd, target.module));
  if (!modulePath.startsWith(cwd + sep)) throw new Error('Module outside scratch copy');
  const zones = Intl.supportedValuesOf('timeZone');
  const cases = new Map<string, { test: TestCase; zones: Set<string> }>();
  function include(test: TestCase, extra: readonly string[]) {
    const key = JSON.stringify([test.args, test.expected]);
    const entry = cases.get(key) ?? { test, zones: new Set<string>() };
    for (const zone of extra) entry.zones.add(zone);
    cases.set(key, entry);
  }
  for (const failure of originalFailures) include(failure, [failure.zone]);
  for (const test of [...target.cases, ...heldOut]) include(test, test.zones ?? []);
  if (!cases.size) throw new Error('No cases to verify');
  const failures: Failure[] = [];
  for (const { test, zones: extra } of cases.values()) {
    const results = await probe({
      modulePath, exportName: target.exportName, args: test.args, expected: test.expected,
      zones: [...new Set([...extra, ...zones])], cwd,
    });
    // Scratch reproduction commands expire when verification returns.
    for (const { reproduction, ...result } of results) if (!result.pass) failures.push(result);
  }
  return failures;
}

export async function verify(input: VerifyInput): Promise<Verdict> {
  const cwd = mkdtempSync(resolve('.afterhours-'));
  let stage: 'patch' | 'tests' | 'probe' = 'patch';
  const counterexamples: Failure[] = [];
  try {
    copyRepo(realpathSync(input.repoPath), cwd);
    apply(cwd, input.patch, input.allowedFiles);
    // Without a local manifest npm can walk up to the verifier's own project.
    stage = 'tests';
    if (!lstatSync(join(cwd, 'package.json')).isFile()) throw new Error('Expected a local package.json');
    stage = 'probe';
    counterexamples.push(...await checkCases(cwd, input));
    stage = 'tests';
    const result = spawnSync(process.execPath, [npmCli, 'test'], {
      cwd, encoding: 'utf8', timeout: 120_000,
      env: { ...process.env, TZ: 'UTC', npm_config_offline: 'true' },
    });
    if (result.status !== 0) {
      counterexamples.push({ stage, error: result.error?.message || `${result.stdout}\n${result.stderr}`.trim() || 'npm test failed' });
    }
  } catch (error) {
    counterexamples.push({ stage, error: String(error) });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  return { decision: counterexamples.length ? 'reject' : 'accept', counterexamples };
}
