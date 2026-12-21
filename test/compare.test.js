import test from 'node:test';
import assert from 'node:assert/strict';
import { compareRuns } from '../src/index.js';

function fixture() {
  const run = (runId, retry_count) => ({ schemaVersion: 1, runId, scenario: 'task', result: 'succeeded', startedAt: '2026-09-08T00:00:00.000Z', durationMs: 60000, durationScope: 'full_task', checks: [{ name: 'quality', result: 'pass' }], metrics: { retry_count }, lineage: { workItemId: 'task-1', artifactPointer: 'sha256-input' }, measurement: { status: 'met', verifiedAt: '2026-09-08T00:01:00.000Z', summary: 'Verified.' } });
  return { schemaVersion: 1, baselineId: 'a', candidateId: 'b', requiredChecks: ['quality'], pairs: [{ split: 'held-out', baseline: run('a1', 1), candidate: run('b1', 3) }] };
}

test('reports held-out totals, retry regression, and unavailable telemetry without estimates', () => {
  const result = compareRuns(fixture());
  assert.equal(result.valid, true);
  assert.equal(result.splits['held-out'].qualityFloorMet, true);
  assert.deepEqual(result.splits['held-out'].metrics.retry_count, { status: 'available', baseline: 1, candidate: 3, delta: 2 });
  assert.deepEqual(result.splits['held-out'].metrics.input_tokens, { status: 'unavailable' });
  assert.equal(result.splits.train.qualityFloorMet, false);
});

test('full-task timings require a completed interval that contains verification', () => {
  const input = fixture();
  const start = Date.parse(input.pairs[0].baseline.startedAt);
  for (const variant of ['baseline', 'candidate']) input.pairs[0][variant].durationMs = 120000;
  const split = at => compareRuns(input, { now: start + at }).splits['held-out'];
  assert.equal(split(119999).qualityFloorMet, false);
  assert.equal(split(119999).metrics.durationMs.status, 'unavailable');
  assert.equal(split(120000).qualityFloorMet, true);
  assert.equal(split(120000).metrics.durationMs.status, 'available');
  assert.equal(split(120001).qualityFloorMet, true);
  input.pairs[0].candidate.measurement.verifiedAt = new Date(start + 120001).toISOString();
  assert.equal(split(120001).qualityFloorMet, false);
  assert.equal(split(120001).metrics.durationMs.status, 'unavailable');
  input.pairs[0].candidate.durationMs = Number.MAX_SAFE_INTEGER;
  assert.equal(split(120001).qualityFloorMet, false);
  assert.equal(split(120001).metrics.durationMs.status, 'unavailable');
});

test('a full-task interval permits verification at its start, but needs verification', () => {
  const input = fixture();
  input.pairs[0].candidate.measurement.verifiedAt = input.pairs[0].candidate.startedAt;
  const start = Date.parse(input.pairs[0].candidate.startedAt);
  let result = compareRuns(input, { now: start + 60000 });
  assert.equal(result.splits['held-out'].qualityFloorMet, true);
  assert.equal(result.splits['held-out'].metrics.durationMs.status, 'available');
  delete input.pairs[0].candidate.measurement;
  result = compareRuns(input, { now: start + 60000 });
  assert.equal(result.valid, true);
  assert.equal(result.splits['held-out'].qualityFloorMet, false);
  assert.equal(result.splits['held-out'].metrics.durationMs.status, 'unavailable');
});

test('a completed failed task with in-interval verification retains comparable duration', () => {
  const input = fixture();
  const failed = input.pairs[0].candidate;
  failed.result = 'failed';
  failed.checks[0].result = 'fail';
  failed.measurement.status = 'missed';
  const result = compareRuns(input, { now: Date.parse(failed.startedAt) + 60000 });
  assert.equal(result.valid, true);
  assert.equal(result.splits['held-out'].qualityFloorMet, false);
  assert.deepEqual(result.splits['held-out'].metrics.durationMs, { status: 'available', baseline: 60000, candidate: 60000, delta: 0 });
  delete failed.measurement;
  const unverified = compareRuns(input, { now: Date.parse(failed.startedAt) + 60000 });
  assert.equal(unverified.valid, true);
  assert.equal(unverified.splits['held-out'].qualityFloorMet, false);
  assert.equal(unverified.splits['held-out'].metrics.durationMs.status, 'unavailable');
  assert.deepEqual(unverified.splits['held-out'].metrics.retry_count, { status: 'available', baseline: 1, candidate: 3, delta: 2 });
  assert.equal(failed.durationMs, 60000);
});

test('quality regression cannot satisfy floor despite lower duration', () => {
  const input = fixture();
  input.pairs[0].candidate.durationMs = 1;
  input.pairs[0].candidate.measurement.status = 'missed';
  assert.equal(compareRuns(input).splits['held-out'].qualityFloorMet, false);
  input.pairs[0].candidate.checks = [{ name: 'other', result: 'pass' }];
  assert.equal(compareRuns(input).splits['held-out'].qualityFloorMet, false);
});

