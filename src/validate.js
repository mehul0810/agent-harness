import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { EXIT_CODES } from './constants.js';
import { validateConfigObject, validateRunRecordObject } from './contracts.js';
import { diagnostic, failureResult, HarnessError } from './errors.js';
import { baselineFiles, groupDiagnostics, impactPlan } from './diagnostics.js';
import { assertPortableRelativePath, resolveCliPath, resolveProjectFile, resolveProjectRoot } from './path-safety.js';
import { FILE_LIMITS, readRegularFile } from './bounded-read.js';

export const PROJECT_CONTENT_TOTAL_LIMIT = 32 * 1024 * 1024;

export function countWords(text) {
  const trimmed = text.trim();
  return trimmed === '' ? 0 : trimmed.split(/\s+/u).length;
}

function snapshotWords(snapshot) {
  return snapshot.words ??= countWords(snapshot.text);
}

export async function readJsonFile(filePath, label) {
  const limit = label === 'Configuration' ? FILE_LIMITS.configuration : FILE_LIMITS.runRecord;
  const bytes = await readRegularFile(filePath, limit, label);

  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new HarnessError(`${label} is not valid JSON.`, { code: 'JSON_INVALID', path: filePath });
  }
}

function projectReferences(config) {
  const references = new Set(config.requiredFiles);
  config.requiredPhrases.forEach((rule) => references.add(rule.file));
  config.skillBudgets?.files.forEach((file) => references.add(file));
  config.routeBudgets.forEach((route) => route.files.forEach((file) => references.add(file)));
  config.scenarios.forEach((scenario) => references.add(scenario.file));
  config.behaviorBaselines.forEach((baseline) => {
    baselineFiles(baseline).forEach(file => references.add(file));
  });
  return references;
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

async function digestFiles(files, configuredPaths, contentBytes) {
  const hash = createHash('sha256');
  for (const configuredPath of [...configuredPaths].sort()) {
    const file = files.get(configuredPath);
    if (!file?.exists || !file.isFile) return null;
    const bytes = contentBytes.get(file.path) ?? await readRegularFile(file.path, FILE_LIMITS.projectFile, 'Configured file');
    hash.update(configuredPath);
    hash.update('\0');
    hash.update(String(bytes.length));
    hash.update('\0');
    hash.update(bytes);
    hash.update('\0');
  }
  return hash.digest('hex');
}

async function digestScenario(files, scenario, contentBytes) {
  const hash = createHash('sha256');
  hash.update(scenario.sha256Scope);
  hash.update('\0');
  hash.update(scenario.id);
  hash.update('\0');
  for (const [kind, configuredPaths] of [['scenario', scenario.files], ['fixture', scenario.fixtureFiles]]) {
    hash.update(kind);
    hash.update('\0');
    for (const configuredPath of [...configuredPaths].sort()) {
      const file = files.get(configuredPath);
      if (!file?.exists || !file.isFile) return null;
      const bytes = contentBytes.get(file.path) ?? await readRegularFile(file.path, FILE_LIMITS.projectFile, 'Configured file');
      hash.update(configuredPath);
      hash.update('\0');
      hash.update(String(bytes.length));
      hash.update('\0');
      hash.update(bytes);
      hash.update('\0');
    }
  }
  return hash.digest('hex');
}

async function validateBehaviorBaseline(baseline, files, diagnostics, now, contentBytes) {
  const sourceDigest = await digestFiles(files, baseline.sourceFiles, contentBytes);
  const scenarioDigest = await digestScenario(files, baseline.scenario, contentBytes);
  if (sourceDigest !== null && sourceDigest !== baseline.sourceSha256) {
    diagnostics.push(diagnostic('BEHAVIOR_SOURCE_STALE', `Behavior baseline ${JSON.stringify(baseline.name)} no longer matches its source files.`, { baseline: baseline.name }));
  }
  if (scenarioDigest !== null && scenarioDigest !== baseline.scenario.sha256) {
    diagnostics.push(diagnostic('BEHAVIOR_SCENARIO_STALE', `Behavior baseline ${JSON.stringify(baseline.name)} no longer matches its scenario or fixture files.`, { baseline: baseline.name }));
  }
  if (baseline.evidence.testedSourceSha256 !== baseline.sourceSha256 || baseline.evidence.testedScenarioSha256 !== baseline.scenario.sha256) {
    diagnostics.push(diagnostic('BEHAVIOR_EVIDENCE_STALE', `Behavior evidence for ${JSON.stringify(baseline.name)} was produced for different source or scenario content.`, { baseline: baseline.name }));
  }

  const runFile = files.get(baseline.evidence.runRecord);
  if (!runFile?.exists || !runFile.isFile) return;
  let runBytes;
  let run;
  try {
    runBytes = await readRegularFile(runFile.path, FILE_LIMITS.runRecord, 'Run record');
    run = JSON.parse(runBytes.toString('utf8'));
  } catch {
    diagnostics.push(diagnostic('BEHAVIOR_RUN_INVALID', `Behavior evidence for ${JSON.stringify(baseline.name)} is unreadable or not valid JSON.`, {
      path: baseline.evidence.runRecord,
      baseline: baseline.name,
    }));
    return;
  }
  if (sha256(runBytes) !== baseline.evidence.runRecordSha256) {
    diagnostics.push(diagnostic('BEHAVIOR_RUN_DIGEST_MISMATCH', `Behavior run record for ${JSON.stringify(baseline.name)} changed after approval.`, { path: baseline.evidence.runRecord, baseline: baseline.name }));
  }
  const contract = validateRunRecordObject(run);
  for (const item of contract.diagnostics) {
    diagnostics.push(diagnostic('BEHAVIOR_RUN_CONTRACT_INVALID', `${baseline.name}: ${item.message}`, { path: baseline.evidence.runRecord, baseline: baseline.name, contractPath: item.path }));
  }
  if (!contract.valid) return;

  checkRunRequirements(baseline, run, diagnostics, now);
  return run;
}

// Consumers may preflight a sanitized adapter result before binding it to approved bytes.
// Never substitute this for the source, scenario and run digests checked by validateProject.
export function assessRunRequirements(baseline, run, { now = Date.now() } = {}) {
  const config = validateConfigObject({ schemaVersion: 1, projectRoot: '.', behaviorBaselines: [baseline] });
  const record = validateRunRecordObject(run);
  const diagnostics = [...config.diagnostics, ...record.diagnostics];
  if (!Number.isSafeInteger(now) || now < 0) diagnostics.push(diagnostic('INVALID_CLOCK', 'Invalid measurement clock.'));
  if (!diagnostics.length) checkRunRequirements(config.value.behaviorBaselines[0], run, diagnostics, now);
  return { meetsRequirements: diagnostics.length === 0, admission: 'not-performed', diagnostics };
}

function checkRunRequirements(baseline, run, diagnostics, now) {
  if (['met', 'missed', 'inconclusive'].includes(run.measurement?.status) && Date.parse(run.measurement.verifiedAt) > now) {
    diagnostics.push(diagnostic('BEHAVIOR_VERIFICATION_FUTURE', `Behavior run for ${JSON.stringify(baseline.name)} is verified in the future.`, { path: baseline.evidence.runRecord, baseline: baseline.name }));
  }

  const fileRunId = path.basename(baseline.evidence.runRecord, path.extname(baseline.evidence.runRecord));
  if (run.runId !== fileRunId) diagnostics.push(diagnostic('BEHAVIOR_RUN_ID_MISMATCH', `Run ID must match evidence filename ${JSON.stringify(fileRunId)}.`, { path: baseline.evidence.runRecord, baseline: baseline.name }));
  if (run.scenario !== baseline.scenario.id) diagnostics.push(diagnostic('BEHAVIOR_RUN_SCENARIO_MISMATCH', `Behavior run for ${JSON.stringify(baseline.name)} used a different scenario.`, { path: baseline.evidence.runRecord, baseline: baseline.name }));
  if (run.result !== 'succeeded') diagnostics.push(diagnostic('BEHAVIOR_RUN_NOT_SUCCESSFUL', `Behavior run for ${JSON.stringify(baseline.name)} did not succeed.`, { path: baseline.evidence.runRecord, baseline: baseline.name }));

  const expectedChecks = [...baseline.requiredChecks].sort();
  const actualChecks = run.checks.map((check) => check.name).sort();
  if (JSON.stringify(actualChecks) !== JSON.stringify(expectedChecks) || run.checks.some((check) => check.result !== 'pass')) {
    diagnostics.push(diagnostic('BEHAVIOR_CHECK_SET_INVALID', `Behavior run for ${JSON.stringify(baseline.name)} must contain exactly the required passing checks.`, { path: baseline.evidence.runRecord, baseline: baseline.name }));
  }
  if (run.metrics.checks_passed !== run.checks.length) diagnostics.push(diagnostic('BEHAVIOR_CHECK_COUNT_INVALID', `Behavior run for ${JSON.stringify(baseline.name)} must report checks_passed equal to its check count.`, { path: baseline.evidence.runRecord, baseline: baseline.name }));
  for (const tag of baseline.requiredTags ?? []) {
    if (!run.tags?.includes(tag)) diagnostics.push(diagnostic('BEHAVIOR_TAG_MISSING', `Behavior run for ${JSON.stringify(baseline.name)} is missing required tag ${JSON.stringify(tag)}.`, { path: baseline.evidence.runRecord, baseline: baseline.name }));
  }
  if (run.lineage?.verificationId !== run.runId || typeof run.lineage?.artifactPointer !== 'string' || run.lineage.artifactPointer.trim() === '') {
    diagnostics.push(diagnostic('BEHAVIOR_LINEAGE_INVALID', `Behavior run for ${JSON.stringify(baseline.name)} must point to its verification ID and durable artifact.`, { path: baseline.evidence.runRecord, baseline: baseline.name }));
  }
  if (run.measurement?.status !== 'met') diagnostics.push(diagnostic('BEHAVIOR_MEASUREMENT_UNVERIFIED', `Behavior run for ${JSON.stringify(baseline.name)} requires a measured outcome.`, { path: baseline.evidence.runRecord, baseline: baseline.name }));
  if (baseline.maxAgeDays !== undefined) {
    const ageMs = now - Date.parse(run.startedAt);
    if (ageMs < 0 || ageMs > baseline.maxAgeDays * 86400000) diagnostics.push(diagnostic('BEHAVIOR_EVIDENCE_EXPIRED', `Behavior run for ${JSON.stringify(baseline.name)} is outside its ${baseline.maxAgeDays}-day freshness window.`, { path: baseline.evidence.runRecord, baseline: baseline.name }));
  }
  for (const budget of baseline.telemetryBudgets ?? []) {
    const value = Object.hasOwn(run.metrics, budget.metric) ? run.metrics[budget.metric] : undefined;
    if (value === undefined) {
      if (budget.required === true) diagnostics.push(diagnostic('BEHAVIOR_TELEMETRY_MISSING', `Behavior run for ${JSON.stringify(baseline.name)} is missing required metric ${JSON.stringify(budget.metric)}.`, { path: baseline.evidence.runRecord, baseline: baseline.name }));
      continue;
    }
    const allowed = budget.max ?? (budget.baseline * (1 + budget.maxRegressionPercent / 100));
    if (value > allowed) diagnostics.push(diagnostic('BEHAVIOR_TELEMETRY_EXCEEDED', `Behavior run metric ${JSON.stringify(budget.metric)} is ${value}; limit is ${allowed}.`, { path: baseline.evidence.runRecord, baseline: baseline.name, metric: budget.metric, actual: value, max: allowed }));
  }
}

function contentReferences(config) {
  const references = new Set();
  config.requiredPhrases.forEach((rule) => references.add(rule.file));
  config.skillBudgets?.files.forEach((file) => references.add(file));
  config.routeBudgets.forEach((route) => route.files.forEach((file) => references.add(file)));
  config.scenarios.forEach((scenario) => references.add(scenario.file));
  return references;
}

export function validateProject(configPath, options) {
  return inspectProject(configPath, 'validate', options);
}

export async function diagnoseProject(configPath, options = {}) {
  const command = options.changed === undefined ? 'doctor' : 'impact';
  const result = await inspectProject(configPath, command, options);
  const behaviorCoverage = !result.summary ? 'unavailable'
    : result.summary.behaviorBaselinesChecked ? 'configured-baselines-only' : 'not-configured';
  return { ...result, behaviorCoverage, groups: groupDiagnostics(result.diagnostics) };
}

async function inspectProject(configPath, command, { now = Date.now(), changed } = {}) {
  try {
    if (!Number.isSafeInteger(now) || now < 0) throw new HarnessError('Validation clock must be a non-negative epoch-millisecond integer.', { code: 'USAGE_ERROR' });
    const resolvedConfig = await realpath(path.resolve(configPath));
    const input = await readJsonFile(resolvedConfig, 'Configuration');
    const contract = validateConfigObject(input);
    if (!contract.valid) {
      return { ok: false, command, exitCode: EXIT_CODES.INVALID_INPUT, diagnostics: contract.diagnostics };
    }

    const config = contract.value;
    let impact;
    if (command === 'impact') {
      if (!Array.isArray(changed) || !changed.length) throw new HarnessError('Specify changed paths.');
      impact = impactPlan(config, new Set(changed.map(file => assertPortableRelativePath(file, 'Changed file'))));
    }
    const projectRoot = await resolveProjectRoot(path.dirname(resolvedConfig), config.projectRoot);
    const files = new Map();
    const diagnostics = [];
    const warnings = [];

    for (const configuredPath of projectReferences(config)) {
      const file = await resolveProjectFile(projectRoot, configuredPath);
      files.set(configuredPath, file);
      if (!file.exists) {
        diagnostics.push(diagnostic('FILE_MISSING', 'Required file is missing.', { path: configuredPath }));
      } else if (!file.isFile) {
        diagnostics.push(diagnostic('FILE_NOT_REGULAR', 'Configured path is not a regular file.', { path: configuredPath }));
      }
    }

    const contents = new Map();
    const contentByCanonicalPath = new Map();
    const contentBytes = new Map();
    let retainedBytes = 0;
    for (const configuredPath of contentReferences(config)) {
      const file = files.get(configuredPath);
      if (!file?.exists || !file.isFile) continue;
      if (contentByCanonicalPath.has(file.path)) {
        contents.set(configuredPath, contentByCanonicalPath.get(file.path));
        continue;
      }
      try {
        const bytes = await readRegularFile(file.path, FILE_LIMITS.projectFile, 'Configured file');
        if (bytes.length > PROJECT_CONTENT_TOTAL_LIMIT - retainedBytes) {
          diagnostics.push(diagnostic('PROJECT_CONTENT_TOTAL_TOO_LARGE', `Configured project content exceeds the ${PROJECT_CONTENT_TOTAL_LIMIT}-byte aggregate limit.`, { path: configuredPath }));
          continue;
        }
        const content = { text: bytes.toString('utf8') };
        retainedBytes += bytes.length;
        contentByCanonicalPath.set(file.path, content);
        contentBytes.set(file.path, bytes);
        contents.set(configuredPath, content);
      } catch (error) {
        diagnostics.push(diagnostic(error.code === 'FILE_TOO_LARGE' ? 'FILE_TOO_LARGE' : error.code === 'FILE_NOT_REGULAR' ? 'FILE_NOT_REGULAR' : 'FILE_UNREADABLE', error.message, { path: configuredPath }));
      }
    }

    for (const rule of config.requiredPhrases) {
      const content = contents.get(rule.file);
      if (content === undefined) continue;
      for (const phrase of rule.phrases) {
        if (!content.text.includes(phrase)) {
          diagnostics.push(diagnostic('PHRASE_MISSING', `Missing required phrase: ${JSON.stringify(phrase)}.`, { path: rule.file }));
        }
      }
    }

    if (config.skillBudgets) {
      for (const file of config.skillBudgets.files) {
        const content = contents.get(file);
        if (content === undefined) continue;
        const actualWords = snapshotWords(content);
        const maxWords = Object.hasOwn(config.skillBudgets.overrides, file)
          ? config.skillBudgets.overrides[file] : config.skillBudgets.defaultMaxWords;
        if (actualWords > maxWords) {
          diagnostics.push(diagnostic('SKILL_BUDGET_EXCEEDED', `Skill uses ${actualWords} words; limit is ${maxWords}.`, {
            path: file,
            actualWords,
            maxWords,
          }));
        }
      }
    }

    for (const route of config.routeBudgets) {
      if (route.files.some((file) => !contents.has(file))) continue;
      const actualWords = route.files.reduce((total, file) => total + snapshotWords(contents.get(file)), 0);
      if (actualWords > route.maxWords) {
        diagnostics.push(diagnostic('ROUTE_BUDGET_EXCEEDED', `Route ${JSON.stringify(route.name)} uses ${actualWords} words; limit is ${route.maxWords}.`, {
          route: route.name,
          actualWords,
          maxWords: route.maxWords,
        }));
      } else if (route.warningPercent !== undefined && actualWords * 100 >= route.maxWords * route.warningPercent) {
        warnings.push(diagnostic('ROUTE_BUDGET_WARNING', `Route ${JSON.stringify(route.name)} uses ${actualWords} words; warning threshold is ${route.warningPercent}% of ${route.maxWords}.`, {
          severity: 'warning',
          route: route.name,
          actualWords,
          maxWords: route.maxWords,
          warningPercent: route.warningPercent,
        }));
      }
    }

    for (const scenario of config.scenarios) {
      const content = contents.get(scenario.file);
      if (content === undefined) continue;
      for (const phrase of scenario.requiredPhrases) {
        if (!content.text.includes(phrase)) {
          diagnostics.push(diagnostic('SCENARIO_PHRASE_MISSING', `Scenario ${JSON.stringify(scenario.name)} is missing phrase ${JSON.stringify(phrase)}.`, {
            path: scenario.file,
            scenario: scenario.name,
          }));
        }
      }
    }

    for (const baseline of config.behaviorBaselines) {
      const start = diagnostics.length;
      const run = await validateBehaviorBaseline(baseline, files, diagnostics, now, contentBytes);
      if (command !== 'validate' && run) {
        for (let i = start; i < diagnostics.length; i++) {
          const item = diagnostics[i];
          if (item.code === 'BEHAVIOR_RUN_NOT_SUCCESSFUL' && run.result === 'failed') item.outcome = 'failed';
          if (item.code === 'BEHAVIOR_MEASUREMENT_UNVERIFIED' && run.measurement?.status === 'missed') item.outcome = 'failed';
          if (item.code === 'BEHAVIOR_CHECK_SET_INVALID' && run.checks.some(c => c.result !== 'pass')) item.outcome = 'failed';
        }
      }
    }

    return {
      ok: diagnostics.length === 0,
      command,
      exitCode: diagnostics.length === 0 ? EXIT_CODES.OK : EXIT_CODES.VALIDATION_FAILED,
      diagnostics,
      warnings,
      summary: {
        projectRoot,
        ...(impact ? { impact } : {}),
        filesChecked: files.size,
        scenariosChecked: config.scenarios.length,
        behaviorBaselinesChecked: config.behaviorBaselines.length,
      },
    };
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return failureResult(command, new HarnessError('Configuration file does not exist.', { code: 'FILE_MISSING', path: configPath }));
    }
    return failureResult(command, error);
  }
}

