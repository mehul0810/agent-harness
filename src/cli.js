import path from 'node:path';
import { EXIT_CODES, VERSION } from './constants.js';
import { failureResult, HarnessError } from './errors.js';
import { initProject } from './init.js';
import { readContinuityRecovery } from './continuity.js';
import { compareRuns } from './compare.js';
import { resolveCliPath } from './path-safety.js';
import { diagnoseProject, readJsonFile, planContext, validateProject, validateRunFile } from './validate.js';

const HELP = `agent-harness ${VERSION}

Usage:
  agent-harness validate --config <path> [--json]
  agent-harness doctor --config <path> [--json]
  agent-harness impact --config <path> --changed <relative-file> [--changed ...] [--json]
  agent-harness resume --file <checkpoint> --session <id> --workspace <hash> --head <sha> --branch <name> [--json]
  agent-harness compare --file <paired-runs.json> [--json]
  agent-harness plan-context --config <path> --route <name> [--json]
  agent-harness validate-run --file <path> [--json]
  agent-harness init --type <skills|loop|docs> --dir <path> [--json]

Exit codes:
  0 success
  1 validation failed
  2 invalid input or usage
  3 unsafe path
  4 init conflict
  70 internal error`;

function usageFailure(message) {
  return failureResult('usage', new HarnessError(message, { code: 'USAGE_ERROR' }));
}

function parseOptions(args, allowed) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index];
    if (!name.startsWith('--') || !allowed.has(name)) {
      throw new HarnessError(`Unknown option: ${name}`, { code: 'USAGE_ERROR' });
    }
    if (name !== '--changed' && options[name] !== undefined) {
      throw new HarnessError(`Option may only be provided once: ${name}`, { code: 'USAGE_ERROR' });
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new HarnessError(`Option requires a value: ${name}`, { code: 'USAGE_ERROR' });
    }
    if (name === '--changed') (options[name] ??= []).push(value);
    else options[name] = value;
    index += 1;
  }
  return options;
}

function requireOptions(options, names) {
  for (const name of names) {
    if (options[name] === undefined) {
      throw new HarnessError(`Missing required option: ${name}`, { code: 'USAGE_ERROR' });
    }
  }
}