test('outcome transitions distinguish recovery, regression and unknown evidence', () => {
  const input = fixture();
  const pair = input.pairs[0];
  const transitions = () => compareRuns(input).splits['held-out'].transitions;
  assert.equal(transitions().retained, 1);
  pair.candidate.result = 'failed';
  pair.candidate.measurement.status = 'missed';
  assert.equal(transitions().regressed, 1);
  [pair.baseline, pair.candidate] = [pair.candidate, pair.baseline];
  assert.equal(transitions().recovered, 1);
  delete pair.baseline.measurement;
  assert.equal(transitions().unknown, 1);
  assert.equal(compareRuns(input).splits.train.transitions.unknown, 0);
});

test('quality floor uses the comparison clock for both verification timestamps', () => {
  const input = fixture();
  const verifiedAt = Date.parse(input.pairs[0].baseline.measurement.verifiedAt);
  assert.equal(compareRuns(input, { now: verifiedAt }).splits['held-out'].qualityFloorMet, true);
  for (const variant of ['baseline', 'candidate']) {
    const future = structuredClone(input);
    future.pairs[0][variant].measurement.verifiedAt = new Date(verifiedAt + 1).toISOString();
    future.pairs[0][variant].durationMs += 1;
    const result = compareRuns(future, { now: verifiedAt });
    assert.equal(result.valid, true);
    assert.equal(result.splits['held-out'].qualityFloorMet, false);
    assert.deepEqual(result.splits['held-out'].metrics.retry_count, { status: 'available', baseline: 1, candidate: 3, delta: 2 });
    assert.equal(compareRuns(future, { now: verifiedAt + 1 }).splits['held-out'].qualityFloorMet, true);
  }
  assert.equal(compareRuns(input, { now: verifiedAt - 1 }).splits['held-out'].qualityFloorMet, false);
  const farFuture = structuredClone(input);
  farFuture.pairs[0].candidate.measurement.verifiedAt = '9999-01-01T00:00:00.000Z';
  assert.equal(compareRuns(farFuture).splits['held-out'].qualityFloorMet, false);
});

test('rejects invalid comparison clocks and options', () => {
  for (const options of [null, [], { now: -1 }, { now: NaN }, { now: Infinity }, { now: 1.5 }, { now: '0' }, { other: 1 }]) {
    assert.equal(compareRuns(fixture(), options).valid, false);
  }
});

test('rejects mismatched artifacts, leakage, duplicate runs, bad telemetry and open payloads', () => {
  for (const mutate of [
    (x) => { x.pairs[0].candidate.lineage.artifactPointer = 'different'; },
    (x) => { const pair = structuredClone(x.pairs[0]); pair.split = 'train'; pair.baseline.runId = 'a2'; pair.candidate.runId = 'b2'; x.pairs.push(pair); },
    (x) => { x.pairs[0].candidate.runId = 'a1'; },
    (x) => { x.pairs[0].candidate.metrics.retry_count = -1; },
    (x) => { x.pairs[0].candidate.durationScope = 'partial'; },
    (x) => { x.prompt = 'not allowed'; },
    (x) => { x.pairs[0].baseline.measurement.metricNames = 1; },
    (x) => { x.requiredChecks = []; },
  ]) {
    const input = fixture(); mutate(input); assert.equal(compareRuns(input).valid, false);
  }
  for (const input of [null, [], {}, { pairs: [null] }]) assert.equal(compareRuns(input).valid, false);
});

test('rejects duplicate passing checks, conflicting checks, and cached input over total', () => {
  for (const result of ['pass', 'fail', 'error']) {
    const input = fixture();
    input.pairs[0].candidate.checks.push({ name: 'quality', result });
    assert.equal(compareRuns(input).valid, false);
  }
  const input = fixture();
  input.pairs[0].candidate.metrics = { input_tokens: 10, cached_input_tokens: 11 };
  assert.equal(compareRuns(input).valid, false);
  input.pairs[0].candidate.metrics.cached_input_tokens = 10;
  assert.equal(compareRuns(input).valid, true);
});

test('compares maximum context peaks, not summed peaks', () => {
  const input = fixture();
  const second = structuredClone(input.pairs[0]);
  second.baseline.runId = 'a2'; second.candidate.runId = 'b2';
  for (const variant of ['baseline', 'candidate']) second[variant].lineage.workItemId = 'task-2';
  input.pairs.push(second);
  input.pairs[0].baseline.metrics.context_tokens_peak = 100;
  input.pairs[0].candidate.metrics.context_tokens_peak = 80;
  second.baseline.metrics.context_tokens_peak = 20;
  second.candidate.metrics.context_tokens_peak = 90;
  assert.deepEqual(compareRuns(input).splits['held-out'].metrics.context_tokens_peak, { status: 'available', baseline: 100, candidate: 90, delta: -10 });
});

