import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { settleChecks } from '../../scripts/settle-checks.mjs';
import { inspectSetup, loadProjectSchemas, validateAgainstSchema } from '../../skills/ofidd/scripts/inspect-setup.mjs';
import { DEFAULT_TEMPLATES_DIR, loadCanonicalTemplates } from '../../skills/ofidd/scripts/render-templates.mjs';
import { validateAgainstSchema as validate, validateIssueTemplateStructure } from '../../skills/ofidd/scripts/utils/schema.mjs';
import { fixture } from './fixtures.mjs';
import Ajv2020 from '../../skills/ofidd/scripts/utils/vendor/ajv.mjs';

function copyTemplates(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofidd-schemas-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(DEFAULT_TEMPLATES_DIR, dir, { recursive: true });
  return dir;
}

test('inspection re-exports the adapter and property validators use root definitions and sibling constraints', () => {
  assert.equal(validateAgainstSchema, validate);
  const { mainSchema: root } = loadProjectSchemas();
  for (const [schema, good, bad] of [
    [root.$defs.repoRelPath, 'docs/rules.md', '../rules.md'],
    [root.properties.ref, 'v1.2.3', 'main'],
    [root.properties.rollbackCheckScript, 'check.mjs', '../check.mjs'],
    [root.properties.rollbackCheckScript, 'check.mjs', 'check.js'],
    [root.properties.changeTieringPolicyFile, 'policy.json', '.git/policy.json'],
    [root.properties.changeTieringPolicyFile, 'policy.json', 'policy.yml'],
  ]) {
    assert.deepEqual(validate(good, schema, root), { valid: true, errors: [] });
    assert.match(validate(bad, schema, root, 'option').errors[0], /^option: must (?:not match|match pattern)/);
  }
});

test('reloaded schemas reuse compiled content and isolate changed definitions', t => {
  const dir = copyTemplates(t);
  const file = path.join(dir, 'ofidd.schema.json');
  const root = { $defs: { word: { const: 'first' } }, properties: { choice: { $ref: '#/$defs/word' } } };
  fs.writeFileSync(file, JSON.stringify(root));
  const check = () => {
    const { mainSchema } = loadProjectSchemas(dir);
    return validate('first', mainSchema.properties.choice, mainSchema);
  };
  const compile = t.mock.method(Ajv2020.prototype, 'compile');
  assert.ok(check().valid);
  const count = compile.mock.callCount();
  assert.ok(count > 0);
  assert.ok(check().valid);
  assert.equal(compile.mock.callCount(), count);
  root.$defs.word.const = 'second';
  fs.writeFileSync(file, JSON.stringify(root));
  assert.deepEqual(check().errors, ['$: must equal "second"']);
  assert.ok(compile.mock.callCount() > count);
});

test('unknown keywords and asynchronous schemas cannot pass as successful validations', () => {
  assert.throws(() => validate({}, { unknownKeyword: true }), /Unsupported JSON Schema keyword "unknownKeyword" at \$/);
  for (const name of ['constructor', 'toString', '__proto__']) {
    assert.throws(() => validate({}, { [name]: true }), /Unsupported JSON Schema keyword/);
    const object = { type: 'object', properties: { [name]: { type: 'boolean' } }, additionalProperties: false };
    assert.ok(validate({ [name]: true }, object).valid);
    assert.deepEqual(validate({ [name]: 5 }, object).errors, [`$.${name}: expected type boolean`]);
  }
  assert.throws(() => validate({}, { $async: true }), /Unsupported JSON Schema keyword/);
  assert.throws(() => validate('x', { $ref: '#/$defs/missing' }), /resolve reference/);
});

