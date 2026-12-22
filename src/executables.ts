import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Never search PATH or the target's node_modules/.bin from a scratch directory.
function executable(name: string, directories: string[]) {
  for (const directory of directories) {
    try {
      const file = realpathSync(join(directory, name));
      const stat = statSync(file);
      if (!stat.isFile() || (stat.mode & 0o022) !== 0) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // Try the next trusted installation directory.
    }
  }
  throw new Error(`No trusted executable for ${name}`);
}

const system = ['/usr/bin', '/usr/local/bin', '/bin'];
export const gitPath = executable('git', system);
export const npmCli = executable('npm', [dirname(process.execPath), ...system]);