test('excludes elapsed timings unless every paired run is a full-task duration', () => {
  for (const scope of ['partial_observation_window', 'shared_batch_interval', undefined]) {
    const input = fixture();
    input.pairs[0].candidate.durationScope = scope;
    const result = compareRuns(input);
    assert.equal(result.valid, true);
    assert.deepEqual(result.splits['held-out'].metrics.durationMs, { status: 'unavailable' });
    assert.equal(result.splits['held-out'].qualityFloorMet, true);
  }
  const fullTask = fixture();
  assert.deepEqual(compareRuns(fullTask).splits['held-out'].metrics.durationMs, { status: 'available', baseline: 60000, candidate: 60000, delta: 0 });
});

test('separates quality from execution comparability and does not combine mixed conditions', () => {
  const input = fixture();
  const split = () => compareRuns(input).splits['held-out'];
  assert.equal(split().execution, 'unverified');
  input.pairs[0].execution = { baseline: 'a'.repeat(64), candidate: 'a'.repeat(64) };
  assert.equal(split().execution, 'matched-fingerprints');
  assert.equal(split().metrics.retry_count.status, 'available');
  input.pairs[0].execution.candidate = 'b'.repeat(64);
  assert.equal(split().execution, 'cross-condition');
  assert.equal(split().qualityFloorMet, true);
  assert.equal(split().metrics.retry_count.status, 'unavailable');
  input.pairs[0].execution.candidate = 'not a fingerprint';
  assert.equal(compareRuns(input).valid, false);
});

test('per-check comparison exposes offsetting regressions without scoring absent checks', () => {
  const input = fixture();
  input.requiredChecks.push('access', 'absent');
  const { baseline, candidate } = input.pairs[0];
  baseline.result = candidate.result = 'failed';
  baseline.checks.push({ name: 'access', result: 'fail' });
  candidate.checks[0].result = 'fail';
  candidate.checks.push({ name: 'access', result: 'pass' });
  const split = compareRuns(input).splits['held-out'];
  assert.equal(split.transitions.bothFailed, 1);
  assert.equal(split.byCheck[0].regressed, 1);
  assert.equal(split.byCheck[1].recovered, 1);
  assert.equal(split.byCheck[2].unknown, 1);
  assert.equal(split.qualityFloorMet, false);
});

test('compare command distinguishes a valid report from task success', async t => {
  const fs = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { executeCli } = await import('../src/index.js');
  const cwd = await fs.mkdtemp(join(tmpdir(), 'harness-compare-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const input = fixture();
  input.pairs[0].candidate.checks[0].result = 'fail';
  input.pairs[0].candidate.result = 'failed';
  await fs.writeFile(join(cwd, 'paired.json'), JSON.stringify(input));
  const report = await executeCli(['compare', '--file', 'paired.json'], { cwd });
  assert.equal(report.exitCode, 0);
  assert.equal(report.summary.splits['held-out'].qualityFloorMet, false);
  assert.equal(report.summary.splits['held-out'].byCheck[0].regressed, 1);
});

test('efficiency distinguishes full verified work from cheap incomplete work', () => {
  const data = fixture();
  const pair = data.pairs[0];
  pair.execution = { baseline: 'a'.repeat(64), candidate: 'a'.repeat(64) };
  const report = () => compareRuns(data).splits['held-out'].efficiency;
  assert.equal(report().reason, 'usage');
  pair.baseline.metrics = { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20, retry_count: 0 };
  pair.candidate.metrics = { input_tokens: 70, cached_input_tokens: 30, output_tokens: 10, retry_count: 1 };
  assert.deepEqual(report(), { status: 'available',
    baseline: { tokensPerVerifiedTask: 120, uncachedInput: 40, firstPassCount: 1 },
    candidate: { tokensPerVerifiedTask: 80, uncachedInput: 40, firstPassCount: 0 } });
  delete pair.candidate.metrics.retry_count;
  assert.equal(report().baseline.firstPassCount, null);
  pair.candidate.metrics.input_tokens = Number.MAX_SAFE_INTEGER;
  assert.equal(report().reason, 'overflow');
  pair.candidate.metrics.input_tokens = 70;
  data.requiredChecks.push('held-out render');
  assert.equal(report().reason, 'quality');
  for (const run of [pair.baseline, pair.candidate]) run.checks.push({ name: 'held-out render', result: 'pass' });
  pair.candidate.checks[1].result = 'fail';
  pair.candidate.result = 'failed';
  assert.equal(report().reason, 'quality');
  pair.candidate.checks[1].result = 'pass';
  pair.candidate.result = 'succeeded';
  pair.candidate.durationScope = 'partial_observation_window';
  assert.equal(report().reason, 'full-task');
  delete pair.execution;
  assert.equal(report().reason, 'execution');
});

test('recovery is a subset, not additive usage or a substitute for missing telemetry', () => {
  const data = fixture();
  const metrics = data.pairs[0].candidate.metrics;
  Object.assign(metrics, { input_tokens: 10, output_tokens: 5, recovery_tokens: 15 });
  assert.equal(compareRuns(data).valid, true);
  metrics.recovery_tokens++;
  assert.equal(compareRuns(data).valid, false);
  delete metrics.input_tokens;
  assert.equal(compareRuns(data).valid, true);
  assert.equal(compareRuns(data).splits['held-out'].efficiency.status, 'unavailable');
});