test('diagnostics preserve JSON pointer escapes, numeric keys, array indexes and property names', () => {
  const schema = {
    type: 'object', propertyNames: { type: 'string', pattern: '^good' },
    additionalProperties: { type: 'array', items: { type: 'object', additionalProperties: false } },
  };
  assert.deepEqual(validate({ 'a/b~1': [{ '0': false }] }, schema, schema, 'config').errors, [
    'config<key:"a/b~1">: must match pattern ^good',
    'config.a/b~1[0].0: unexpected property',
  ]);
  assert.deepEqual(validate(null, { type: ['string', 'integer'], enum: ['a', 1] }).errors, ['$: expected type string|integer']);
  assert.deepEqual(validate('z', { anyOf: [{ const: 'a' }, { const: 'b' }] }).errors,
    ['$: must match at least one branch of anyOf']);
  assert.deepEqual(validate(false, {
    $defs: { word: { type: 'string' } }, anyOf: [{ $ref: '#/$defs/word' }, { type: 'number' }],
  }).errors, ['$: must match at least one branch of anyOf']);
  assert.deepEqual(validate('z', { not: { const: 'z' } }).errors, ['$: must not match forbidden schema']);
});

test('anyOf summaries preserve sibling constraints and follow tracker field errors', () => {
  const { externalSchema } = loadProjectSchemas();
  assert.deepEqual(validate({ version: 1, ref: 'v1', repoId: null, tracker: {} }, externalSchema).errors, [
    '$.repoId: expected type string',
    '$.tracker: missing required property "name"',
    '$.tracker: must match at least one branch of anyOf',
  ]);
  assert.ok(validate({ key: true }, {
    type: 'object', anyOf: [{ properties: { key: { type: 'boolean' } } }], unevaluatedProperties: false,
  }).valid);
  for (const branch of [{ const: 'a' }, { $ref: '#/$defs/word' }]) {
    assert.deepEqual(validate('x', {
      $defs: { word: { type: 'string', minLength: 2 } },
      $ref: '#/$defs/word', anyOf: [branch, { const: 'b' }],
    }).errors, ['$: string length must be >= 2', '$: must match at least one branch of anyOf']);
  }
});

test('lengths and patterns use Unicode code points and array errors stay bounded', () => {
  const letter = { type: 'string', minLength: 1, maxLength: 1, pattern: '^.$' };
  assert.ok(validate('🚀', letter).valid);
  assert.deepEqual(validate('🚀🚀', letter).errors, ['$: string length must be <= 1', '$: must match pattern ^.$']);
  const schema = { type: 'array', maxItems: 2, uniqueItems: true, items: letter };
  assert.deepEqual(validate(['a', 'a'], schema).errors, ['$: items must be unique']);
  assert.deepEqual(validate([1, 2, 3], schema).errors, ['$: must have at most 2 items']);
  const nested = '['.repeat(10000) + '0' + ']'.repeat(10000);
  const malformed = JSON.parse(`[${nested},${nested}]`);
  assert.deepEqual(validate(malformed, schema).errors,
    ['$[0]: expected type string', '$[1]: expected type string']);
  assert.equal(validate(malformed, {
    ...schema, $defs: { letter }, items: { $ref: '#/$defs/letter' },
  }).errors[0], '$[0]: expected type string');
});

test('issue structure rejects invalid fields, labels and extra keys without mutating input', () => {
  const { issueTemplates: [template] } = loadCanonicalTemplates();
  const field = template.fields[0];
  assert.ok(validateIssueTemplateStructure(template).valid);
  for (const patch of [
    { id: 'Bad' }, { extra: true }, { description: '  ' }, { fields: [] }, { fields: [null] },
    { labels: ['type:bug'] }, { labels: ['type:bug', 'type:bug'] }, { labels: ['type:bug', 'bad'] },
    ...[{ id: '!' }, { type: 'select' }, { placeholder: null }, { required: 1 }, { extra: 1 }, { label: '' }]
      .map(change => ({ fields: [{ ...field, ...change }] })),
  ]) {
    const value = { ...template, ...patch };
    const before = structuredClone(value);
    assert.match(validateIssueTemplateStructure(value, 'issue.json').errors[0], /^issue\.json/);
    assert.deepEqual(value, before);
  }
});

