import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { readAnchoredJobRecovery, readContinuityRecovery, readContinuityCheckpoint } from '../src/index.js';

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const timestamp = Date.parse('2026-09-12T00:00:00.000Z');

async function fixture(t) {
  const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-anchored-job-'));
  t.after(() => fs.rm(projectRoot, { recursive: true, force: true }));
  const value = {
    schemaVersion: 1, checkpointId: 'checkpoint-1', sessionId: 'worker-session-old',
    workspaceId: sha(projectRoot), head: 'a'.repeat(40), branch: 'main', modelId: 'runtime-old',
    updatedAt: '2026-09-11T00:00:00.000Z', expiresAt: '2026-09-13T00:00:00.000Z',
    sections: Object.fromEntries(['objective', 'constraints', 'decisions', 'progress', 'openRisks', 'nextAction']
      .map(key => [key, { text: `private ${key}`, sources: ['source'] }])),
    evidence: [{ id: 'source', path: 'source.md', sha256: sha('source bytes') }],
  };
  const bytes = JSON.stringify(value);
  const file = 'checkpoint.json';
  await fs.writeFile(path.join(projectRoot, file), bytes);
  await fs.writeFile(path.join(projectRoot, 'source.md'), 'source bytes');
  const expected = {
    jobId: 'job-stable-1', sessionId: 'worker-session-new', workspaceId: value.workspaceId,
    head: 'b'.repeat(40), branch: 'work', modelId: 'runtime-new', now: timestamp,
  };
  const anchor = {
    jobId: expected.jobId, workspaceId: value.workspaceId, checkpointId: value.checkpointId,
    checkpointSha256: sha(bytes),
  };
  return { input: { projectRoot, file, expected, anchor }, value, bytes };
}

test('same independently anchored job can retrieve across session/revision changes but never resume as current', async t => {
  const { input, value } = await fixture(t);
  const result = await readAnchoredJobRecovery(input);
  assert.equal(result.status, 'historical');
  assert.equal(result.retrievable, true);
  assert.equal(result.ok, false);
  assert.ok(result.diagnostics.some(d => d.code === 'JOB_RECOVERY_REVALIDATION_REQUIRED'));
  assert.ok(!JSON.stringify(result).includes('private objective'));
  const { jobId, ...expected } = input.expected;
  for (const read of [readContinuityRecovery, readContinuityCheckpoint]) {
    const strict = await read({ projectRoot: input.projectRoot, file: input.file, expected });
    assert.equal(strict.ok, false);
    assert.notEqual(strict.retrievable, true);
  }
  const sameSession = await readAnchoredJobRecovery({ ...input, expected: {
    ...input.expected, sessionId: value.sessionId, head: value.head, branch: value.branch, modelId: value.modelId,
  } });
  assert.equal(sameSession.status, 'historical');
  assert.equal(sameSession.ok, false);
  assert.equal(sameSession.retrievable, true);
  const expired = await readAnchoredJobRecovery({ ...input, expected: {
    ...input.expected, now: Date.parse(value.expiresAt) + 1,
  } });
  assert.equal(expired.status, 'historical');
  assert.equal(expired.ok, false);
});

test('wrong job, workspace, checkpoint identity, missing or malformed anchor and future checkpoint never retrieve', async t => {
  const { input, value } = await fixture(t);
  for (const change of [
    { expected: { ...input.expected, jobId: 'another-job' } },
    { expected: { ...input.expected, workspaceId: 'c'.repeat(64) } },
    { expected: { ...input.expected, branch: 'main\ninvalid' } },
    { file: 'x'.repeat(513) },
    { anchor: { ...input.anchor, checkpointId: 'other-checkpoint' } },
    { anchor: { ...input.anchor, checkpointSha256: 'd'.repeat(64) } },
    { anchor: { ...input.anchor, workspaceId: 'e'.repeat(64) } },
    { anchor: { ...input.anchor, checkpointSha256: undefined } },
    { anchor: { ...input.anchor, extra: true } },
    { anchor: null },
    { expected: { ...input.expected, now: Date.parse(value.updatedAt) - 1 } },
  ]) {
    const result = await readAnchoredJobRecovery({ ...input, ...change });
    assert.equal(result.ok, false);
    assert.equal(result.retrievable, false);
  }
  const invalidBeforeRead = await readAnchoredJobRecovery({
    ...input, projectRoot: '/never-read-this-root', expected: { ...input.expected, jobId: 'another-job' },
  });
  assert.equal(invalidBeforeRead.diagnostics[0].code, 'JOB_RECOVERY_IDENTITY_MISMATCH');
});

