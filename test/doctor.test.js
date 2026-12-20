import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executeCli, formatCliResult, groupDiagnostics } from '../src/index.js';

test('diagnostics retain all missing inputs; impact is advisory even on unrelated edits', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'harness-doctor-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = (...args) => executeCli(args, { cwd });
  await writeFile(path.join(cwd, 'project.json'), JSON.stringify({
    schemaVersion: 1, projectRoot: '.', requiredFiles: ['one', 'two'],
    scenarios: [{ name: 'same-file', file: './one', requiredPhrases: ['hello'] }],
    routeBudgets: [{ name: 'work', files: ['one'], maxWords: 100 }],
  }));
  const doctor = await run('doctor', '--config', 'project.json', '--json');
  assert.equal(doctor.exitCode, 1);
  assert.equal(doctor.behaviorCoverage, 'not-configured');
  assert.deepEqual(JSON.parse(formatCliResult(doctor)).groups[0].indices, [0, 1, 2]);
  const impact = (...args) => run('impact', '--config', 'project.json', ...args);
  const alias = await impact('--changed', 'one');
  assert.deepEqual(alias.summary.impact.scenarios, [{ name: 'same-file', files: ['one'] }]);
  for (const input of ['private-sentinel', '{"private-sentinel":true}']) {
    await writeFile(path.join(cwd, 'bad.json'), input);
    const invalid = await run('compare', '--file', 'bad.json', '--json');
    assert.equal(invalid.exitCode, 2);
    assert.doesNotMatch(formatCliResult(invalid), /private-sentinel/);
  }
  const result = await impact('--changed', 'one', '--changed', 'unknown');
  assert.equal(result.exitCode, 1);
  assert.equal(result.summary.impact.routes[0].name, 'work');
  assert.equal(result.summary.impact.fullReviewRequired, true);
  assert.equal((await impact('--changed', '../escape')).exitCode, 3);
  assert.equal((await impact()).exitCode, 2);
  assert.equal((await run('compare', '--file', 'project.json')).exitCode, 2);
  assert.equal((await run('compare', '--file', '../outside')).exitCode, 3);
});

test('resume requires current identity and rechecks referenced bytes', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'harness-resume-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256').update('source-content').digest('hex');
  const head = 'a'.repeat(40);
  const checkpoint = {
    schemaVersion: 1, checkpointId: 'id', sessionId: 'session', workspaceId: hash, head,
    branch: 'main', modelId: null, updatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    sections: Object.fromEntries(['objective','constraints','decisions','progress','openRisks','nextAction']
      .map(key => [key, { text: 'private-sentinel', sources: ['source'] }])),
    evidence: [{ id: 'source', path: 'source.txt', sha256: hash }],
  };
  const resume = (revision, file = 'checkpoint.json') => executeCli(['resume', '--file', file, '--session', 'session',
    '--workspace', hash, '--head', revision, '--branch', 'main'], { cwd });
  assert.equal((await resume(head, '../checkpoint.json')).exitCode, 3);
  assert.equal((await resume(head)).status, 'absent');
  await writeFile(path.join(cwd, 'checkpoint.json'), JSON.stringify(checkpoint));
  await writeFile(path.join(cwd, 'source.txt'), 'source-content');
  const current = await resume(head);
  assert.equal(current.status, 'ready');
  assert.doesNotMatch(formatCliResult(current), /private-sentinel|source-content/);
  const old = await resume('b'.repeat(40));
  assert.equal(old.status, 'historical');
  assert.equal(old.exitCode, 1);
  await writeFile(path.join(cwd, 'source.txt'), 'changed');
  assert.equal((await resume(head)).ok, false);
});

test('external diagnostics group by stable code without echoing payloads or granting a pass', () => {
  const groups = groupDiagnostics([
    { code: 'FILE_MISSING', message: 'private-sentinel' },
    { code: 'PLUGIN_SPECIFIC', outcome: 'passed' },
    { code: 'FILE_MISSING', message: 'different' },
  ]);
  assert.deepEqual(groups.map(g => [g.state, g.indices]), [['missing', [0, 2]], ['inspection', [1]]]);
  assert.doesNotMatch(JSON.stringify(groups), /private-sentinel/);
  assert.throws(() => groupDiagnostics([{ code: 'not a code' }]), TypeError);
});
