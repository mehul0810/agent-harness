import { assertPortableRelativePath } from './path-safety.js';

// Preserve every original diagnostic. Group only by stable codes, never by free text.
const remedies = {
  missing: 'Restore the exact missing input or provide new independently verified evidence.',
  stale: 'Re-evaluate the affected contract. Preserve the previous evidence.',
  invalid: 'Reconcile the record with the original artifact and its identity.',
  failed: 'Investigate the failed check or budget and rerun after repair.',
  inconclusive: 'Collect missing measurements or a verified outcome.',
  blocked: 'Resolve the prerequisite before rerunning.',
  inspection: 'Inspect the original diagnostic before continuing.',
};

function classify(code) {
  switch (code) {
    case 'FILE_MISSING':
    case 'BEHAVIOR_TELEMETRY_MISSING': return 'missing';
    case 'BEHAVIOR_SOURCE_STALE':
    case 'BEHAVIOR_SCENARIO_STALE':
    case 'BEHAVIOR_EVIDENCE_STALE':
    case 'BEHAVIOR_EVIDENCE_EXPIRED': return 'stale';
    case 'BEHAVIOR_MEASUREMENT_UNVERIFIED': return 'inconclusive';
    case 'BEHAVIOR_RUN_NOT_SUCCESSFUL': return 'blocked';
    case 'BEHAVIOR_TELEMETRY_EXCEEDED':
    case 'ROUTE_BUDGET_EXCEEDED':
    case 'SKILL_BUDGET_EXCEEDED':
    case 'PHRASE_MISSING':
    case 'SCENARIO_PHRASE_MISSING': return 'failed';
    case 'UNSAFE_PATH': return 'blocked';
    default: return code.startsWith('BEHAVIOR_') ? 'invalid' : 'inspection';
  }
}

export function groupDiagnostics(diagnostics) {
  const groups = new Map();
  for (const [index, issue] of diagnostics.entries()) {
    if (typeof issue?.code !== 'string' || !/^[A-Z][A-Z0-9_]{0,95}$/.test(issue.code)) {
      throw new TypeError('Expected a stable diagnostic code.');
    }
    const state = issue.outcome === 'failed' ? 'failed' : classify(issue.code);
    const key = JSON.stringify([state, issue.code]);
    if (!groups.has(key)) groups.set(key, { state, code: issue.code, action: remedies[state], indices: [] });
    groups.get(key).indices.push(index);
  }
  return [...groups.values()];
}

export function baselineFiles(baseline) {
  return [...baseline.sourceFiles, ...baseline.scenario.files, ...baseline.scenario.fixtureFiles, baseline.evidence.runRecord];
}

// A direct dependency hit is a lower bound. No graph observation grants permission to skip tests.
export function impactPlan(config, changed) {
  const pending = new Set(changed);
  const hits = (files) => {
    const matched = files.map(file => assertPortableRelativePath(file, 'Configured file')).filter(file => changed.has(file));
    for (const file of matched) pending.delete(file);
    return matched;
  };
  const select = (items, paths) => items.flatMap(item => {
    const files = hits(paths(item));
    return files.length ? [{ name: item.name, files }] : [];
  });
  return {
    routes: select(config.routeBudgets, route => route.files),
    scenarios: select(config.scenarios, scenario => [scenario.file]),
    baselines: select(config.behaviorBaselines, baselineFiles),
    unmapped: [...pending],
    fullReviewRequired: pending.size > 0,
    publicationValidationRequired: true,
  };
}
