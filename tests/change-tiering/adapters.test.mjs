import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hasOfiddGitignoreRules, isIgnoredByGitignore, loadProjectSchemas, parseGitignoreRules } from '../../skills/ofidd/scripts/inspect-setup.mjs';
import { isPathIgnoredAcrossGitignores } from '../../skills/ofidd/scripts/utils/gitignore.mjs';
import { rollbackGraph, runRollbackCheck } from '../../skills/ofidd/scripts/run-rollback-check.mjs';
import { fixture, write } from './fixtures.mjs';
import { parse } from '../../skills/ofidd/scripts/utils/vendor/acorn.mjs';
import { relativeImports } from '../../skills/ofidd/scripts/utils/esm.mjs';

test('ignore metadata and matching are isolated from Git and the working directory', () => {
  const rules = parseGitignoreRules('\uFEFF# comment\r\n/.ofidd/  \r!cache/keep\r\\!literal\nname\\  \n');
  assert.deepEqual(rules.map(({ raw, negated, dirOnly, anchored }) => [raw, negated, dirOnly, anchored]), [
    ['.ofidd', false, true, true], ['cache/keep', true, false, true],
    ['\\!literal', false, false, false], ['name\\ ', false, false, false],
  ]);
  assert.equal(hasOfiddGitignoreRules(rules), true);
  assert.equal(isIgnoredByGitignore(rules, '.ofidd'), false);
  assert.equal(isIgnoredByGitignore(rules, '.ofidd', { isDir: true }), true);
  assert.equal(isIgnoredByGitignore(rules, 'nested/.ofidd/config.json'), false);
  assert.equal(isIgnoredByGitignore(rules, '.OFIDD/config.json'), false);
  assert.equal(isIgnoredByGitignore(rules, '.OFIDD/config.json', { caseInsensitive: true }), true);
  assert.equal(isIgnoredByGitignore(rules, 'nested/!literal'), true);
  assert.equal(isIgnoredByGitignore(rules, 'name '), true);
  assert.equal(isIgnoredByGitignore(parseGitignoreRules('*.JS', { caseInsensitive: true }), 'a.js'), true);
});

test('nested ignores respect directory scope, ancestor exclusions and re-inclusion', () => {
  const levels = [
    { dir: '', rules: parseGitignoreRules('*.log\nblocked/\nsub/open/\n') },
    { dir: 'blocked', rules: parseGitignoreRules('!keep.log') },
    { dir: 'sub', rules: parseGitignoreRules('!open/\n!/keep.log\nleaf/\n') },
    { dir: 'sub/open', rules: parseGitignoreRules('!keep.log') },
    { dir: '[x]*', rules: parseGitignoreRules('*.tmp') },
  ];
  for (const file of ['blocked/keep.log', 'sub/nested/keep.log', 'sub/a/leaf/x', '[x]*/a.tmp', 'sub/open/b.log']) {
    assert.equal(isPathIgnoredAcrossGitignores(levels, file), true, file);
  }
  for (const file of ['sub/keep.log', 'sub/open/keep.log', 'sub/open/foo', 'leaf/x', 'xxx/a.tmp']) {
    assert.equal(isPathIgnoredAcrossGitignores(levels, file), false, file);
  }
});

test('unsupported POSIX classes, collation and equivalence fail explicitly', () => {
  for (const pattern of ['[[:alpha:]]', '[a[.ch.]]', '![x[=e=]]']) {
    assert.throws(() => parseGitignoreRules(pattern), { code: 'UNSUPPORTED_GITIGNORE_SYNTAX' });
  }
  assert.doesNotThrow(() => parseGitignoreRules('# [[:alpha:]]\n\\[[:alpha:]]'));
});

test('module graph uses cooked literal values and visits nested imports without executing code', () => {
  const source = [
    '#!/usr/bin/env node', 'throw Error("never execute");', 'import "node:fs";',
    'import "./a.mjs"; export * from "../b.mjs"; export { c } from "./c.mjs";',
    'import((`./d\\u002emjs`), { with: { type: import("./e.mjs") } });',
    'const s = /import(x)/; const o = { import(x) {} };',
  ].join('\n');
  assert.deepEqual(relativeImports(source), ['./a.mjs', '../b.mjs', './c.mjs', './d.mjs', './e.mjs']);
  for (const value of ['function() {}', 'class {}']) {
    assert.deepEqual(relativeImports('const x = ok ? 1 : ' + value + ' / (await import("./f")) / 2'), ['./f']);
  }
});

test('computed imports in unreachable branches and invalid modules fail closed', () => {
  for (const value of ['name', '42', 'null', '`./${name}`', '"./a" + ".js"', '("./a", "./b")']) {
    assert.throws(() => relativeImports('if (false) import(' + value + ')'), /non-literal dynamic import/i);
  }
  assert.throws(() => relativeImports('import("./good"); export const = 1;'), SyntaxError);
});