export async function executeCli(argv, { cwd = process.cwd() } = {}) {
  const json = argv.includes('--json');
  const args = argv.filter((argument) => argument !== '--json');
  const command = args[0];

  if (command === '--help' || command === '-h') {
    return { ok: true, command: 'help', exitCode: EXIT_CODES.OK, diagnostics: [], text: HELP, json };
  }
  if (command === '--version' || command === '-v') {
    return { ok: true, command: 'version', exitCode: EXIT_CODES.OK, diagnostics: [], text: VERSION, json };
  }
  if (!command) return { ...usageFailure('A command is required.'), text: HELP, json };

  try {
    if (command === 'doctor' || command === 'impact') {
      const names = command === 'doctor' ? ['--config'] : ['--config', '--changed'];
      const options = parseOptions(args.slice(1), new Set(names));
      requireOptions(options, names);
      return { ...(await diagnoseProject(path.resolve(cwd, options['--config']), { changed: options['--changed'] })), json };
    }

    if (command === 'resume') {
      const names = ['--file', '--session', '--workspace', '--head', '--branch'];
      const options = parseOptions(args.slice(1), new Set(names));
      requireOptions(options, names);
      await resolveCliPath(cwd, options['--file']);
      const expected = {
        sessionId: options['--session'], workspaceId: options['--workspace'],
        branch: options['--branch'], head: options['--head'], modelId: null, now: Date.now(),
      };
      const result = await readContinuityRecovery({ projectRoot: cwd, file: options['--file'], expected });
      const exitCode = result.ok ? EXIT_CODES.OK
        : result.status === 'invalid' ? EXIT_CODES.INVALID_INPUT : EXIT_CODES.VALIDATION_FAILED;
      return { ...result, command, json, exitCode };
    }

    if (command === 'compare') {
      const options = parseOptions(args.slice(1), new Set(['--file']));
      requireOptions(options, ['--file']);
      const file = await resolveCliPath(cwd, options['--file'], { mustExist: true });
      const comparison = compareRuns(await readJsonFile(file, 'Paired runs'));
      if (!comparison.valid) return { command, json, ok: false, exitCode: EXIT_CODES.INVALID_INPUT,
        diagnostics: comparison.diagnostics.map(item => ({ ...item, code: 'INVALID_COMPARISON', severity: 'error' })) };
      return { command, json, ok: true, exitCode: EXIT_CODES.OK, diagnostics: [], summary: comparison };
    }

    if (command === 'validate') {
      const options = parseOptions(args.slice(1), new Set(['--config']));
      requireOptions(options, ['--config']);
      return { ...(await validateProject(path.resolve(cwd, options['--config']))), json };
    }

    if (command === 'validate-run') {
      const options = parseOptions(args.slice(1), new Set(['--file']));
      requireOptions(options, ['--file']);
      return { ...(await validateRunFile(options['--file'], { cwd })), json };
    }

    if (command === 'plan-context') {
      const options = parseOptions(args.slice(1), new Set(['--config', '--route']));
      requireOptions(options, ['--config', '--route']);
      return { ...(await planContext(path.resolve(cwd, options['--config']), options['--route'])), json };
    }

    if (command === 'init') {
      const options = parseOptions(args.slice(1), new Set(['--type', '--dir']));
      requireOptions(options, ['--type', '--dir']);
      return { ...(await initProject(options['--type'], options['--dir'], { cwd })), json };
    }

    return { ...usageFailure(`Unknown command: ${command}`), text: HELP, json };
  } catch (error) {
    return { ...failureResult(command, error), json };
  }
}

export function formatCliResult(result) {
  if (result.json) {
    const { json, text, ...output } = result;
    if (text) output.output = text;
    return `${JSON.stringify(output)}\n`;
  }

  if (result.groups || result.command === 'resume' || result.command === 'compare') {
    const { json, ...report } = result;
    return JSON.stringify(report, null, 2) + '\n';
  }
  if (result.text) return `${result.text}\n`;
  if (result.command === 'plan-context' && result.summary) {
    const { route, files, actualWords, maxWords, headroomWords } = result.summary;
    const warnings = (result.warnings ?? []).map((item) => `WARNING ${item.code}: ${item.message}`);
    const errors = result.diagnostics.map((item) => `ERROR ${item.code}: ${item.message}`);
    const manifest = files.map((file) => `- ${file.path}: ${file.words} words`).join('\n');
    return `${[...warnings, ...errors, `Context route: ${route}`, manifest, `Total: ${actualWords}/${maxWords} words; headroom ${headroomWords}.`].filter(Boolean).join('\n')}\n`;
  }
  if (result.ok) {
    const warningText = (result.warnings ?? []).map((item) => {
      const location = item.path ? ` [${item.path}]` : '';
      return `WARNING ${item.code}${location}: ${item.message}`;
    }).join('\n');
    const prefix = warningText === '' ? '' : `${warningText}\n`;
    if (result.command === 'validate') {
      const { filesChecked, scenariosChecked } = result.summary;
      return `${prefix}OK: ${filesChecked} files and ${scenariosChecked} scenarios validated.\n`;
    }
    if (result.command === 'validate-run') {
      return `OK: run ${result.summary.runId} is valid.\n`;
    }
    if (result.command === 'init') {
      return `OK: created ${result.summary.filesCreated.length} files in ${result.summary.directory}.\n`;
    }
    return 'OK\n';
  }

  return `${result.diagnostics.map((item) => {
    const location = item.path ? ` [${item.path}]` : '';
    return `ERROR ${item.code}${location}: ${item.message}`;
  }).join('\n')}\n`;
}

export { HELP };
