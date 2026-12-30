import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { matchGlob } from '../../skills/ofidd/scripts/evaluate-change-tiering.mjs';
import { answers, cli, fixture, floor, policy, write, suiteOptions } from './fixtures.mjs';

describe('tier scoring', suiteOptions, () => {
  test('POSIX globs are anchored, literal except for wildcards, and allow zero directories', () => {
    for (const [pattern, file, expected] of [
      ['foo**/bar', 'foobar', false], ['foo**/bar', 'foo/bar', true], ['foo**/bar', 'foo/a/bar', true],
      ['**/*.md', 'root.md', true], ['a/**/b', 'a/b', true], ['a/**/b', 'a/c/d/b', true],
      ['*.md', 'x/a.md', false], ['a/?', 'a//', false], ['x.+(a)', 'x.+(a)', true],
      ['x.+(a)', 'x99a', false], ['src/**/*.js', 'x/src/a.js', false], ['a/**', 'a/x/y', true],
    ]) assert.equal(matchGlob(pattern, file), expected, pattern + ' ' + file);
  });

  test('explicitly uncovered and unmatched units cannot score low', async t => {
    const { temp, prepare, score } = fixture(t);
    write(temp, 'unclassified', 'x');
    const { runDir } = await prepare();
    for (const key of ['coveredUnits', 'uncoveredUnits']) {
      const reply = answers();
      reply[key].push('D2');
      const result = await score(runDir, reply, { keepSnapshot: true });
      assert.equal(result.tier, 'high');
      assert.deepEqual(result.uncoveredUnits, ['D2']);
      assert.deepEqual(result.reasons, ['uncovered_units']);
    }
    write(temp, 'src/ab.js', 'new revision');
    await assert.rejects(score(runDir, answers(['D1', 'D2'])), /inputs changed/);
    write(temp, 'src/ab.js', 'two\nthree\n');
    await score(runDir, answers(['D1', 'D2']));
  });

  test('default-only checks stay high and self-attestation is rejected', async t => {
    const { temp, prepare, score } = fixture(t, { rollback: true });
    const { runDir, rollback } = await prepare();
    assert.equal(rollback.required, true);
    assert.equal(rollback.verified, false);
    assert.deepEqual(rollback.verification, { configured: false, status: 'absent', reasons: [] });
    for (const rollbackVerified of [true, false]) {
      await assert.rejects(score(runDir, answers(), { rollbackVerified }), /rollbackVerified/);
    }
    const rejected = spawnSync(process.execPath, [cli, 'score', '--repo', temp, '--run-dir', runDir, '--rollback-verified'],
      { input: JSON.stringify(answers()), encoding: 'utf8' });
    assert.equal(rejected.status, 1);
    assert.match(JSON.parse(rejected.stderr).error, /Unknown option.*rollback-verified/);
    const scored = await score(runDir, answers());
    assert.deepEqual(scored.rollback, rollback);
    assert.deepEqual(scored.reasons, ['rollback_unverified']);
    assert.equal(scored.tier, 'high');
  });

  test('empty and absent policies return mechanical evidence without a snapshot', async t => {
    for (const config of [null, { version: 1, dimensions: [], protectedPaths: [floor] }]) {
      const { state, prepare } = fixture(t, { config });
      const result = await prepare();
      assert.equal(result.needsEvaluator, false);
      assert.equal(result.reason, 'unconfigured_change_tiering_policy');
      assert.equal(result.tier, 'high');
      assert.equal(result.blastRadius.additions, 2);
      assert.equal(result.protectedPaths.length, config ? 1 : 0);
      assert.equal(result.rollback.required, false);
      assert.ok(!fs.existsSync(path.join(state, 'runtime')));
    }
  });

  test('a protected path floor never counts as dimension evidence', async t => {
    const { prepare, score } = fixture(t, { config: { ...policy, protectedPaths: [floor] } });
    const { runDir } = await prepare();
    const reply = answers();
    reply.dimensions[0] = { id: 'exports', hit: false, evidence: [], reason: 'No export changed' };
    const result = await score(runDir, reply);
    assert.equal(result.protectedPaths[0].tier, 'medium');
    assert.deepEqual(result.uncoveredUnits, ['D1']);
    assert.equal(result.tier, 'high');
  });

  test('semantic rollback decision persists from prepare and can also be supplied at CLI scoring', async t => {
    const { temp, prepare, score } = fixture(t);
    const saved = await prepare({ rollbackRequired: true });
    assert.equal(saved.rollback.required, true);
    assert.equal((await score(saved.runDir, answers())).tier, 'high');
    const { runDir } = await prepare();
    assert.deepEqual(saved.rollback.verification, { configured: false, status: 'absent', reasons: [] });
    const result = JSON.parse(execFileSync(process.execPath, [cli, 'score', '--repo', temp, '--run-dir', runDir,
      '--rollback-required'], { input: JSON.stringify(answers()), encoding: 'utf8' }));
    assert.equal(result.rollback.configured, false);
    assert.equal(result.rollback.required, true);
    assert.deepEqual(result.rollback, saved.rollback);
    assert.equal(result.tier, 'high');
  });

  test('semantic rollback also raises the floor when an installed check reports no trigger', async t => {
    const { state, prepare, score } = fixture(t);
    write(state, 'scripts/rollback-check.mjs', 'export default () => ({ required: false, reasons: [] });');
    const { runDir, rollback } = await prepare();
    assert.equal(rollback.configured, true);
    assert.equal(rollback.required, false);
    const result = await score(runDir, answers(['D1', 'D2']), { rollbackRequired: true });
    assert.equal(result.rollback.required, true);
    assert.equal(result.tier, 'high');
  });
});
