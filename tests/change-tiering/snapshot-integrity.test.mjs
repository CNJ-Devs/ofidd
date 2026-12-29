import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { answers, cli, fixture, floor, policy, read, write, suiteOptions } from './fixtures.mjs';

describe('answer and snapshot integrity', suiteOptions, () => {
  test('invalid answers fail closed, CLI returns 2 and permits a corrected retry', async t => {
    const { temp, prepare, score } = fixture(t);
    const { runDir } = await prepare();
    for (const mutate of [
      a => a.dimensions.pop(), a => a.dimensions.push(a.dimensions[0]), a => a.extra = 1,
      a => a.dimensions[0].tier = 'low', a => a.coveredUnits.pop(), a => a.uncoveredUnits.push('D1'),
      a => a.coveredUnits.push('D9'), a => a.dimensions[0].evidence = [], a => a.dimensions[0].evidence = ['D2'],
      a => a.dimensions[0].hit = 1, a => delete a.dimensions[0].reason,
      a => a.uncoveredUnits.push(a.coveredUnits.pop()),
    ]) {
      const reply = answers();
      mutate(reply);
      const result = await score(runDir, reply);
      assert.ok(result.validationErrors.length > 0);
      assert.equal(result.tier, undefined);
    }
    for (const [input, code] of [['{', 2], ['{}', 2], [JSON.stringify(answers()), 0]]) {
      const proc = spawnSync(process.execPath, [cli, 'score', '--repo', temp, '--run-dir', runDir], { input, encoding: 'utf8' });
      assert.equal(proc.status, code, proc.stderr);
      const output = JSON.parse(proc.stdout);
      if (code) assert.ok(output.validationErrors.length);
      else assert.equal(output.tier, 'low');
    }
    assert.ok(!fs.existsSync(runDir));
  });

  test('runtime symlinks cannot redirect a snapshot', async t => {
    const { temp, state, prepare } = fixture(t);
    const other = path.join(temp, 'other');
    fs.mkdirSync(other);
    fs.symlinkSync(other, path.join(state, 'runtime'));
    await assert.rejects(prepare(), /Unsafe runtime/);
    assert.deepEqual(fs.readdirSync(other), []);
  });

  test('score detects mutated, incomplete, missing and symlinked mirrors without deleting source files', async t => {
    const { prepare, score, temp } = fixture(t);
    const { runDir } = await prepare();
    const repo = path.join(runDir, 'repo');
    const file = path.join(repo, 'src/ab.js');
    fs.chmodSync(file, 0o600);
    fs.writeFileSync(file, 'tampered');
    await assert.rejects(score(runDir, answers()), /inputs changed/);
    fs.writeFileSync(file, 'two\nthree\n');
    fs.chmodSync(file, 0o400);
    fs.chmodSync(repo, 0o700);
    fs.unlinkSync(path.join(repo, 'stable'));
    await assert.rejects(score(runDir, answers()), /inputs changed/);
    fs.linkSync(path.join(temp, 'stable'), path.join(repo, 'stable'));
    fs.chmodSync(runDir, 0o700);
    fs.renameSync(repo, repo + '.saved');
    await assert.rejects(score(runDir, answers()), /not accessible/);
    fs.symlinkSync(temp, repo);
    await assert.rejects(score(runDir, answers()), /symlink/);
    fs.unlinkSync(repo);
    fs.renameSync(repo + '.saved', repo);
    fs.chmodSync(repo, 0o500);
    fs.chmodSync(runDir, 0o500);
    await score(runDir, answers());
    assert.equal(read(temp, 'stable'), 'unchanged\n');
  });

  test('policy aliases are masked, stale mappings and unrelated cleanup targets are rejected', async t => {
    const { temp, state, name, prepare, score } = fixture(t);
    fs.linkSync(path.join(state, name), path.join(temp, 'alias.json'));
    const { runDir } = await prepare();
    assert.ok(!fs.existsSync(path.join(runDir, 'repo/alias.json')));
    assert.doesNotMatch(read(runDir, 'changes.patch'), /"tier"|alias.json/);
    const reply = answers(['D1', 'D2']);
    await assert.rejects(score(temp, reply), /prepared run directory/);
    write(state, name, { ...policy, protectedPaths: [floor] });
    await assert.rejects(score(runDir, reply), /inputs changed/);
    write(state, name, policy);
    await score(runDir, reply);
    assert.ok(fs.existsSync(path.join(state, name)));
  });

  test('score invalidates answers after a same-size edit hidden by a historical policy', async t => {
    const { temp, git, prepare, score } = fixture(t);
    write(temp, 'former', policy);
    git('add', '-A');
    git('commit', '-qm', 'policy copy');
    write(temp, 'former', 'first\n');
    const { runDir } = await prepare();
    assert.equal(read(runDir, 'changes.patch'), '');
    assert.equal(read(runDir, 'repo/former'), 'first\n');
    write(temp, 'former', 'other\n');
    await assert.rejects(score(runDir, answers()), /inputs changed/);
    write(temp, 'former', 'first\n');
    await score(runDir, answers());
  });
});
