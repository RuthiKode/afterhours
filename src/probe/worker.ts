import { pathToFileURL } from 'node:url';
import type { Outcome, ProbeInput } from './index.ts';

async function invoke(): Promise<Outcome> {
  try {
    const { modulePath, exportName, args }: Pick<ProbeInput, 'modulePath' | 'exportName' | 'args'> = JSON.parse(process.argv[2]);
    const exports = await import(pathToFileURL(modulePath).href);
    const fn = exports[exportName];
    if (typeof fn !== 'function') throw new TypeError(`Not a function: ${exportName}`);
    const value = await fn(...args);
    const json = JSON.stringify(value);
    if (json === undefined) throw new TypeError('Expected a JSON result');
    return { actual: JSON.parse(json), error: null };
  } catch (error) {
    return { actual: null, error: String(error) };
  }
}

const result = await invoke();
if (process.send) process.send(result);
else console.log(JSON.stringify(result));
