import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { apply, copyRepo } from '../verify/index.ts';
import type { Job } from '../night/repair.ts';

export interface Config { githubRepo: string; baseBranch: string; sonarProject: string }
export interface Pull { number: number; sha: string; url: string }
export interface Change { repo: string; run: string; job: Job; patch: string }

export function validate({ githubRepo, baseBranch, sonarProject }: Config) {
  const valid = (s: string, pattern: RegExp) => typeof s === 'string' && pattern.test(s);
  if (!valid(githubRepo, /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[\w-][\w.-]{0,99}$/) ||
      !valid(baseBranch, /^[\w][\w./-]{0,199}$/) || baseBranch.includes('..') ||
      baseBranch.split('/').some(p => !p || p.startsWith('.') || p.endsWith('.') || p.endsWith('.lock')) ||
      !valid(sonarProject, /^[\w-][\w.:-]{0,399}$/)) throw new Error('Invalid gate configuration');
  return { githubRepo, baseBranch, sonarProject };
}

export function sha(value: string) {
  if (typeof value !== 'string' || !/^[a-f0-9]{40}$/.test(value)) throw new Error('Invalid SHA');
  return value;
}

function files({ repo, job, patch }: Change) {
  const cwd = mkdtempSync(resolve('.afterhours-'));
  try {
    copyRepo(repo, cwd);
    const { changed, before, git } = apply(cwd, patch, job.allowedFiles ?? [job.module]);
    return changed.map(path => {
      const original = git(['rev-parse', `${before}:${path}`]).trim();
      const mode = git(['ls-files', '-s', '--', path]).split(' ')[0];
      if (!['100644', '100755'].includes(mode)) throw new Error('Expected regular file');
      return { original, path, mode, content: readFileSync(join(cwd, path), 'base64') };
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function client(repo: string) {
  const token = readFileSync(join(homedir(), '.config', 'afterhours', 'github-token'), 'utf8').trim();
  if (!token) throw new Error('Missing GitHub credentials');
  return async (path: string, method = 'GET', body?: object, optional = false) => {
    const response = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(30_000), body: JSON.stringify(body),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
    if (optional && response.status === 404) return null;
    if (!response.ok) throw new Error('GitHub request failed');
    return response.json();
  };
}

type Entry = { path: string; sha: string };
async function commit(api: ReturnType<typeof client>, base: string, changes: ReturnType<typeof files>, message: string) {
  const parent = sha((await api(`git/ref/heads/${base}`)).object.sha);
  const baseTree = sha((await api(`git/commits/${parent}`)).tree.sha);
  const entries: Entry[] = (await api(`git/trees/${baseTree}?recursive=1`)).tree;
  const tree = [];
  for (const { original, path, mode, content } of changes) {
    // Don't overwrite upstream edits or publish unrelated local modifications.
    if (entries.find(e => e.path === path)?.sha !== original) throw new Error('Base differs');
    const blob = await api('git/blobs', 'POST', { content, encoding: 'base64' });
    tree.push({ path, mode, type: 'blob', sha: sha(blob.sha) });
  }
  const result = await api('git/trees', 'POST', { base_tree: baseTree, tree });
  return sha((await api('git/commits', 'POST', { message, tree: sha(result.sha), parents: [parent] })).sha);
}

export async function publish({ githubRepo, baseBranch }: Config, change: Change): Promise<Pull> {
  const changes = files(change);
  const api = client(githubRepo);
  const name = change.job.exportName;
  const branch = `afterhours/${change.run.split('-')[1]}/${name}`;
  if (branch === baseBranch) throw new Error('Cannot update base');
  const ref = `heads/${branch}`;
  const existing = await api(`git/ref/${ref}`, 'GET', undefined, true);
  const head = encodeURIComponent(`${githubRepo.split('/')[0]}:${branch}`);
  const pulls = await api(`pulls?state=open&head=${head}&base=${baseBranch}`);
  if (!Array.isArray(pulls) || pulls.length > 1 || (pulls.length && !pulls[0])) throw new Error('Invalid pulls');
  const title = `${name}: autonomous agent fix for seeded demo bugs — human review required`;
  const revision = await commit(api, baseBranch, changes, title);
  if (existing) await api(`git/refs/${ref}`, 'PATCH', { sha: revision, force: true });
  else await api('git/refs', 'POST', { ref: `refs/${ref}`, sha: revision });
  const pull = pulls[0] ?? await api('pulls', 'POST', { head: branch, base: baseBranch, title,
    body: 'An autonomous agent made this change. The demo bugs are seeded. Human review is required.' });
  if (!Number.isSafeInteger(pull.number) || pull.number <= 0) throw new Error('Invalid PR');
  return { number: pull.number, sha: revision, url: `https://github.com/${githubRepo}/pull/${pull.number}` };
}
