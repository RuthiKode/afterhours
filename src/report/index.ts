import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { openRun, runPath, writeArtifact } from '../runs.ts';
import { fileURLToPath } from 'node:url';
import type { Attempt, Job } from '../night/repair.ts';
import { coordinates } from './zones.ts';
import { style, land } from './theme.ts';

type Decision = {
  job: Job; decision: string; cycle?: number; failures: { zone: string }[];
  before?: string[]; after?: string[]; attempts: Attempt[]; recheck?: Attempt;
};
type Event = { event: string; timestamp: string; cycle?: number; mode?: string; pid?: number;
  wake?: string; exportName?: string; pending?: number; size?: number; ms?: number };
const escape = (s: unknown) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const read = (path: string) => readFileSync(path, 'utf8');
const name = ({ job }: Decision) => escape([job.module, job.exportName].filter(Boolean).join(' / '));
const list = (zones: Set<string>) => `${zones.size} · ${[...zones].sort((a, b) => a.localeCompare(b)).map(escape).join(', ') || 'none'}`;

function tokens(attempt: Attempt) {
  type Counts = { tokens?: number; total_tokens?: number; input_tokens?: number; output_tokens?: number };
  const usage = attempt.usage as (Counts & { turn?: Counts }) | undefined;
  const counts = usage?.turn ?? usage;
  if (!counts) return;
  return counts.total_tokens ?? counts.tokens ?? (counts.input_tokens !== undefined && counts.output_tokens !== undefined
    ? counts.input_tokens + counts.output_tokens : undefined);
}

function results(d: Decision) {
  const before = new Set(d.failures.map(f => f.zone));
  const checked = d.decision === 'pass' || d.decision === 'accept';
  const examples = (d.recheck ?? d.attempts.at(-1))?.verdict?.counterexamples ?? [];
  const after = new Set(examples.flatMap(e => 'zone' in e ? [e.zone] : []));
  const measured = checked || after.size > 0;
  const probed = !['needs-human', 'harness-error'].includes(d.decision);
  const coverage = probed ? d.before ?? d.job.cases.flatMap(c => c.zones ?? d.job.zones ?? []) : [];
  return { before, after, measured, probed, coverage };
}

function gateDetails({ gate, pull }: Attempt) {
  if (!gate) return '';
  const pr = pull ? `${escape(pull.url)} · ${escape(pull.sha)}` : 'No PR recorded';
  return `<p>${pr} · SonarQube ${escape(gate.status)} · issues: ${escape(gate.issueCount ?? 'unknown')}</p>`;
}

function details(d: Decision) {
  const { before, after, measured, probed } = results(d);
  const attempts = [...d.attempts, ...d.recheck ? [d.recheck] : []].map((a, i) => {
    const reason = a.error ?? a.gate?.feedback ?? a.verdict?.counterexamples;
    const label = d.recheck ? 'Re-verification' : `Attempt ${i + 1}`;
    return `<details><summary>${label} · ${escape(a.gate?.decision ?? a.verdict?.decision ?? 'unverified')}</summary>${gateDetails(a)}
      <pre>${escape(a.patch || 'No diff recorded')}</pre>${reason?.length ?
        `<h4>Counterexamples / errors</h4><pre>${escape(JSON.stringify(reason, null, 2))}</pre>` : ''}</details>`;
  }).join('');
  return `<details><summary>${name(d)} <b>${escape(d.decision)}</b> · cycle ${escape(d.cycle ?? 1)}</summary>
    <p>Failing before: ${probed ? list(before) : 'not measured'}</p>
    <p>Failing after: ${measured ? list(after) : 'not verified'}</p>${attempts || 'No repair recorded'}</details>`;
}

