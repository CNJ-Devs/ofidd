import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { answers, fixture, floor, policy, read, write, suiteOptions } from './fixtures.mjs';

describe('committed inputs and policy tracking', suiteOptions, () => {
  test('committed range mirrors the selected head and masks custom policy edits in the patch', async t => {
    const { temp, state, name, git, prepare, score } = fixture(t, { custom: true });
    write(state, name, { ...policy, protectedPaths: [floor] });
    write(temp, 'data.bin', Buffer.from([0, 1, 2]));
    fs.unlinkSync(path.join(temp, 'stable'));
    git('add', '-A');
    git('commit', '-qm', 'candidate');
    write(temp, 'src/ab.js', 'unrelated edit');
    const { runDir, units } = await prepare({ base: 'HEAD^', head: 'HEAD' });
    assert.equal(read(runDir, 'repo/src/ab.js'), 'two\nthree\n');
    assert.ok(!fs.existsSync(path.join(runDir, 'repo/stable')));
    assert.ok(!fs.existsSync(path.join(runDir, 'repo/.ofidd', name)));
    assert.doesNotMatch(read(runDir, 'changes.patch'), /"tier"|Änderung.json|unrelated edit/);
    assert.equal(units.find(item => item.path === 'data.bin').binary, true);
    assert.equal(units.find(item => item.path === 'stable').status, 'D');
    assert.equal(units.length, 4);
    const reply = answers(units.map(u => u.id));
    reply.dimensions[1] = { ...reply.dimensions[1], hit: true, evidence: ['D1'] };
    assert.equal((await score(runDir, reply)).tier, 'high');
  });

  test('committed ranges reject local config and policy drift even when the other branch is clean', async t => {
    const { state, name, git, prepare, score } = fixture(t);
    const scope = { base: 'HEAD', head: 'HEAD' };
    const { runDir } = await prepare(scope);
    const reply = answers([]);
    reply.dimensions[0].hit = false;
    const raw = read(state, 'config.json');
    write(state, 'config.json', { ...JSON.parse(raw), ref: 'v2.0.0' });
    await assert.rejects(prepare(scope), /Committed setup differs.*config.json/);
    await assert.rejects(score(runDir, reply), /Committed setup differs.*config.json/);
    write(state, 'config.json', raw);
    write(state, name, { ...policy, protectedPaths: [floor] });
    await assert.rejects(prepare(scope), /Committed setup differs.*policy.json/);
    write(state, name, policy);
    await score(runDir, reply);
    const previous = git('rev-parse', 'HEAD');
    write(state, name, { ...policy, protectedPaths: [floor] });
    git('add', '-A');
    git('commit', '-qm', 'different checkout');
    await assert.rejects(prepare({ base: previous, head: previous }), /Committed setup differs.*policy.json/);
  });

  test('committed setup accepts a clean CRLF checkout and rejects substantive drift', async t => {
    const { state, name, git, prepare, score } = fixture(t, { rollback: true });
    const files = ['config.json', name, 'scripts/rollback-check.mjs'];
    for (const file of files) write(state, file, read(state, file) + '\n');
    git('add', '-A');
    git('commit', '-qm', 'governance files with LF');
    git('config', 'core.autocrlf', 'true');
    for (const file of files) fs.unlinkSync(path.join(state, file));
    git('checkout', 'HEAD', '--', '.ofidd');
    for (const file of files) assert.match(read(state, file), /\r\n$/);
    assert.equal(git('status', '--porcelain'), '');
    const scope = { base: 'HEAD^', head: 'HEAD' };
    const { runDir, units } = await prepare(scope);
    const original = read(state, name);
    write(state, name, original.replace('"low"', '"medium"'));
    await assert.rejects(prepare(scope), /Committed setup differs/);
    write(state, name, original);
    await score(runDir, answers(units.map(u => u.id)));
  });

  test('external mode checks built-in setup on the reviewed commit independently of the checkout', async t => {
    const { temp, git, prepare, score } = fixture(t, { external: true });
    const withFile = (file, data, symlink = false) => {
      // Build the candidate directly in the index so the checkout never acquires setup signals.
      write(temp, '.git/test-blob', data);
      const oid = git('hash-object', '-w', '.git/test-blob');
      git('update-index', '--add', '--cacheinfo', symlink ? '120000' : '100644', oid, file);
      const head = git('commit-tree', git('write-tree'), '-p', 'HEAD', '-m', file);
      git('update-index', '--force-remove', '--', file);
      return head;
    };
    const base = 'HEAD';
    for (const [file, content, entrypoint, symlink] of [
      ['.ofidd/config.json', '{}'],
      ['.ofidd/config.json', '../config', undefined, true],
      ['.ofidd/.gitignore', '../ignore', undefined, true],
      ['.ofidd/config.json/child', 'tree'],
      ['.ofidd/.gitignore/child', 'tree'],
      ['.ofidd/config.json/child', 'ordinary text', '.ofidd/config.json/child'],
      ['.ofidd/.gitignore/child', 'ordinary text', '.ofidd/.gitignore/child'],
      ['AGENTS.md', 'docs/OfIdD.md', undefined, true],
      ['.ofidd/.gitignore', 'runtime/\n'],
      ['AGENTS.md', 'Follow OFIDD.\n'],
      ['docs/guide.md', 'Follow OfIdD.\n', 'docs/guide.md'],
    ]) {
      const head = withFile(file, content, symlink);
      await assert.rejects(prepare({ base, head, entrypoint }), /[Ii]n-repo setup.*external mode/);
    }
    const ordinaryLink = withFile('AGENTS.md', 'docs/guide.md', true);
    const linkRun = await prepare({ base, head: ordinaryLink });
    assert.equal(read(linkRun.runDir, 'repo/AGENTS.md'), 'docs/guide.md');
    await score(linkRun.runDir, answers());
    const head = withFile('AGENTS.md', 'Ordinary project instructions.\n');
    const before = git('status', '--porcelain');
    const { runDir } = await prepare({ base, head });
    assert.equal(read(runDir, 'repo/AGENTS.md'), 'Ordinary project instructions.\n');
    await score(runDir, answers());
    assert.equal(git('status', '--porcelain'), before);
  });

  test('policy tracking requires an exact regular index entry', async t => {
    const { temp, git, state, name, prepare } = fixture(t);
    const file = '.ofidd/' + name;
    git('rm', '-q', '--', file);
    write(temp, file + '/nested', 'tracked descendant');
    git('add', '--', file);
    fs.rmSync(path.join(state, name), { recursive: true });
    write(state, name, policy);
    await assert.rejects(prepare(), /unsafe_change_tiering_policy/);
    fs.unlinkSync(path.join(state, name));
    fs.symlinkSync('config.json', path.join(state, name));
    git('add', '-A', '--', file);
    fs.unlinkSync(path.join(state, name));
    write(state, name, policy);
    await assert.rejects(prepare(), /unsafe_change_tiering_policy/);
  });
});
