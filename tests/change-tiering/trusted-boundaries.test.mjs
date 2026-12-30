import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { rollbackGraph, runRollbackCheck } from '../../skills/ofidd/scripts/run-rollback-check.mjs';
import { answers, fixture, policy, read, suiteOptions, write } from './fixtures.mjs';

const config = '.ofidd/config.json';
const mapping = '.ofidd/change-tiering-policy.json';
const script = '.ofidd/scripts/rollback-check.mjs';
const reply = result => answers(result.units.map(item => item.id));

function graphPaths(source, helpers = ['helper.mjs']) {
  const read = file => helpers.includes(file) ? Buffer.from('export {};') : null;
  return [...rollbackGraph('check.mjs', Buffer.from(source), mapping, undefined, read, true).keys()];
}

function commit(git, message) {
  git('add', '-A');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
}

describe('trusted governance boundaries', suiteOptions, () => {
  test('committed scoring ignores checkout, HEAD and index redirections after prepare', async t => {
    const { git, temp, prepare, score } = fixture(t);
    const original = JSON.parse(read(temp, config));
    const base = git('rev-parse', 'HEAD');
    for (const file of ['head.json', 'stage.json', 'live.json']) write(temp, file, file);
    write(temp, 'empty', '');
    const head = commit(git, 'ordinary data');
    const result = await prepare({ base, head });
    const check = async () => {
      const scored = await score(result.runDir, reply(result), { keepSnapshot: true });
      assert.deepEqual(scored.governanceModifiedFiles, []);
      assert.equal(scored.tier, 'low');
    };
    for (const value of ['', '{}']) {
      write(temp, mapping, value);
      await check();
    }
    const point = file => write(temp, config, { ...original, changeTieringPolicyFile: file });
    point('head.json');
    commit(git, 'unrelated checkout');
    point('stage.json');
    git('add', config);
    point('live.json');
    await check();
    const fresh = await prepare({ base, head });
    for (const file of ['head.json', 'stage.json', 'live.json']) assert.equal(read(fresh.runDir, 'repo/' + file), file);
    assert.equal(read(fresh.runDir, 'changes.patch'), read(result.runDir, 'changes.patch'));
  });

  test('empty, whitespace and empty-object policies mask only their paths', async t => {
    const { git, temp, prepare, score } = fixture(t);
    const base = git('rev-parse', 'HEAD');
    const files = { '.gitkeep': '', 'spaces.txt': ' \n', 'empty.json': '{}' };
    for (const [file, value] of Object.entries(files)) write(temp, file, value);
    for (const value of Object.values(files)) {
      write(temp, mapping, value);
      const head = commit(git, 'trivial policy');
      const result = await prepare({ base, head });
      assert.deepEqual(result.governanceModifiedFiles, [mapping]);
      const patch = read(result.runDir, 'changes.patch');
      assert.ok(!patch.includes(mapping));
      assert.ok(!fs.existsSync(path.join(result.runDir, 'repo', mapping)));
      for (const [file, data] of Object.entries(files)) {
        assert.equal(read(result.runDir, 'repo/' + file), data);
        assert.ok(patch.includes('b/' + file));
      }
      assert.equal(read(result.runDir, 'repo/packet.json'), '{}');
      assert.equal((await score(result.runDir, reply(result))).governanceModified, true);
    }
  });

  test('autonomy presence and each stage matter, while key order and unrelated fields do not', async t => {
    const { git, temp, prepare } = fixture(t, { config: null });
    const original = JSON.parse(read(temp, config));
    for (const [autonomy, changed] of [
      [{}, true], [{ issue: 'low' }, true], [{ issue: 'low', pr: 'medium' }, true],
      [{ issue: 'low', pr: 'medium', merge: 'none' }, true],
      [{ merge: 'none', pr: 'medium', issue: 'low' }, false], [undefined, true],
    ]) {
      write(temp, config, { ...original, autonomy });
      const result = await prepare({ base: 'HEAD' });
      assert.deepEqual(result.governanceModifiedFiles, changed ? [config] : []);
      commit(git, 'switch authority');
    }
  });

  test('both commands reject a dormant external binding at either committed endpoint', async t => {
    const { temp, git, state, env, prepare } = fixture(t, { external: true, rollback: true });
    const entrypoint = 'instructions.md';
    const noSetup = git('rev-parse', 'HEAD');
    const error = /In-repo setup.*takes precedence over external mode/;
    for (const file of [config, '.ofidd/.gitignore', entrypoint]) {
      write(temp, file, file === entrypoint ? 'Follow OfIdD.' : '{}');
      const withSetup = commit(git, 'add setup');
      fs.unlinkSync(path.join(temp, file));
      const removed = commit(git, 'remove setup');
      for (const scope of [{ base: withSetup }, { base: withSetup, head: removed }, { base: noSetup, head: withSetup }]) {
        await assert.rejects(prepare({ ...scope, entrypoint }), error);
        await assert.rejects(runRollbackCheck(temp, { ...scope, entrypoint, externalDir: state, env }), error);
      }
    }
    assert.deepEqual(fs.readdirSync(state).sort(), ['change-tiering-policy.json', 'config.json', 'scripts']);
  });

  test('reserved locations, entrypoint and template collisions fail before trusted code runs', async t => {
    const { git, temp, prepare } = fixture(t);
    const original = JSON.parse(read(temp, config));
    const forbidden = /trusted base.*collision|reserved.*trusted base/i;
    for (const [key, file, entrypoint] of [
      ['changeTieringPolicyFile', '.ofidd/prep/policy.json'],
      ['rollbackCheckScript', '.ofidd/runtime/check.mjs'],
      ['rollbackCheckScript', '.ofidd/nested/private.local.mjs'],
      ['changeTieringPolicyFile', '.ofidd/config.json'],
      ['changeTieringPolicyFile', 'guide.json', 'guide.json'],
      ['rollbackCheckScript', 'guide.mjs', 'guide.mjs'],
      ['changeTieringPolicyFile', 'managed.json'],
    ]) {
      write(temp, config, { ...original, templates: { 'managed.json': null }, [key]: file });
      if (file !== config) write(temp, file, file.endsWith('.json') ? policy : 'throw new Error("executed")');
      git('add', '-f', file);
      const base = commit(git, 'collision');
      await assert.rejects(runRollbackCheck(temp, { base, entrypoint }), forbidden);
      await assert.rejects(prepare({ base, entrypoint }), forbidden);
    }
  });

  test('files at ancestors or descendants of absent governance paths count, similar prefixes do not', async t => {
    const { git, temp, prepare, score } = fixture(t);
    const base = git('rev-parse', 'HEAD');
    fs.symlinkSync('../src', path.join(temp, '.ofidd/scripts'));
    write(temp, '.ofidd/scripts-copy', 'ordinary');
    const ancestor = await prepare({ base });
    assert.deepEqual(ancestor.governanceModifiedFiles, ['.ofidd/scripts']);
    fs.unlinkSync(path.join(temp, '.ofidd/scripts'));
    write(temp, script + '/child', 'shadow');
    write(temp, script + '.bak', 'ordinary');
    const head = commit(git, 'shadow with tree');
    const child = await prepare({ base, head });
    assert.deepEqual(child.governanceModifiedFiles, [script + '/child']);
    assert.deepEqual((await score(child.runDir, reply(child))).governanceModifiedFiles, [script + '/child']);
    fs.unlinkSync(path.join(temp, mapping));
    write(temp, mapping + '/child', '{"tier":"low"}');
    const replaced = await prepare({ base, head: commit(git, 'replace policy by tree') });
    assert.deepEqual(replaced.governanceModifiedFiles, [mapping, mapping + '/child', script + '/child']);
    assert.ok(!fs.existsSync(path.join(replaced.runDir, 'repo', mapping)));
    assert.doesNotMatch(read(replaced.runDir, 'changes.patch'), /"tier"/);
  });

  test('direct rollback requires the worktree root even with explicit files', async t => {
    const { temp } = fixture(t, { rollback: true });
    await assert.rejects(runRollbackCheck(path.join(temp, 'src'), { base: 'HEAD', files: [] }), /worktree root/);
  });

  test('auto-discovered check without config imports trusted siblings and always removes the private directory', async t => {
    const { temp, git, prepare, score } = fixture(t);
    const original = read(temp, config);
    fs.unlinkSync(path.join(temp, config));
    write(temp, script, `import { value } from './helper.mjs';
      import fs from 'node:fs';
      import { fileURLToPath } from 'node:url';
      export default ({files}) => {
        const dir = fileURLToPath(new URL('.', import.meta.url));
        if (fs.existsSync(dir + 'link.mjs')) throw new Error('symlink copied');
        if (files.includes('fail')) throw new Error('failed in ' + dir);
        return { required: true, reasons: [value, dir] };
      };`);
    write(temp, '.ofidd/scripts/helper.mjs', "export { value } from './nested/value.mjs';");
    write(temp, '.ofidd/scripts/nested/value.mjs', 'export const value = "trusted";');
    fs.symlinkSync('helper.mjs', path.join(temp, '.ofidd/scripts/link.mjs'));
    const base = commit(git, 'auto check');
    write(temp, config, original);
    write(temp, '.ofidd/scripts/helper.mjs', 'throw new Error("candidate helper")');
    const head = commit(git, 'candidate helper and config');
    const result = await runRollbackCheck(temp, { base, head });
    assert.equal(result.reasons[0], 'trusted');
    assert.ok(!fs.existsSync(result.reasons[1]));
    await assert.rejects(runRollbackCheck(temp, { base, files: ['fail'] }), error => {
      assert.match(error.message, /^failed in /);
      assert.ok(!fs.existsSync(error.message.slice('failed in '.length)));
      return true;
    });
    write(temp, script, "import { value } from './helper.mjs'; export default () => ({required:true, reasons:[value]});");
    write(temp, '.ofidd/scripts/helper.mjs', 'export const value = "trusted";');
    fs.unlinkSync(path.join(temp, config));
    const stableBase = commit(git, 'deterministic check');
    write(temp, config, original);
    write(temp, '.ofidd/scripts/helper.mjs', 'throw new Error("candidate helper")');
    const prepared = await prepare({ base: stableBase });
    assert.deepEqual(prepared.governanceModifiedFiles, [config, '.ofidd/scripts/helper.mjs']);
    assert.deepEqual((await score(prepared.runDir, reply(prepared))).rollback.reasons, ['trusted']);
  });

  test('custom checks retain their filename and exclude the policy from the materialized subtree', async t => {
    const { temp, git } = fixture(t);
    write(temp, config, { ...JSON.parse(read(temp, config)), changeTieringPolicyFile: 'checks/map.json', rollbackCheckScript: 'checks/check.mjs' });
    write(temp, 'checks/map.json', policy);
    write(temp, 'checks/other.json', { ...policy, dimensions: [policy.dimensions[0]] });
    write(temp, 'checks/check.mjs', `import fs from 'node:fs';
      export default () => ({ required: false, reasons: [JSON.stringify(fs.readdirSync(new URL('.', import.meta.url)))] });`);
    const base = commit(git, 'custom check');
    const result = await runRollbackCheck(temp, { base });
    assert.deepEqual(JSON.parse(result.reasons[0]), ['check.mjs']);
  });

  test('repo-root checks resolve a transitive helper graph without copying unrelated files', async t => {
    const { temp, git, prepare, score } = fixture(t);
    write(temp, config, { ...JSON.parse(read(temp, config)), rollbackCheckScript: 'check.mjs' });
    write(temp, 'check.mjs', `const quote = /['"]/;
      const quoted = name => /['"]/.test(name); import { value } from './helper.mjs';
      import './lib/\\x73ide.mjs';
      import fs from 'node:fs';
      import { fileURLToPath } from 'node:url';
      export default async ({ files }) => {
        if (files.some(name => /['"]/.test(name))) await import('./lib/conditional.mjs');
        const extra = \`value \${(await import('./lib/dynamic.mjs')).value}\`;
        const dir = fileURLToPath(new URL('.', import.meta.url));
        if (fs.existsSync(dir + 'unrelated.mjs')) throw new Error('copied unrelated file');
        return { required: true, reasons: files.includes('where') ? [dir] : [value, extra] };
      };`);
    write(temp, 'helper.mjs', "export { value } from './lib/reexport.mjs';");
    write(temp, 'lib/reexport.mjs', "export const value = 'base';");
    write(temp, 'lib/side.mjs', "import '../helper.mjs';");
    write(temp, 'lib/conditional.mjs', 'export {};');
    write(temp, 'lib/dynamic.mjs', "export const value = 'dynamic';");
    write(temp, 'unrelated.mjs', 'export {};');
    const base = commit(git, 'root check');
    const probe = await runRollbackCheck(temp, { base, files: ['where'] });
    assert.ok(!fs.existsSync(probe.reasons[0]));
    write(temp, 'unrelated.mjs', 'export default 42;');
    assert.equal((await prepare({ base })).governanceModified, false);
    for (const file of ['lib/conditional.mjs', 'lib/reexport.mjs', 'lib/dynamic.mjs', 'lib/side.mjs']) write(temp, file, 'throw Error("candidate");');
    const head = commit(git, 'helper edits');
    const result = await prepare({ base, head });
    assert.deepEqual(result.governanceModifiedFiles, ['lib/conditional.mjs', 'lib/dynamic.mjs', 'lib/reexport.mjs', 'lib/side.mjs']);
    assert.deepEqual(result.rollback.reasons, ['base', 'value dynamic']);
    assert.deepEqual((await score(result.runDir, reply(result))).governanceModifiedFiles, result.governanceModifiedFiles);
  });

  test('shared directories count only reachable helpers, including new candidate imports', async t => {
    const { temp, git, prepare } = fixture(t);
    write(temp, config, { ...JSON.parse(read(temp, config)), rollbackCheckScript: 'scripts/check.mjs' });
    write(temp, 'scripts/check.mjs', `// import './build.mjs';
      import { value } from '../lib/helper.mjs';
      export default () => ({ required: true, reasons: [value] });`);
    write(temp, 'lib/helper.mjs', "export const value = 'base';");
    const base = commit(git, 'shared script directory');
    write(temp, 'scripts/build.mjs', 'export default 42;');
    assert.deepEqual((await prepare({ base })).governanceModifiedFiles, []);
    write(temp, 'lib/helper.mjs', "export const value = 'candidate';");
    assert.deepEqual((await prepare({ base })).governanceModifiedFiles, ['lib/helper.mjs']);
    write(temp, 'scripts/check.mjs', "import './next.mjs';");
    write(temp, 'scripts/next.mjs', 'export {};');
    const expected = ['lib/helper.mjs', 'scripts/check.mjs', 'scripts/next.mjs'];
    assert.deepEqual((await prepare({ base })).governanceModifiedFiles, expected);
    const head = commit(git, 'new graph');
    git('checkout', '-q', base);
    assert.deepEqual((await prepare({ base, head })).governanceModifiedFiles, expected);
  });

  test('dedicated rollback directory covers helper-only edits and new siblings', async t => {
    const { temp, git, prepare } = fixture(t);
    write(temp, script, "import './helper.mjs'; export default () => ({required:false,reasons:[]});");
    write(temp, '.ofidd/scripts/helper.mjs', 'export {};');
    const base = commit(git, 'dedicated check');
    write(temp, '.ofidd/scripts/helper.mjs', 'throw Error("candidate");');
    const result = await prepare({ base });
    assert.deepEqual(result.governanceModifiedFiles, ['.ofidd/scripts/helper.mjs']);
    write(temp, '.ofidd/scripts/extra.mjs', 'export {};');
    assert.deepEqual((await prepare({ base })).governanceModifiedFiles, ['.ofidd/scripts/extra.mjs', '.ofidd/scripts/helper.mjs']);
  });

  for (const [name, relative] of [
    ['escaping the repository', '../../../outside.mjs'],
    ['a symlink', './link.mjs'],
    ['the policy', '../change-tiering-policy.json'],
  ]) test('trusted imports reject ' + name, async t => {
    const { temp, git } = fixture(t);
    write(temp, script, `import '${relative}'; export default () => ({required:false,reasons:[]});`);
    fs.symlinkSync('../../stable', path.join(temp, '.ofidd/scripts/link.mjs'));
    const base = commit(git, 'unsafe dependency');
    await assert.rejects(runRollbackCheck(temp, { base }), /unsafe trusted (rollback import|base file)/i);
  });

  test('control-flow regex and parenthesized literal imports preserve the rollback graph', async t => {
    const { temp, git, prepare } = fixture(t);
    write(temp, config, { ...JSON.parse(read(temp, config)), rollbackCheckScript: 'check.mjs' });
    write(temp, 'check.mjs', `if (Boolean(false)) /'/; import './helper.mjs';
      const api = { import: value => value };
      export default async () => ({
        required: true, reasons: [api.import((await import((('./dynamic.mjs')))).value)]
      });`);
    write(temp, 'helper.mjs', 'export {};');
    write(temp, 'dynamic.mjs', 'export const value = "trusted";');
    const base = commit(git, 'literal graph');
    write(temp, 'helper.mjs', 'throw Error("candidate");');
    write(temp, 'dynamic.mjs', 'throw Error("candidate");');
    const result = await prepare({ base });
    assert.deepEqual(result.rollback.reasons, ['trusted']);
    assert.deepEqual(result.governanceModifiedFiles, ['dynamic.mjs', 'helper.mjs']);
  });

  test('computed dynamic imports fail closed in both candidate and trusted checks', async t => {
    const { temp, git, prepare } = fixture(t);
    const base = git('rev-parse', 'HEAD');
    write(temp, script, `const helper = './helper.mjs';
      export default async () => {
        if (false) await import(helper);
        return { required: false, reasons: [] };
      };`);
    const head = commit(git, 'computed dependency');
    await assert.rejects(prepare({ base, head }), /non-literal.*import/i);
    await assert.rejects(runRollbackCheck(temp, { base: head }), /non-literal.*import/i);
  });

  test('ignored transitive helpers fail before trusted execution', async t => {
    const { temp, git, prepare } = fixture(t);
    write(temp, script, "import './helper.mjs'; export default () => ({ required: false, reasons: [] });");
    write(temp, '.ofidd/scripts/helper.mjs', "import '../../lib/ignored.mjs';");
    write(temp, 'lib/ignored.mjs', 'export {};');
    git('add', 'lib/ignored.mjs');
    write(temp, 'lib/.gitignore', '/ignored.mjs\n');
    const base = commit(git, 'ignored helper');
    fs.unlinkSync(path.join(temp, 'lib/.gitignore'));
    await assert.rejects(prepare({ base }), /ignored.*trusted base.*lib\/ignored.mjs/i);
  });

  test('spread imports remain visible while method names and escaped template text stay literal', async t => {
    const { temp, git, prepare } = fixture(t);
    write(temp, config, { ...JSON.parse(read(temp, config)), rollbackCheckScript: 'check.mjs' });
    write(temp, 'check.mjs', [
      'const api = { import(value) { return value; } };',
      'if (false) { const spread = { ...import(("./spread.mjs")) }; }',
      'export default async () => ({ required: true, reasons: [api.import((await import(`./\\${literal}.mjs`)).value)] });',
    ].join('\n'));
    write(temp, '${literal}.mjs', 'export const value = "literal";');
    write(temp, 'spread.mjs', 'export {};');
    const base = commit(git, 'literal and spread imports');
    write(temp, 'spread.mjs', 'export const changed = true;');
    const result = await prepare({ base });
    assert.deepEqual(result.rollback.reasons, ['literal']);
    assert.deepEqual(result.governanceModifiedFiles, ['spread.mjs']);
    write(temp, 'check.mjs', "const helper = './spread.mjs'; if (false) { const spread = { ...import(helper) }; }");
    await assert.rejects(prepare({ base }), /non-literal.*import/i);
  });

  test('block and declaration endings permit a regex before a helper import', () => {
    for (const prefix of [
      'if (false) {}', 'function f() {}', 'try {} catch {}', 'try {} finally {}', 'class C {}',
      'class C extends pkg.Base {}', 'for (;;) {}', 'for await (const item of [])', 'while (false) {}',
      'if (true) {} else {}', 'label: {}', 'switch (1) { case 1: {} }', 'do', 'export default',
    ]) {
      const source = prefix + " /'/;" + (prefix === 'do' ? ' while (false);' : '') + " import './helper.mjs';";
      assert.deepEqual(graphPaths(source), ['check.mjs', 'helper.mjs'], prefix);
    }
  });

  test('object and class methods named import are distinct from dynamic imports in statements', () => {
    for (const source of [
      'class C extends B { import(value) {} }', 'class C extends pkg.Base { static import(value) {} }',
      'const o = { child: { import(value) {} } };', 'const o = test ? { import(a) {} } : { import(b) {} };',
      'const o = test || { import(value) {} };', 'async function f() { return await { import(a) {} }; }',
      'function* f() { yield { import(a) {} }; }', 'function f() { throw { import(a) {} }; }',
      'const fn = () => ({ import(a) {} });', 'const test = !{ import(a) {} };', 'const arr = [{ import(value) {} }];',
    ]) assert.deepEqual(graphPaths(source), ['check.mjs'], source);
    for (const source of [
      'label: { await import(helper)\n{} }', 'label: { import(helper)\n{} }',
      'switch (kind) { case 1: { await import(helper)\n{} } }',
      'switch (kind) { default: { import(helper)\n{} } }',
      'const fn = async () => { await import(helper)\n{} };',
      'const fn = () => { import(helper)\n{} };', 'const fn = () => { label: { import(helper)\n{} } };',
    ]) assert.throws(() => graphPaths(source), /non-literal dynamic import/i, source);
  });

  test('division after an expression cannot conceal a dynamic import', () => {
    for (const value of ['function() {}', 'async function f() {}', 'class C {}', 'class extends pkg.Base {}', '{}']) {
      const source = 'const ratio = ' + value + ' / (await import(helper)) / 2;';
      assert.throws(() => graphPaths(source), /non-literal dynamic import/i, value);
      assert.deepEqual(graphPaths(source.replace('helper', '"./helper.mjs"')), ['check.mjs', 'helper.mjs']);
    }
  });

  test('switch clauses, object values, conditionals and template expressions preserve imports', () => {
    for (const clause of ['case 1: function f() {}', 'default: class C {}']) {
      const source = 'switch (1) { ' + clause + " /'/; } import './helper.mjs';";
      assert.deepEqual(graphPaths(source), ['check.mjs', 'helper.mjs']);
    }
    for (const value of ['function() {}', 'class C {}', '{}']) {
      const ratio = value + ' / (await import(helper)) / 2';
      for (const source of [
        'const text = `${' + ratio + '}`;', 'switch (1) { case ' + ratio + ': break; }',
        'const o = { item: ' + ratio + ' };', 'const result = condition ? 1 : ' + ratio + ';',
      ]) assert.throws(() => graphPaths(source), /non-literal dynamic import/i, source);
    }
  });

  test('arrow bodies and declarations allow regex statements before helper imports', () => {
    for (const declaration of [
      'const fn = () => {}', 'export default function () {}', 'export default class {}',
      'function α() {}', 'class α {}', 'class C extends Mixin(Base) {}', 'class C extends bases[0] {}',
      'class C extends (Base) {}', 'class C extends mixin({ prop: true }) {}',
    ]) assert.deepEqual(graphPaths(declaration + "\n/'/; import './helper.mjs';"), ['check.mjs', 'helper.mjs'], declaration);
  });

  test('member names and postfix operators preserve division and subsequent statement blocks', () => {
    for (const value of ['mod.default', 'obj?.default', 'obj.else', 'obj.do', 'a++', 'a--']) {
      for (const suffix of [' / (await import(helper)) / 2', '\n{ import(helper)\n{} }']) {
        assert.throws(() => graphPaths(value + suffix), /non-literal dynamic import/i, value + suffix);
      }
      assert.deepEqual(graphPaths(value + " / (await import('./helper.mjs')) / 2"), ['check.mjs', 'helper.mjs']);
    }
    for (const value of ['(() => {})', 'class extends (Base) {}', 'class α extends mixin(Base) {}', 'function α() {}']) {
      assert.throws(() => graphPaths('const x = ' + value + ' / (await import(helper)) / 2'), /non-literal dynamic import/i);
    }
  });

  test('class headers, consecutive methods and private identifiers preserve import boundaries', () => {
    for (const header of ['class α', 'class C extends Mixin(Base)', 'class C extends bases[0]',
      'const C = class extends (Base)', 'class C extends factory(class Inner {})']) {
      for (const member of ['constructor() {} import(path) {}', 'x = 1\n import(x) {}',
        '#import(x) {} run(x) { this.#import(x); }', 'import(x) {} import(y) {}']) {
        assert.deepEqual(graphPaths(header + ' { ' + member + ' }'), ['check.mjs'], header + member);
      }
    }
    assert.deepEqual(graphPaths('obj?.import(x); obj.import(y);'), ['check.mjs']);
    assert.throws(() => graphPaths('class C { x = import(helper) }'), /non-literal dynamic import/i);
  });

  test('a field named class cannot turn the next method or static block into a class body', () => {
    for (const member of ['method()', 'static', 'get value()']) {
      const source = 'class C { class\n' + member + " { import('./helper.mjs')\n{} } }";
      assert.deepEqual(graphPaths(source), ['check.mjs', 'helper.mjs']);
      assert.throws(() => graphPaths(source.replace("'./helper.mjs'", 'helper')), /non-literal dynamic import/i);
    }
    assert.deepEqual(graphPaths('class C { class\nimport(x) {} }'), ['check.mjs']);
    assert.deepEqual(graphPaths('class C { x = class D extends mixin(Base) { import(x) {} } }'), ['check.mjs']);
  });

  test('extends expressions keep their imports separate from class methods', () => {
    for (const base of ['function Base()', 'function()', 'function β()']) {
      const source = 'class C extends ' + base + " { import('./helper.mjs')\n{} } { import(path) {} }";
      assert.deepEqual(graphPaths(source), ['check.mjs', 'helper.mjs']);
      assert.throws(() => graphPaths(source.replace("'./helper.mjs'", 'helper')), /non-literal dynamic import/i);
    }
    assert.throws(() => graphPaths('class C { x = class extends import(helper) {} }'), /non-literal dynamic import/i);
    assert.throws(() => graphPaths('const x = a?.3:class {} / (await import(helper)) / 2;'), /non-literal dynamic import/i);
  });

  test('raw Unicode separators inside strings leave string contents opaque', () => {
    for (const separator of ['\u2028', '\u2029']) {
      for (const quote of ["'", '"']) {
        const source = 'const text = ' + quote + 'a' + separator + 'import(helper)' + quote + ';';
        assert.deepEqual(graphPaths(source + " import './helper.mjs';"), ['check.mjs', 'helper.mjs']);
      }
    }
  });

  test('line terminators end comments and separate yield and return from statement blocks', () => {
    for (const newline of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
      assert.deepEqual(graphPaths('// comment' + newline + "import './helper.mjs';"), ['check.mjs', 'helper.mjs']);
      for (const gap of [newline, ' /*' + newline + '*/ ']) {
        for (const prefix of ['function* g() { yield', 'function f() { return']) {
          assert.throws(() => graphPaths(prefix + gap + '{ import(helper)\n{} } }'), /non-literal dynamic import/i);
        }
      }
    }
  });

  test('hashbangs are opaque and permit an initial regex statement', () => {
    for (const hashbang of ['#!/usr/bin/env node', '#!/usr/bin/env -S node --import(x)']) {
      assert.deepEqual(graphPaths(hashbang + "\n/'/; import './helper.mjs';"), ['check.mjs', 'helper.mjs']);
    }
  });

  test('of starts an expression only as a loop separator', () => {
    for (const source of [
      'const of = 10; of / (await import(helper)) / 2;',
      'of\n{ import(helper)\n{} }', 'for (; of / (await import(helper)) / 2;) {}',
      'for (const x of of / (await import(helper)) / 2) {}',
      'for (let x = of / (await import(helper)) / 2; ; ) {}',
      'for (const x of fn(of / (await import(helper)) / 2)) {}',
    ]) assert.throws(() => graphPaths(source), /non-literal dynamic import/i, source);
    for (const prefix of ['for (const x of', 'for await (const x of', 'for (of of']) {
      assert.deepEqual(graphPaths(prefix + " /'/) {} import './helper.mjs';"), ['check.mjs', 'helper.mjs']);
    }
    assert.deepEqual(graphPaths('for (const x of { import(y) {} }) {}'), ['check.mjs']);
  });

  test('private field loop targets permit regex literals without hiding helper imports', () => {
    for (const pattern of ["/'/", '/import(helper)/']) {
      const source = 'class C { #slot; method() { for (this.#slot of ' + pattern + ".source) {} } } import './helper.mjs';";
      assert.deepEqual(graphPaths(source), ['check.mjs', 'helper.mjs']);
    }
  });

  test('decimal points and Unicode identifier escapes preserve import boundaries', () => {
    for (const number of ['1.', '1.e4', '0x1f', '0b11', '0o77']) {
      assert.deepEqual(graphPaths(number + "\nimport('./helper.mjs');"), ['check.mjs', 'helper.mjs']);
    }
    for (const name of ['\\u0043', '\\u{43}', 'A\\u0043']) {
      assert.deepEqual(graphPaths('class ' + name + ' { import(x) {} }'), ['check.mjs']);
      assert.throws(() => graphPaths('const x = function ' + name + '() {} / (await import(helper)) / 2;'),
        /non-literal dynamic import/i);
    }
  });

  test('only static module declarations take quoted from specifiers', () => {
    for (const source of [
      'const from = String.raw; from`./assets/`;', 'from\n"./assets/";',
      'const obj = { from: 1 }; obj.from\n"./assets/";', 'export default from\n"./assets/";',
    ]) assert.deepEqual(graphPaths(source), ['check.mjs']);
    for (const clause of [
      'import from from', 'import d, { x as y } from', 'import d, * as ns from', 'import * as ns from',
      'export { default as x } from', 'export * from', 'export * as ns from', 'export * as "label" from',
    ]) assert.deepEqual(graphPaths(clause + ' "./helper.mjs";'), ['check.mjs', 'helper.mjs'], clause);
    for (const escape of ['X68', 'U0068']) {
      const file = escape + 'elper.mjs';
      assert.deepEqual(graphPaths("import './\\" + file + "';", [file]), ['check.mjs', file]);
    }
    assert.deepEqual(graphPaths("import './\\x68\\u0065\\u{6C}per.mjs';"), ['check.mjs', 'helper.mjs']);
  });

  test('static specifier line breaks permit subsequent regex statements', () => {
    for (const clause of ["import './helper.mjs'", "export * from './helper.mjs'", "import { x } from './helper.mjs'"]) {
      const helpers = ['helper.mjs', 'helper2.mjs'];
      assert.deepEqual(graphPaths(clause + "\n/'/; import './helper2.mjs';", helpers), ['check.mjs', ...helpers]);
    }
    assert.throws(() => graphPaths("const a = 'text'\n/ (await import(helper)) / 2;"), /non-literal dynamic import/i);
  });

  test('line breaks and control statements distinguish regex statements from division', () => {
    for (const prefix of ['const x = 1 + async\nfunction f() {}', 'debugger', 'break', 'continue', 'break label', 'continue label']) {
      const source = "label: for (;;) { " + prefix + "\n/'/; } import './helper.mjs';";
      assert.deepEqual(graphPaths(source), ['check.mjs', 'helper.mjs'], prefix);
    }
    for (const prefix of ['obj.for\nawait (x)', 'obj?.for\nawait (x)', 'obj.break', 'obj.continue', 'obj.debugger']) {
      assert.throws(() => graphPaths(prefix + '\n/ (await import(helper)) / 2;'), /non-literal dynamic import/i);
    }
  });

  test('object-valued extends expressions and keyword fields preserve method boundaries', () => {
    for (const base of ['{ Base: Object }.Base', 'new { Base: Object }.Base', 'obj.extends']) {
      assert.deepEqual(graphPaths('class C extends ' + base + ' { import(x) {} }'), ['check.mjs']);
      assert.throws(() => graphPaths('class C extends ' + base + ' { method() { import(helper)\n{} } }'),
        /non-literal dynamic import/i);
    }
    for (const name of ['default', 'new', 'return', 'extends', 'new\ndefault']) {
      const field = 'class C { ' + name + '\nclass\nstatic { import(helper)\n{} } }';
      assert.throws(() => graphPaths(field), /non-literal dynamic import/i, field);
    }
    assert.deepEqual(graphPaths('class C { x = new\nclass { import(x) {} } }'), ['check.mjs']);
  });

  test('extends member access before a class field preserves imports in a static block', () => {
    for (const value of ['obj.extends', 'obj?.extends']) {
      const source = 'class C { x = ' + value + '\nclass\nstatic { import(helper)\n{} } }';
      assert.throws(() => graphPaths(source), /non-literal dynamic import/i);
      assert.deepEqual(graphPaths(source.replace('helper', "'./helper.mjs'")), ['check.mjs', 'helper.mjs']);
    }
  });

  test('a re-exported class name cannot turn a later nested block into a class body', () => {
    const source = "export { class as extends } from './other.mjs'; { { import(helper)\n{} } }";
    const helpers = ['other.mjs', 'helper.mjs'];
    assert.throws(() => graphPaths(source, helpers), /non-literal dynamic import/i);
    assert.deepEqual(graphPaths(source.replace('helper', "'./helper.mjs'"), helpers), ['check.mjs', ...helpers]);
  });

  test('a regex after an uninitialized declaration leaves subsequent imports visible', () => {
    for (const keyword of ['let', 'var']) {
      const source = keyword + " matched\n/'/.test(files[0]) && (matched = await import('./helper.mjs'));";
      assert.deepEqual(graphPaths(source), ['check.mjs', 'helper.mjs']);
      for (const prefix of ['obj.', 'obj?.']) {
        const division = prefix + keyword + '\nmatched\n/ (await import(helper)) / 2;';
        assert.throws(() => graphPaths(division), /non-literal dynamic import/i);
      }
    }
  });

  test('prefix updates preserve object methods and division inside property values', () => {
    assert.deepEqual(graphPaths('++{ import(helper) {}, x: 1 }.x;'), ['check.mjs']);
    for (const value of ['{}', 'function () {}', 'class {}']) {
      const source = '++{ a: ' + value + ' / (await import(helper)) / 2, x: 1 }.x;';
      assert.throws(() => graphPaths(source), /non-literal dynamic import/i, source);
    }
    assert.deepEqual(graphPaths("--{ a: {} / (await import('./helper.mjs')) / 2, x: 1 }.x;"), ['check.mjs', 'helper.mjs']);
  });

  test('regex operands of prefix updates cannot hide later imports', () => {
    for (const source of [
      'let a = ++/`/.lastIndex;\nimport(helper);\n// `',
      '{ ++/`/.lastIndex; import(helper); } // `',
      'if (1) ++/`/.lastIndex;\nimport(helper);\n// `',
      'function f() {} ++/`/.lastIndex;\nimport(helper);\n// `',
    ]) assert.throws(() => graphPaths(source), /non-literal dynamic import/i, source);
    assert.deepEqual(graphPaths("++/`/.lastIndex;\nimport './helper.mjs';\n// `"), ['check.mjs', 'helper.mjs']);
  });

  for (const keyword of ['let', 'var']) {
    test(keyword + ' lists permit a regex after an uninitialized trailing binding', () => {
      for (const bindings of [
        'matched, reason', 'matched = false, reason', 'first, matched = false, reason',
        'matched = fn(1, 2), reason', 'matched =\n false,\n reason', 'matched\n, reason',
        'matched = (() => { let x, y; return x; })(), reason',
        'matched = function fn()\n{}, reason', 'matched = class\nC {}, reason', 'matched = () =>\n{}, reason',
      ]) {
        const declaration = keyword + ' ' + bindings + '\n';
        for (const regex of ["/'/", '/^migrations\\//', '/import(helper)/']) {
          const source = declaration + regex + ".test(files[0]) && (matched = await import('./helper.mjs'));";
          assert.deepEqual(graphPaths(source), ['check.mjs', 'helper.mjs'], source);
        }
      }
    });

    test(keyword + ' retains bindings across prefix updates, destructuring and continued initializers', () => {
      for (const bindings of [
        ' a = ++\ncount, reason', ' a = --\ncount, reason', '\n{ a } = obj, reason',
        ' a = ++{ x: 1 }\n.x, reason', ' a = --{ x: 1 }\n.x, reason',
        ' a = ++function () {}\n.x, reason', ' a = ++class {}\n.x, reason',
        ' C = class extends class {}\n{}, reason', ' C = class extends function () {}\n{}, reason',
        ' a = () => {}\n, reason', ' a = flag ? () => {}\n: fn, reason',
        ' a = yield\n, reason', ' a = flag ? yield\n: x, reason', ' a = obj?.yield\n(x), reason',
      ]) {
        const source = 'async function* g() { ' + keyword + bindings +
          "\n/import(helper)/.test(files[0]) && (reason = await import('./helper.mjs')); }";
        assert.deepEqual(graphPaths(source), ['check.mjs', 'helper.mjs'], source);
      }
    });

    test(keyword + ' ends initializers before new statements after arrows, yield and postfix updates', () => {
      const division = '\n/ (await import(helper)) / 2;';
      for (const end of ['() => {}', 'yield', 'x++', 'x--']) {
        for (const statement of ['(x)', '[x]', '`text`']) {
          const source = 'async function* g() { ' + keyword + ' a = ' + end + '\n' + statement + ', y' + division + ' }';
          assert.throws(() => graphPaths(source), /non-literal dynamic import/i, source);
          assert.deepEqual(graphPaths(source.replace('helper', "'./helper.mjs'")), ['check.mjs', 'helper.mjs'], source);
        }
      }
      const source = 'class C { #x; async m() { ' + keyword + ' a = 1\n#x in this, y' + division + ' } }';
      assert.throws(() => graphPaths(source), /non-literal dynamic import/i);
      assert.deepEqual(graphPaths(source.replace('helper', "'./helper.mjs'")), ['check.mjs', 'helper.mjs']);
    });

    test(keyword + ' lists preserve division in initializers and subsequent expressions', () => {
      const division = '\n/ (await import(helper)) / 2';
      for (const source of [
        keyword + ' a = 1, b = 2' + division, keyword + ' a, b\n= value' + division,
        keyword + ' a, b = fn(x, y' + division + ')', keyword + ' a, b; x, y' + division,
        keyword + ' a, b\nx, y' + division, keyword + ' a = 1\nx, y' + division,
        keyword + ' a = 1\n42, y' + division, keyword + ' a, b\n`text`, y' + division,
        '{ ' + keyword + ' a, b } { x, y' + division + ' }',
        keyword + ' a = 1, b = 2\n{}\n(x), y' + division,
        keyword + ' a = 1, b = obj.class\nx, y' + division,
        keyword + ' a = 1, b = obj?.function\nx, y' + division,
        'obj.' + keyword + '\nmatched, reason' + division, 'obj?.' + keyword + '\nmatched, reason' + division,
        'const data = { ' + keyword + ': 1, b: 2 }; x, y' + division,
      ]) {
        assert.throws(() => graphPaths(source), /non-literal dynamic import/i, source);
        assert.deepEqual(graphPaths(source.replace('helper', "'./helper.mjs'")), ['check.mjs', 'helper.mjs'], source);
      }
    });
  }

  test('specifier line continuations resolve the same literal helper', () => {
    for (const newline of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
      for (const quote of ["'", '"', '`']) {
        const specifier = quote + './hel\\' + newline + 'per.mjs' + quote;
        const source = quote === '`' ? 'import(' + specifier + ')' : 'import ' + specifier;
        assert.deepEqual(graphPaths(source), ['check.mjs', 'helper.mjs']);
      }
    }
  });
});
