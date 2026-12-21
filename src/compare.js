import { validateRunRecordObject } from './contracts.js';
import { RUN_COUNTERS as METRICS } from './constants.js';
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value);
const fingerprint = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);

// This reports observations, not statistical significance or permission to roll out.
export function compareRuns(input, options = {}) {
  const diagnostics = [];
  const reject = (path, message) => diagnostics.push({ path, message });
  if (!object(options) || Object.keys(options).some((key) => key !== 'now')) {
    return { valid: false, diagnostics: [{ path: '$options', message: 'Expected an options object containing only now.' }] };
  }
  const now = options.now === undefined ? Date.now() : options.now;
  if (!Number.isSafeInteger(now) || now < 0) reject('$options.now', 'Expected a non-negative epoch-millisecond integer.');
  const closed = (value, keys, path) => {
    if (!object(value)) { reject(path, 'Expected an object.'); return false; }
    for (const key of Object.keys(value)) if (!keys.includes(key)) reject(path, 'Unknown field.');
    return true;
  };
  if (!closed(input, ['schemaVersion', 'baselineId', 'candidateId', 'requiredChecks', 'pairs'], '$')) return { valid: false, diagnostics };
  if (input.schemaVersion !== 1) reject('$.schemaVersion', 'Expected 1.');
  for (const key of ['baselineId', 'candidateId']) if (!id(input[key])) reject(`$.${key}`, 'Expected an opaque portable identifier.');
  if (input.baselineId === input.candidateId) reject('$.candidateId', 'Variants must differ.');
  if (!Array.isArray(input.requiredChecks) || !input.requiredChecks.length || input.requiredChecks.some((name) => typeof name !== 'string' || !name.trim()) || new Set(input.requiredChecks).size !== input.requiredChecks.length) reject('$.requiredChecks', 'Expected distinct non-empty quality check names.');
  if (!Array.isArray(input.pairs) || !input.pairs.length) reject('$.pairs', 'Expected non-empty paired runs.');
  const identities = new Set();
  const runs = new Set();
  for (const [index, pair] of (Array.isArray(input.pairs) ? input.pairs : []).entries()) {
    const path = `$.pairs[${index}]`;
    if (!closed(pair, ['split', 'baseline', 'candidate', 'execution'], path)) continue;
    if (!['train', 'held-out'].includes(pair.split)) reject(`${path}.split`, 'Expected train or held-out.');
    if (pair.execution !== undefined && closed(pair.execution, ['baseline', 'candidate'], `${path}.execution`)) {
      for (const variant of ['baseline', 'candidate']) {
        if (!fingerprint(pair.execution[variant])) reject(`${path}.execution.${variant}`, 'Expected an opaque execution manifest SHA-256.');
      }
    }
    let validRuns = true;
    for (const variant of ['baseline', 'candidate']) {
      const run = pair[variant];
      let result;
      try { result = validateRunRecordObject(run); } catch { result = { valid: false }; }
      if (!result.valid) { reject(`${path}.${variant}`, 'Invalid run record.'); validRuns = false; continue; }
      if (runs.has(run.runId)) reject(`${path}.${variant}.runId`, 'Run cannot be reused.');
      runs.add(run.runId);
      for (const metric of METRICS) if (run.metrics[metric] !== undefined && (run.metrics[metric] < 0 || !Number.isInteger(run.metrics[metric]))) reject(`${path}.${variant}.metrics.${metric}`, 'Expected a non-negative integer count.');
      if (run.metrics.cached_input_tokens !== undefined && run.metrics.input_tokens !== undefined && run.metrics.cached_input_tokens > run.metrics.input_tokens) reject(`${path}.${variant}.metrics.cached_input_tokens`, 'Cached input cannot exceed total input tokens.');
      if (!run.lineage?.workItemId || !run.lineage?.artifactPointer) reject(`${path}.${variant}.lineage`, 'Task and artifact identity are required.');
    }
    if (!validRuns) continue;
    const a = pair.baseline;
    const b = pair.candidate;
    if (a.scenario !== b.scenario || a.lineage?.workItemId !== b.lineage?.workItemId || a.lineage?.artifactPointer !== b.lineage?.artifactPointer) reject(path, 'Paired task, artifact, and scenario identities must match.');
    const identity = JSON.stringify([a.scenario, a.lineage?.workItemId, a.lineage?.artifactPointer]);
    if (identities.has(identity)) reject(path, 'Task/artifact identity must be unique across all splits.');
    identities.add(identity);
  }
  if (diagnostics.length) return { valid: false, diagnostics };
  const completedFullTask = (run) => {
    const started = Date.parse(run.startedAt);
    const verified = Date.parse(run.measurement?.verifiedAt);
    const end = started + run.durationMs;
    return Number.isSafeInteger(started) && Number.isSafeInteger(verified) &&
      Number.isSafeInteger(run.durationMs) && Number.isSafeInteger(end) &&
      started <= verified && verified <= end && end <= now;
  };
  const quality = (run) => run.result === 'succeeded' && run.measurement?.status === 'met' && Date.parse(run.measurement.verifiedAt) <= now && (run.durationScope !== 'full_task' || completedFullTask(run)) && run.checks.every((check) => check.result === 'pass') && input.requiredChecks.every((name) => run.checks.filter((check) => check.name === name && check.result === 'pass').length === 1);
  const outcome = (run) => {
    if (quality(run)) return 'pass';
    const verified = Number.isFinite(Date.parse(run.measurement?.verifiedAt)) &&
      Date.parse(run.measurement.verifiedAt) <= now &&
      (run.durationScope !== 'full_task' || completedFullTask(run));
    if (verified && (run.result === 'failed' || run.measurement?.status === 'missed' ||
      run.checks.some(check => ['fail', 'error'].includes(check.result)))) return 'fail';
    return 'unknown';
  };
  const splits = {};
  for (const split of ['train', 'held-out']) {
    const pairs = input.pairs.filter((pair) => pair.split === split);
    const execution = pairs.some(pair => pair.execution && pair.execution.baseline !== pair.execution.candidate)
      ? 'cross-condition'
      : pairs.length && pairs.every(pair => pair.execution) ? 'matched-fingerprints' : 'unverified';
    const metrics = {};
    for (const metric of ['durationMs', ...METRICS]) {
      const read = (run) => {
        if (metric !== 'durationMs') return run.metrics[metric];
        return run.durationScope === 'full_task' && completedFullTask(run) ? run.durationMs : undefined;
      };
      if (execution === 'cross-condition' || !pairs.length || pairs.some((pair) => read(pair.baseline) === undefined || read(pair.candidate) === undefined)) {
        metrics[metric] = { status: 'unavailable' };
        continue;
      }
      const aggregate = (variant) => pairs.reduce((value, pair) => metric === 'context_tokens_peak' ? Math.max(value, read(pair[variant])) : value + read(pair[variant]), 0);
      const baseline = aggregate('baseline');
      const candidate = aggregate('candidate');
      metrics[metric] = Number.isSafeInteger(baseline) && Number.isSafeInteger(candidate)
        ? { status: 'available', baseline, candidate, delta: candidate - baseline }
        : { status: 'unavailable' };
    }
    const transitions = emptyTransitions();
    // Use indices so reports need not reproduce task descriptions or check text.
    const byCheck = input.requiredChecks.map((_, index) => ({ index, ...emptyTransitions() }));
    for (const pair of pairs) {
      const a = outcome(pair.baseline), b = outcome(pair.candidate);
      transitions[transition(a, b)]++;
      const checkStates = (run, state) => {
        const states = new Map();
        if (state !== 'unknown') {
          for (const check of run.checks) {
            states.set(check.name, states.has(check.name) ? 'unknown' : check.result === 'pass' ? 'pass' : 'fail');
          }
        }
        return states;
      };
      const before = checkStates(pair.baseline, a);
      const after = checkStates(pair.candidate, b);
      for (const row of byCheck) {
        const name = input.requiredChecks[row.index];
        row[transition(before.get(name), after.get(name))]++;
      }
    }
    const qualityFloorMet = pairs.length > 0 && pairs.every(pair => quality(pair.baseline) && quality(pair.candidate));
    const efficiency = verifiedEfficiency(pairs, metrics, execution, qualityFloorMet);
    splits[split] = { pairs: pairs.length, qualityFloorMet, execution, metrics, transitions, byCheck, efficiency };
  }
  return { valid: true, diagnostics, baselineId: input.baselineId, candidateId: input.candidateId, splits };
}

