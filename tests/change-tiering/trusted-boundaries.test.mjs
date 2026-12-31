import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { rollbackGraph, runRollbackCheck } from '../../skills/ofidd/scripts/run-rollback-check.mjs';
import { answers, commit, fixture, policy, read, suiteOptions, write } from './fixtures.mjs';

const config = '.ofidd/config.json';
const mapping = '.ofidd/change-tiering-policy.json';
const script = '.ofidd/scripts/rollback-check.mjs';
const reply = result => answers(result.units.map(item => item.id));

function graphPaths(source, helpers = ['helper.mjs']) {
  const read = file => helpers.includes(file) ? Buffer.from('export {};') : null;
  return [...rollbackGraph('check.mjs', Buffer.from(source), mapping, undefined, read, true).keys()];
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

  test('skill preferences and key order do not change governance', async t => {
    const { git, temp, prepare, score } = fixture(t);
    const original = JSON.parse(read(temp, config));
    const sha = 'sha256:' + 'a'.repeat(64);
    const withGovernance = {
      ...original,
      templates: { 'a.md': null, 'b.md': sha },
      tracker: { name: 'Team', keyPrefixes: ['ENG'], keySeparator: '-' },
      hygiene: { ignore: ['vendor/**'], checks: { 'doc-headers': { exempt: ['prompts/*.md'] } } },
    };
    write(temp, config, withGovernance);
    commit(git, 'seed tracker, templates, and hygiene');
    for (const nextConfig of [
      { ...withGovernance, skills: { alpha: 'enabled', beta: 'declined' } },
      {
        skills: { beta: 'declined', alpha: 'enabled' },
        hygiene: { checks: { 'doc-headers': { exempt: ['prompts/*.md'] } }, ignore: ['vendor/**'] },
        tracker: { keySeparator: '-', keyPrefixes: ['ENG'], name: 'Team' },
        templates: { 'b.md': sha, 'a.md': null },
        host: original.host,
        ref: original.ref,
        version: original.version,
      },
      { ...withGovernance, skills: undefined },
    ]) {
      write(temp, config, nextConfig);
      const result = await prepare({ base: 'HEAD' });
      assert.deepEqual(result.governanceModifiedFiles, []);
      assert.equal(result.governanceModified, false);
      const scored = await score(result.runDir, reply(result));
      assert.equal(scored.tier, 'low');
      assert.deepEqual(scored.reasons, []);
      commit(git, 'update skill preferences or key order');
    }
  });

  test('adding hygiene, tracker, templates, rulesFile, rules doc, policy, or rollback floors tier to high', async t => {
    const { git, temp, prepare, score } = fixture(t);
    const original = JSON.parse(read(temp, config));
    const shaA = 'sha256:' + 'a'.repeat(64);
    write(temp, '.ofidd/rules.md', '# Default rules\n');
    write(temp, 'docs/gov-rules.md', '# Custom rules\n');
    const base = commit(git, 'seed rules');

    const cases = [
      ['hygiene add', { [config]: { ...original, hygiene: { ignore: ['vendor/**'] } } }, [config], true],
      ['hygiene check exempt', { [config]: { ...original, hygiene: { checks: { 'doc-headers': { exempt: ['prompts/*.md'] } } } } }, [config], false],
      ['tracker add', { [config]: { ...original, tracker: { name: 'Issues', keyPrefixes: ['ENG'] } } }, [config], true],
      ['templates add', { [config]: { ...original, templates: { ...original.templates, 'docs/stub.md': shaA } } }, [config], true],
      ['rulesFile config', { [config]: { ...original, rulesFile: 'docs/gov-rules.md' } }, [config], false],
      ['default rules edit', { '.ofidd/rules.md': '# Updated rules\n' }, ['.ofidd/rules.md'], true],
      ['policy edit', { [mapping]: { ...policy, protectedPaths: [] } }, [mapping], false],
      ['rollback check add', { [script]: 'export default () => ({ required: false, reasons: [] });' }, [script], false],
    ];
    for (const [label, updates, expectedFiles, committed] of cases) {
      git('reset', '--hard', base);
      if (fs.existsSync(path.join(temp, script))) fs.unlinkSync(path.join(temp, script));
      for (const [file, content] of Object.entries(updates)) write(temp, file, content);
      const scope = committed ? { base, head: commit(git, label) } : { base };
      const prepared = await prepare(scope);
      assert.equal(prepared.governanceModified, true, label);
      assert.deepEqual(prepared.governanceModifiedFiles, expectedFiles, label);
      const scored = await score(prepared.runDir, reply(prepared));
      assert.equal(scored.governanceModified, true, label);
      assert.deepEqual(scored.governanceModifiedFiles, expectedFiles, label);
      assert.equal(scored.tier, 'high', label);
      assert.deepEqual(scored.reasons, ['governance_modified'], label);
    }
  });

  test('editing or removing hygiene, tracker, rulesFile, templates, or custom rules doc floors tier to high across worktree and committed ranges', async t => {
    const { git, temp, prepare, score } = fixture(t);
    const original = JSON.parse(read(temp, config));
    const shaA = 'sha256:' + 'a'.repeat(64);
    const shaB = 'sha256:' + 'b'.repeat(64);
    write(temp, 'docs/gov-rules.md', '# Custom rules\n');
    write(temp, 'docs/alt-rules.md', '# Alternate rules\n');
    const full = {
      ...original,
      rulesFile: 'docs/gov-rules.md',
      tracker: { name: 'Issues', keyPrefixes: ['ENG'] },
      templates: { 'template.md': null, 'docs/managed.md': shaA },
      hygiene: { ignore: ['vendor/**'], checks: { 'doc-headers': { exempt: ['prompts/*.md'] } } },
    };
    write(temp, config, full);
    const fullBase = commit(git, 'configure full governance');
    const mutations = [
      ['hygiene edit', { [config]: { ...full, hygiene: { ignore: ['third_party/**'] } } }, [config], false],
      ['hygiene remove', { [config]: { ...full, hygiene: undefined } }, [config], true],
      ['tracker edit', { [config]: { ...full, tracker: { name: 'Issues', keyPrefixes: ['OPS'] } } }, [config], false],
      ['tracker remove', { [config]: { ...full, tracker: undefined } }, [config], true],
      ['rulesFile edit', { [config]: { ...full, rulesFile: 'docs/alt-rules.md' } }, [config], false],
      ['rulesFile remove', { [config]: { ...full, rulesFile: undefined } }, [config], true],
      ['templates edit digest', { [config]: { ...full, templates: { 'template.md': null, 'docs/managed.md': shaB } } }, [config], false],
      ['templates remove entry', { [config]: { ...full, templates: { 'template.md': null } } }, [config], true],
      ['custom rulesFile doc edit', { 'docs/gov-rules.md': '# Tightened custom rules\n' }, ['docs/gov-rules.md'], true],
    ];
    for (const [label, updates, expectedFiles, committed] of mutations) {
      git('reset', '--hard', fullBase);
      for (const [file, content] of Object.entries(updates)) write(temp, file, content);
      const scope = committed ? { base: fullBase, head: commit(git, label) } : { base: fullBase };
      const prepared = await prepare(scope);
      assert.equal(prepared.governanceModified, true, label);
      assert.deepEqual(prepared.governanceModifiedFiles, expectedFiles, label);
      const scored = await score(prepared.runDir, reply(prepared));
      assert.equal(scored.governanceModified, true, label);
      assert.deepEqual(scored.governanceModifiedFiles, expectedFiles, label);
      assert.equal(scored.tier, 'high', label);
      assert.deepEqual(scored.reasons, ['governance_modified'], label);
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

  test('rollbackGraph delegates module syntax, escapes, regex boundaries and errors to esm.mjs', () => {
    for (const [label, source, helpers, expected] of [
      ['hashbang and regex before static import', "#!/usr/bin/env node\nif (false) {} /'/; import './helper.mjs';", ['helper.mjs'], ['check.mjs', 'helper.mjs']],
      ['re-export and cooked escapes with line continuation', "export * from './\\x68el\\\nper.mjs';", ['helper.mjs'], ['check.mjs', 'helper.mjs']],
      ['object and class methods named import are ignored', 'class C { import(x) {} } const o = { import(y) {} }; obj?.import(z);', ['helper.mjs'], ['check.mjs']],
      ['division after expression finds literal dynamic import', 'const x = ok ? 1 : class {} / (await import("./helper.mjs")) / 2;', ['helper.mjs'], ['check.mjs', 'helper.mjs']],
    ]) {
      assert.deepEqual(graphPaths(source, helpers), expected, label);
    }
    for (const source of [
      'const x = ok ? 1 : function() {} / (await import(helper)) / 2;',
      'class C { x = import(helper) }',
      'function f() { return\n{ import(helper)\n{} } }',
    ]) {
      assert.throws(() => graphPaths(source), /non-literal dynamic import/i, source);
    }
    assert.throws(() => graphPaths('import "./helper.mjs"; export const = 1;'), SyntaxError);
  });
});