test('imported JSON is a validated graph leaf and remains subject to policy exclusions', () => {
  const { policySchema } = loadProjectSchemas();
  const source = Buffer.from("import data from './data.json' with { type: 'json' };");
  const graph = (text, policy = 'policy.json') =>
    rollbackGraph('check.mjs', source, policy, policySchema, () => Buffer.from(text), true);
  const data = '{"text":"import(helper)"}';
  assert.deepEqual([...graph(data).keys()], ['check.mjs', 'data.json']);
  assert.throws(() => graph('{"bad":}'), SyntaxError);
  assert.throws(() => graph(data, 'data.json'), /unsafe trusted rollback import/);
});

test('only the initial BOM is stripped, even if preceding lines were comments or blank', () => {
  const rules = parseGitignoreRules('\uFEFF# comment\r\n\r\n\uFEFFfoo\nrollback-check.mjs\n\uFEFF!rollback-check.mjs');
  assert.equal(isIgnoredByGitignore(rules, 'foo'), false);
  for (const file of ['\uFEFFfoo', 'rollback-check.mjs', '\uFEFF!rollback-check.mjs']) {
    assert.equal(isIgnoredByGitignore(rules, file), true, file);
  }
});

test('a later BOM cannot unignore the committed rollback script', async t => {
  const { git, temp } = fixture(t, { rollback: true });
  write(temp, '.gitignore', 'rollback-check.mjs\n\uFEFF!rollback-check.mjs\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'ignore the tracked rollback script');
  const script = '.ofidd/scripts/rollback-check.mjs';
  assert.equal(git('check-ignore', '--no-index', '--', script), script);
  write(temp, '.gitignore', '');
  await assert.rejects(runRollbackCheck(temp, { base: 'HEAD' }), /Ignored file in trusted base: .*rollback-check\.mjs/);
});

test('line breaks in directory names cannot split a rule or inject a negation', () => {
  for (const newline of ['\n', '\r\n']) {
    for (const [dir, root, nested] of [
      ['a' + newline + 'b', '', 'helper.mjs'],
      [['x', '!helper.mjs', 'y'].join(newline), '*.mjs', 'unrelated'],
    ]) {
      const levels = [{ dir: '', rules: parseGitignoreRules(root) }, { dir, rules: parseGitignoreRules(nested) }];
      assert.equal(isPathIgnoredAcrossGitignores(levels, dir + '/helper.mjs'), true, JSON.stringify(dir));
    }
  }
});

test('legacy JSON assertions use the module attribute grammar and respect line terminators', () => {
  for (const clause of ['import data from', 'import', 'export { default as data } from', 'export * from']) {
    const prefix = clause + " './data.json'";
    const valid = prefix + " /* comment */ assert { type: 'json' };";
    assert.deepEqual(relativeImports(valid), ['./data.json']);
    assert.throws(() => relativeImports(valid + ' import(name)'), /non-literal dynamic import/i);
    for (const invalid of ["\nassert { type: 'json' }", " /*\n*/ assert { type: 'json' }",
      ' assert { type: name }', " assert { type: 'json', type: 'json' }", " a\\u0073sert { type: 'json' }"]) {
      assert.throws(() => relativeImports(prefix + invalid), SyntaxError, invalid);
    }
    assert.deepEqual(relativeImports(prefix + '\nassert(ok);'), ['./data.json']);
  }
});

test('distributed scripts only import built-ins and relative modules', () => {
  const root = fileURLToPath(new URL('../../skills/ofidd/scripts/', import.meta.url));
  const imports = new Set(['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ImportExpression']);
  for (const file of fs.readdirSync(root, { recursive: true }).filter(name => name.endsWith('.mjs'))) {
    const code = fs.readFileSync(path.join(root, file), 'utf8');
    function visit(node) {
      if (!node?.type) return;
      if (file === 'utils/vendor/ajv.mjs') {
        assert.ok(!(node.source && imports.has(node.type)), 'Ajv must be fully bundled');
        assert.ok(node.type !== 'Identifier' || node.name !== 'require', 'Ajv must not depend on CommonJS');
      }
      if (node.source && imports.has(node.type)) {
        const source = node.source;
        const specifier = source.type === 'TemplateLiteral' && !source.expressions.length
          ? source.quasis[0].value.cooked : source.value;
        const workerLoad = file === 'rollback-check-worker.mjs' && node.type === 'ImportExpression' &&
          code.slice(source.start, source.end) === 'pathToFileURL(absTarget).href';
        if (!workerLoad) assert.match(specifier, /^(?:node:|\.\.?\/)/, file + ': ' + code.slice(node.start, node.end));
      }
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) child.forEach(visit);
        else if (child?.type) visit(child);
      }
    }
    visit(parse(code, { ecmaVersion: 'latest', sourceType: 'module' }));
  }
});
