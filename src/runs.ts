import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';

// Run artifacts are direct children, never links (including dangling ones).
export function runPath(base: string, name: string) {
  if (!/^[A-Za-z0-9_%][A-Za-z0-9._%-]*$/.test(name)) throw new Error('Invalid run path');
  const path = resolve(base, basename(name));
  if (realpathSync(base) !== base || !path.startsWith(base + sep) ||
      lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('Invalid run path');
  }
  return path;
}

export function openRun(root: string, create: boolean) {
  const base = resolve(root);
  if (create) mkdirSync(base, { recursive: true });
  const id: unknown = create ? `${Date.now()}-${randomUUID()}` :
    JSON.parse(readFileSync(runPath(base, 'latest.json'), 'utf8'));
  if (typeof id !== 'string' || !/^\d{1,16}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) {
    throw new Error('Invalid run id');
  }
  const dir = runPath(base, basename(id));
  if (create) mkdirSync(dir);
  return { base, id, dir };
}

export function writeArtifact(base: string, name: string, content: string) {
  const path = runPath(base, name);
  const temp = resolve(base, `${randomUUID()}.tmp`);
  if (!temp.startsWith(base + sep)) throw new Error('Invalid temporary path');
  writeFileSync(temp, content, { flag: 'wx' });
  if (!path.startsWith(base + sep)) throw new Error('Invalid artifact path');
  renameSync(temp, path);
  return path;
}