type Status = 'fail' | 'pass' | 'unknown';
function map(decisions: Decision[]) {
  const points = new Map<string, [Status, Status]>();
  function mark(zone: string, side: 0 | 1, value: Status) {
    const pair = points.get(zone) ?? ['unknown', 'unknown'];
    if (pair[side] !== 'fail') pair[side] = value;
    points.set(zone, pair);
  }
  for (const d of decisions) {
    const { before, after, measured, probed, coverage } = results(d);
    if (!probed) continue;
    for (const z of coverage) mark(z, 0, 'pass');
    for (const z of before) mark(z, 0, 'fail');
    if (measured) {
      if (d.decision === 'accept' || d.decision === 'pass') {
        for (const z of d.after ?? [...coverage, ...before]) mark(z, 1, 'pass');
      }
      for (const z of after) mark(z, 1, 'fail');
    }
  }
  if (!points.size) return '<p>No zone observations recorded.</p>';
  const missing: string[] = [];
  const dots = [...points].map(([zone, [before, after]]) => {
    const position = coordinates.get(zone);
    const title = escape(`${zone} · ${before} → ${after}`);
    if (!position) { missing.push(title); return ''; }
    const [lat, lon] = position;
    return `<circle cx="${180 + lon}" cy="${90 - lat}" r="1.12" class="b-${before} a-${after}"><title>${title}</title></circle>`;
  }).join('');
  return `<input type="radio" name="side" id="before" checked><label for="before">Before</label>
    <input type="radio" name="side" id="after"><label for="after">After</label>
    <svg viewBox="0 0 360 180" role="img" aria-label="Zone observations">${land}${dots}</svg>
    <small><strong>● Failed</strong>　<b>● Passed</b>　● Unknown · Recorded checks only; any failure wins.</small>
    ${missing.length ? `<p>Unmapped: ${missing.join(', ')}</p>` : ''}`;
}

function timeline(events: Event[]) {
  return events.filter(e => !e.event.startsWith('workflow.')).map(e => {
    const text = [e.timestamp, e.event, e.cycle && `cycle ${e.cycle}`, e.mode, e.pid && `PID ${e.pid}`,
      e.wake && `until ${e.wake}`, e.exportName, e.ms && `${e.ms} ms`].filter(Boolean).join(' · ');
    return `<li>${escape(text)}</li>`;
  }).join('') || '<li>No events recorded</li>';
}

export function report(root = 'runs') {
  const { id, dir } = openRun(root, false);
  const path = runPath(dir, 'events.jsonl');
  const events: Event[] = [];
  for (const line of existsSync(path) ? read(path).split('\n') : []) {
    if (!line) continue;
    try { events.push(JSON.parse(line)); } catch { /* Interrupted JSONL append. */ }
  }
  const files = readdirSync(dir).filter(f => /^(?:\d+-)?\d+\.json$/.test(f));
  const history: Decision[] = files.map(f => JSON.parse(read(runPath(dir, f))))
    .sort((a, b) => (a.cycle ?? 1) - (b.cycle ?? 1));
  const full = events.findLast(e => e.event === 'cycle' && e.mode === 'full');
  const latest = new Map<string, Decision>();
  for (const d of history) {
    if ((d.cycle ?? 1) >= (full?.cycle ?? 1)) latest.set(JSON.stringify([d.job.module, d.job.exportName]), d);
  }
  const current = [...latest.values()];
  const human = current.filter(d => !['accept', 'pass'].includes(d.decision));
  const accepted = current.filter(d => d.decision === 'accept').length;
  const usage = history.flatMap(d => d.attempts.map(tokens));
  const known = usage.filter(n => typeof n === 'number');
  const total = known.reduce((sum, n) => sum + n, 0);
  const count = known.length === usage.length ? String(total) : known.length ? `${total}+ (partial)` : 'unknown';
  const end = events.findLast(e => e.event === 'complete');
  const status = !end ? 'Unfinished' : end.pending ? `Deadline reached · ${end.pending} pending` : 'Complete';
  const metrics = [[current.length, 'functions'], [accepted, 'accepted'], [human.length, 'need review'], [count, 'Tirion tokens']];
  const summary = `${status} · ${metrics.map(m => m.join(' ')).join(' · ')}`;
  const styleHash = createHash('sha256').update(style).digest('base64');
  const out = writeArtifact(dir, 'report.html', `<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'sha256-${styleHash}'">
    <title>Afterhours · Morning report</title><style>${style}</style><body>
    <header>AFTERHOURS / ${escape(status)}</header><h1>Morning report</h1><small>${escape(id)}</small>
    <main>${metrics.map(([n, label]) => `<div><b>${escape(n)}</b>${label}</div>`).join('')}</main>
    <small>Latest decisions since the last full queue · Tokens from recorded attempts across all cycles.</small>
    <section><h2>Zone checks</h2>${map(current)}</section>
    <section><h2>Needs a human</h2>${human.map(d => `<p>${name(d)} · ${escape(d.decision)}</p>`).join('') || 'No open decisions recorded.'}</section>
    <section><h2>Function history</h2>${history.map(details).join('') || 'No decisions recorded.'}</section>
    <section><h2>Timeline</h2><ol>${timeline(events)}</ol></section></body></html>`);
  console.log(`${summary}\n${out}`);
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) report();