test('rendering retains filename, label category, duplicate ID and text safety checks', t => {
  const dir = copyTemplates(t);
  const file = path.join(dir, 'issue-templates', 'bug.json');
  const template = JSON.parse(fs.readFileSync(file));
  const field = template.fields[0];
  for (const [patch, expected] of [
    [{ id: 'other' }, /filename stem/],
    [{ labels: ['type:bug', 'type:feature'] }, /exactly one type/],
    [{ fields: [field, field] }, /duplicate field id/],
    [{ name: 'a\u2028b' }, /single-line/],
    [{ description: 'a\0b' }, /control characters/],
    [{ titlePrefix: 'end --!>' }, /comment terminator/],
    [{ fields: [{ ...field, label: '<!--' }] }, /comment opener/],
    [{ fields: [{ ...field, placeholder: '-->' }] }, /comment terminator/],
  ]) {
    fs.writeFileSync(file, JSON.stringify({ ...template, ...patch }));
    assert.throws(() => loadCanonicalTemplates(dir), expected);
  }
});

test('type and array limits never suppress every diagnostic or accept an invalid policy', t => {
  const schema = { oneOf: [{ type: 'string' }, { type: 'array', maxItems: 1 }] };
  const item = { type: 'object', maxItems: 2 };
  for (const [value, rule, errors] of [
    [[1, 2], schema, ['$: expected type string']],
    [[1, 2, 3], item, ['$: expected type object']],
    [[[1, 2, 3], [1, 2, 3]], { type: 'array', uniqueItems: true, items: item },
      ['$[0]: expected type object', '$[1]: expected type object']],
  ]) assert.deepEqual(validate(value, rule), { valid: false, errors });

  const templatesDir = copyTemplates(t);
  fs.writeFileSync(path.join(templatesDir, 'ofidd.change-tiering-policy.schema.json'), JSON.stringify(schema));
  const { temp } = fixture(t, { config: [1, 2] });
  const report = inspectSetup(temp, { inRepo: true, targetRef: 'v1.0.0', templatesDir });
  assert.equal(report.changeTieringPolicyFile.status, 'schema_invalid');
  assert.ok(report.changeTieringPolicyFile.errors.length);
  assert.equal(report.state, 'broken');
});

test('a property name type error does not hide errors on its object', () => {
  const result = validate({ extra: 1 }, {
    type: 'object', propertyNames: { type: 'number' }, required: ['name'], additionalProperties: false,
  });
  assert.deepEqual(result.errors, [
    '$: missing required property "name"', '$<key:"extra">: expected type number', '$.extra: unexpected property',
  ]);
});

test('local pointers resolve only own properties, including decoded and nested segments', () => {
  for (const key of ['constructor', 'toString', '__proto__']) {
    assert.throws(() => validate(42, { $defs: {}, $ref: '#/$defs/' + key }), /resolve reference/);
    assert.throws(() => validate(42, { $defs: {}, $ref: '#/$defs/' + key + '/name' }), /resolve reference/);
    const schema = { $defs: { [key]: { type: 'boolean' } }, $ref: '#/$defs/' + key };
    assert.ok(validate(true, schema).valid);
    assert.equal(validate(42, schema).valid, false);
  }
  const ref = { $ref: '#/$defs/item/properties/__proto__', $defs: { item: { properties: { ['__proto__']: { type: 'boolean' } } } } };
  assert.equal(validate(42, ref).valid, false);
  assert.ok(validate(true, ref).valid);
  assert.throws(() => validate(42, { $defs: {}, $ref: '#/$defs/%63onstructor' }), /resolve reference/);
  assert.ok(validate(42, { $defs: { 'a/b~ c': { const: 42 } }, $ref: '#/$defs/a~1b~0%20c' }).valid);
  assert.ok(validate(1, { const: { $ref: '#/$defs/missing' } }).errors.length);
});

