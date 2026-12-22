import { pathToFileURL } from 'node:url';
import type { Outcome, ProbeInput } from './index.ts';

export async function invoke(payload: string): Promise<Outcome> {
  let harnessError = true;
  try {
    const { modulePath, exportName, args }: Pick<ProbeInput, 'modulePath' | 'exportName' | 'args'> = JSON.parse(payload);
    const exports = await import(pathToFileURL(modulePath).href);
    const fn = exports[exportName];
    if (typeof fn !== 'function') throw new TypeError(`Not a function: ${exportName}`);
    harnessError = false;
    const value = await fn(...args);
    const json = JSON.stringify(value);
    if (json === undefined) throw new TypeError('Expected a JSON result');
    return { actual: JSON.parse(json), error: null };
  } catch (error) {
    return { actual: null, error: String(error), harnessError };
  }
}

if (import.meta.main) {
  const result = await invoke(process.argv[2]);
  if (process.send) process.send(result);
  else console.log(JSON.stringify(result));
}