test('the exact frozen checkpoint bytes and every referenced evidence file are required', async t => {
  const { input, bytes } = await fixture(t);
  const checkpointPath = path.join(input.projectRoot, input.file);
  await fs.writeFile(checkpointPath, bytes + '\n');
  let result = await readAnchoredJobRecovery(input);
  assert.equal(result.retrievable, false);
  assert.equal(result.diagnostics[0].code, 'JOB_RECOVERY_CHECKPOINT_MISMATCH');
  await fs.writeFile(checkpointPath, bytes);
  await fs.writeFile(path.join(input.projectRoot, 'source.md'), 'changed evidence');
  result = await readAnchoredJobRecovery(input);
  assert.equal(result.retrievable, false);
  assert.equal(result.diagnostics[0].code, 'CHECKPOINT_EVIDENCE_MISMATCH');
  await fs.unlink(path.join(input.projectRoot, 'source.md'));
  assert.equal((await readAnchoredJobRecovery(input)).retrievable, false);
  await fs.unlink(checkpointPath);
  assert.equal((await readAnchoredJobRecovery(input)).status, 'absent');
});

test('invalid UTF-8 or escaped paths cannot be used as anchored historical evidence', async t => {
  const { input, value } = await fixture(t);
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-job-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.writeFile(path.join(outside, 'source.md'), 'source bytes');
  await fs.unlink(path.join(input.projectRoot, 'source.md'));
  await fs.symlink(path.join(outside, 'source.md'), path.join(input.projectRoot, 'source.md'));
  assert.equal((await readAnchoredJobRecovery(input)).retrievable, false);
  const invalidUtf8 = Buffer.from(JSON.stringify(value).replace('private objective', 'private X objective'));
  invalidUtf8[invalidUtf8.indexOf(Buffer.from('X objective'))] = 0xff;
  await fs.writeFile(path.join(input.projectRoot, input.file), invalidUtf8);
  const result = await readAnchoredJobRecovery({ ...input, anchor: { ...input.anchor, checkpointSha256: sha(invalidUtf8) } });
  assert.equal(result.status, 'invalid');
  assert.equal(result.retrievable, false);
});

test('anchor must match the checkpoint workspace independently of its digest; checkpoint path remains confined', async t => {
  const { input, value, bytes } = await fixture(t);
  const file = path.join(input.projectRoot, input.file);
  const foreign = JSON.stringify({ ...value, workspaceId: 'f'.repeat(64) });
  await fs.writeFile(file, foreign);
  const mismatch = await readAnchoredJobRecovery({ ...input, anchor: { ...input.anchor, checkpointSha256: sha(foreign) } });
  assert.equal(mismatch.retrievable, false);
  assert.equal(mismatch.diagnostics[0].code, 'JOB_RECOVERY_IDENTITY_MISMATCH');

  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-job-checkpoint-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.writeFile(path.join(outside, input.file), bytes);
  await fs.unlink(file);
  await fs.symlink(path.join(outside, input.file), file);
  const escaped = await readAnchoredJobRecovery(input);
  assert.equal(escaped.status, 'invalid');
  assert.equal(escaped.retrievable, false);
  const absolute = await readAnchoredJobRecovery({ ...input, file: path.join(outside, input.file) });
  assert.equal(absolute.retrievable, false);
});
