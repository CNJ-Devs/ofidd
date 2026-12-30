import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { answers, fixture, floor, policy, read, write, suiteOptions } from './fixtures.mjs';

describe('policy masking', suiteOptions, () => {

  test('mask policy content in both endpoints, unchanged files and untracked copies regardless of extension', async t => {
    const { temp, git, prepare, score } = fixture(t);
    write(temp, 'unchanged.txt', policy);
    write(temp, 'removed', policy);
    write(temp, 'replaced', policy);
    git('add', 'unchanged.txt', 'removed', 'replaced');
    git('commit', '-qm', 'copies');
    fs.unlinkSync(path.join(temp, 'removed'));
    write(temp, 'replaced', 'new text');
    write(temp, 'copy', policy);
    const escaped = JSON.stringify({ ...policy, protectedPaths: [floor] }, null, 2)
      .replaceAll('"tier"', '"\\u0074ier"').replaceAll('"high"', '"\\u0068igh"');
    write(temp, 'escaped', escaped);
    git('add', '-A');
    git('commit', '-qm', 'candidate');
    write(temp, 'untracked', escaped);
    for (const head of ['HEAD', undefined]) {
      const { runDir, units } = await prepare({ base: 'HEAD^', head });
      assert.equal(units.length, head ? 5 : 6);
      assert.equal(read(runDir, 'repo/replaced'), 'new text');
      for (const file of ['unchanged.txt', 'removed', 'copy', 'escaped', 'untracked']) {
        assert.ok(!fs.existsSync(path.join(runDir, 'repo', file)), file);
      }
      const patch = read(runDir, 'changes.patch');
      assert.match(patch, /src\/ab.js/);
      assert.doesNotMatch(patch, /tier|\\u0074ier|\\u0068igh|removed|replaced|copy|escaped|untracked/);
      await score(runDir, answers(units.map(u => u.id)));
    }
  });

  test('mask paths from the selected base, HEAD and index after configuration switches', async t => {
    const { temp, state, git, prepare, score } = fixture(t);
    const config = JSON.parse(read(state, 'config.json'));
    const change = file => write(state, 'config.json', { ...config, changeTieringPolicyFile: file });
    for (const file of ['Base.json', 'Head.json', 'Index.json']) {
      change(file);
      write(temp, file, file === 'Base.json' ? policy : '{"tier":"high"}');
      git('add', '.ofidd/config.json', file);
      if (file !== 'Index.json') git('commit', '-qm', file);
    }
    write(state, 'config.json', config);
    const { runDir, units } = await prepare({ base: 'HEAD^' });
    for (const file of ['Base.json', 'Head.json', 'Index.json']) assert.ok(!fs.existsSync(path.join(runDir, 'repo', file)));
    assert.doesNotMatch(read(runDir, 'changes.patch'), /"tier"/);
    await score(runDir, answers(units.map(u => u.id)));
  });

  test('malformed, non-object, unsafe and symlinked historical configs cannot redirect masking', async t => {
    const { state, git, prepare, score } = fixture(t);
    const original = read(state, 'config.json');
    const config = path.join(state, 'config.json');
    const refs = [];
    for (const data of ['{', 'null', '{"changeTieringPolicyFile":"../stable"}', null]) {
      if (data === null) {
        fs.unlinkSync(config);
        fs.symlinkSync('../stable', config);
      } else write(state, 'config.json', data);
      git('add', '.ofidd/config.json');
      git('commit', '-qm', 'historical config');
      refs.push(git('rev-parse', 'HEAD'));
    }
    fs.unlinkSync(config);
    write(state, 'config.json', original);
    git('add', '.ofidd/config.json');
    git('commit', '-qm', 'repair');
    for (const head of refs) {
      const { runDir, units } = await prepare({ base: refs[0] + '^', head });
      assert.equal(read(runDir, 'repo/stable'), 'unchanged\n');
      await score(runDir, answers(units.map(u => u.id)));
    }
  });
});