export async function planContext(configPath, routeName) {
  const command = 'plan-context';
  try {
    const resolvedConfig = await realpath(path.resolve(configPath));
    const input = await readJsonFile(resolvedConfig, 'Configuration');
    const contract = validateConfigObject(input);
    if (!contract.valid) {
      return { ok: false, command, exitCode: EXIT_CODES.INVALID_INPUT, diagnostics: contract.diagnostics };
    }

    const route = contract.value.routeBudgets.find((candidate) => candidate.name === routeName);
    if (!route) {
      return failureResult(command, new HarnessError(`Unknown context route: ${routeName}`, {
        code: 'ROUTE_NOT_FOUND',
      }));
    }

    const projectRoot = await resolveProjectRoot(path.dirname(resolvedConfig), contract.value.projectRoot);
    const files = [];
    for (const configuredPath of route.files) {
      const file = await resolveProjectFile(projectRoot, configuredPath);
      if (!file.exists || !file.isFile) {
        return failureResult(command, new HarnessError('Context route file is missing or not a regular file.', {
          code: file.exists ? 'FILE_NOT_REGULAR' : 'FILE_MISSING',
          path: configuredPath,
        }));
      }
      let content;
      try {
        content = (await readRegularFile(file.path, FILE_LIMITS.projectFile, 'Context route file')).toString('utf8');
      } catch (error) {
        return failureResult(command, new HarnessError('Context route file could not be read as UTF-8 text.', {
          code: error.code === 'FILE_TOO_LARGE' ? 'FILE_TOO_LARGE' : error.code === 'FILE_NOT_REGULAR' ? 'FILE_NOT_REGULAR' : 'FILE_UNREADABLE',
          path: configuredPath,
        }));
      }
      files.push({ path: configuredPath, words: countWords(content) });
    }

    const actualWords = files.reduce((total, file) => total + file.words, 0);
    const warnings = [];
    if (
      actualWords <= route.maxWords
      && route.warningPercent !== undefined
      && actualWords * 100 >= route.maxWords * route.warningPercent
    ) {
      warnings.push(diagnostic(
        'ROUTE_BUDGET_WARNING',
        `Route ${JSON.stringify(route.name)} uses ${actualWords} words; warning threshold is ${route.warningPercent}% of ${route.maxWords}.`,
        {
          severity: 'warning',
          route: route.name,
          actualWords,
          maxWords: route.maxWords,
          warningPercent: route.warningPercent,
        },
      ));
    }
    return {
      ok: actualWords <= route.maxWords,
      command,
      exitCode: actualWords <= route.maxWords ? EXIT_CODES.OK : EXIT_CODES.VALIDATION_FAILED,
      diagnostics: actualWords <= route.maxWords ? [] : [diagnostic(
        'ROUTE_BUDGET_EXCEEDED',
        `Route ${JSON.stringify(route.name)} uses ${actualWords} words; limit is ${route.maxWords}.`,
        { route: route.name, actualWords, maxWords: route.maxWords },
      )],
      warnings,
      summary: {
        route: route.name,
        files,
        actualWords,
        maxWords: route.maxWords,
        headroomWords: route.maxWords - actualWords,
      },
    };
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return failureResult(command, new HarnessError('Configuration file does not exist.', { code: 'FILE_MISSING', path: configPath }));
    }
    return failureResult(command, error);
  }
}

export async function validateRunFile(filePath, { cwd = process.cwd() } = {}) {
  const command = 'validate-run';
  try {
    const resolvedPath = await resolveCliPath(cwd, filePath, { mustExist: true });
    const input = await readJsonFile(resolvedPath, 'Run record');
    const contract = validateRunRecordObject(input);
    return {
      ok: contract.valid,
      command,
      exitCode: contract.valid ? EXIT_CODES.OK : EXIT_CODES.VALIDATION_FAILED,
      diagnostics: contract.diagnostics,
      summary: contract.valid ? { runId: input.runId, scenario: input.scenario, result: input.result } : undefined,
    };
  } catch (error) {
    return failureResult(command, error);
  }
}