function emptyTransitions() {
  return { retained: 0, regressed: 0, recovered: 0, bothFailed: 0, unknown: 0 };
}

function transition(a, b) {
  if (!a || !b || a === 'unknown' || b === 'unknown') return 'unknown';
  return a === 'pass' ? (b === 'pass' ? 'retained' : 'regressed')
    : (b === 'pass' ? 'recovered' : 'bothFailed');
}

// Raw counters remain diagnostic even when the pair cannot support a comparison.
function verifiedEfficiency(pairs, metrics, execution, qualityFloorMet) {
  const unavailable = reason => ({ status: 'unavailable', reason });
  if (execution !== 'matched-fingerprints') return unavailable('execution');
  if (!qualityFloorMet) return unavailable('quality');
  if (metrics.durationMs.status !== 'available') return unavailable('full-task');
  const { input_tokens: input, cached_input_tokens: cached, output_tokens: output } = metrics;
  if ([input, cached, output].some(metric => metric.status !== 'available')) return unavailable('usage');

  const summary = side => {
    const total = input[side] + output[side];
    const firstPass = pairs.filter(pair => pair[side].metrics.retry_count === 0).length;
    return {
      tokensPerVerifiedTask: total / pairs.length,
      uncachedInput: input[side] - cached[side],
      firstPassCount: metrics.retry_count.status === 'available' ? firstPass : null,
    };
  };
  if (![input.baseline + output.baseline, input.candidate + output.candidate].every(Number.isSafeInteger)) {
    return unavailable('overflow');
  }
  return { status: 'available', baseline: summary('baseline'), candidate: summary('candidate') };
}
