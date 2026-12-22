import { fork } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export interface ProbeInput {
  modulePath: string;
  exportName: string;
  args: Json[];
  expected: Json;
  zones: readonly string[];
  timeoutMs?: number;
  cwd?: string;
}

export interface Outcome {
  harnessError?: boolean;
  actual: Json;
  error: string | null;
}

export interface ProbeResult extends Outcome {
  zone: string;
  args: Json[];
  expected: Json;
  pass: boolean;
  reproduction: string;
}

const worker = fileURLToPath(new URL('./worker.ts', import.meta.url));

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function evaluate(zone: string, payload: string, timeoutMs: number, cwd?: string): Promise<Outcome> {
  return new Promise((done) => {
    const child = fork(worker, [payload], {
      env: { ...process.env, TZ: zone },
      cwd,
      execArgv: [],
      stdio: 'ignore',
    });
    const timer = setTimeout(() => {
      done({ actual: null, error: `Timed out after ${timeoutMs} ms` });
      child.kill('SIGKILL');
    }, timeoutMs);
    child.once('message', (result: Outcome) => {
      clearTimeout(timer);
      done(result);
      child.kill('SIGKILL');
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      done({ actual: null, error: error.message, harnessError: true });
    });
    // Exit may precede delivery of the last IPC message. Wait for channel closure.
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      done({ actual: null, error: `Worker exited without a result (${signal ?? code})` });
    });
  });
}

export async function probe(input: ProbeInput): Promise<ProbeResult[]> {
  const { modulePath, exportName, args, expected, zones, timeoutMs = 5000 } = input;
  const payload = JSON.stringify({ modulePath: resolve(modulePath), exportName, args });
  const results: ProbeResult[] = [];
  // Bound simultaneous processes, but isolate even module-level timezone state.
  const pending = zones.entries();
  async function consume() {
    for (const [index, zone] of pending) {
      const outcome = await evaluate(zone, payload, timeoutMs, input.cwd);
      results[index] = {
        zone, args, expected, ...outcome,
        pass: outcome.error === null && isDeepStrictEqual(outcome.actual, expected),
        reproduction: `TZ=${quote(zone)} node ${quote(worker)} ${quote(payload)}`,
      };
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, zones.length) }, consume));
  return results;
}