test('explicit __proto__ properties work inside Draft 2020-12 applicators', () => {
  const rule = { type: 'object', properties: { ['__proto__']: { type: 'boolean' }, x: {} }, additionalProperties: false };
  const key = { ['__proto__']: 1 };
  for (const [schema, data] of [
    ...['allOf', 'oneOf', 'anyOf'].map(name => [{ [name]: [rule] }, key]),
    [{ not: { not: rule } }, key],
    [{ if: rule, else: false }, key], [{ if: true, then: rule }, key], [{ if: false, else: rule }, key],
    [{ dependentSchemas: { x: rule } }, { ...key, x: true }],
    ...['$defs', 'definitions'].map(name => [{ [name]: { child: rule }, $ref: '#/' + name + '/child' }, key]),
    ...['items', 'contains', 'unevaluatedItems'].map(name => [{ [name]: rule }, [key]]),
    [{ prefixItems: [rule], minItems: 1, maxItems: 1 }, [key]],
    ...['additionalProperties', 'unevaluatedProperties'].map(name => [{ [name]: rule }, { child: key }]),
    ...['properties', 'patternProperties'].map(name => [{ [name]: { child: rule } }, { child: key }]),
  ]) {
    assert.equal(validate(data, schema).valid, false, JSON.stringify(schema));
    const valid = JSON.parse(JSON.stringify(data), (name, value) => name === '__proto__' ? true : value);
    assert.ok(validate(valid, schema).valid, JSON.stringify(schema));
  }
  assert.throws(() => validate(key, { ...rule, patternProperties: null }));
  assert.throws(() => validate({}, { propertyNames: { $ref: '#/$defs/constructor' }, $defs: {} }), /resolve reference/);
});

test('non-JSON constraints cannot alias cached schemas, and absent roots may be null', () => {
  assert.ok(validate({}, {}).valid);
  assert.ok(validate(null, { const: null }).valid);
  for (const schema of [{ unknownKeyword: undefined }, { const: NaN }, { enum: [Infinity] }, { const: () => 1 }]) {
    assert.throws(() => validate(null, schema), /JSON/);
  }
  assert.ok(validate('x', { type: 'string' }, null).valid);
  assert.equal(validate(false, { type: 'string' }, 0).valid, false);
});

test('fail-fast retry can accept a later anyOf branch after malformed recursive comparisons', () => {
  const nested = '['.repeat(10000) + '0' + ']'.repeat(10000);
  const value = JSON.parse(`[${nested},${nested}]`);
  const branch = { type: 'array', uniqueItems: true, items: { type: 'object' } };
  assert.deepEqual(validate(value, { anyOf: [branch, { type: 'array' }] }), { valid: true, errors: [] });
});

test('oversized policy arrays skip item evaluation without skipping sibling errors', () => {
  const { policySchema } = loadProjectSchemas();
  const dimensions = Array(16000).fill({});
  let reads = 0;
  Object.defineProperty(dimensions, 0, { get() { reads++; return {}; } });
  const result = validate({ version: 1, dimensions, protectedPaths: false }, policySchema);
  assert.equal(reads, 0);
  assert.deepEqual(result.errors, [
    '$.dimensions: must have at most 64 items', '$.protectedPaths: expected type array',
  ]);
});

test('object-valued constructor equality follows the vendored Ajv comparator', () => {
  const schema = { const: { constructor: {} } };
  const value = { constructor: {} };
  const upstream = new Ajv2020({ strict: true }).compile(schema);
  assert.equal(validate(value, schema).valid, upstream(value));
});

test('suite failures wait for both the worker and in-repo cleanup before propagating', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofidd-worker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const worker = new Worker(`
    const fs = require('node:fs');
    const { workerData } = require('node:worker_threads');
    try { fs.chmodSync(workerData, 0); }
    finally {
      fs.chmodSync(workerData, 0o700);
      fs.rmdirSync(workerData);
    }
  `, { eval: true, workerData: dir });
  await assert.rejects(settleChecks([once(worker, 'exit'), Promise.reject(new Error('local failed'))]), /local failed/);
  assert.equal(fs.existsSync(dir), false);

  const failed = new Worker("throw new Error('external failed')", { eval: true });
  let cleaned = false;
  const local = new Promise(resolve => failed.once('exit', resolve)).then(() => { cleaned = true; });
  await assert.rejects(settleChecks([once(failed, 'exit'), local]), /external failed/);
  assert.equal(cleaned, true);
});
