import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  DEFAULT_CHECK, INVALID_REGEX_TRACKER, LEGACY_STAGES, PATTERN_TRACKER, POLICY_DIMENSION,
  POLICY_FLOOR, REPO_ROOT, SAMPLE_POLICY, TRACKER_BASE, TRACKER_CASES, VALID_EXTERNAL_BASE,
} from '../helpers/setup-assertions.mjs';
import {
  deriveRepoKey, loadProjectSchemas, normalizeRepoId, validateAgainstSchema,
} from '../../skills/ofidd/scripts/inspect-setup.mjs';
import Ajv2020 from '../../skills/ofidd/scripts/utils/vendor/ajv.mjs';

const { mainSchema, localSchema, externalSchema, policySchema } = loadProjectSchemas();
const EXPECTED_PATHS = {
  github: ['.github/ISSUE_TEMPLATE/bug.yml', '.github/ISSUE_TEMPLATE/feature.yml', '.github/ISSUE_TEMPLATE/improvement.yml', '.github/pull_request_template.md'],
  gitlab: ['.gitlab/issue_templates/Bug.md', '.gitlab/issue_templates/Feature.md', '.gitlab/issue_templates/Improvement.md', '.gitlab/merge_request_templates/Default.md'],
};

function readManifest(host) {
  const manifest = JSON.parse(execFileSync(
    process.execPath, [path.join(REPO_ROOT, 'skills/ofidd/scripts/render-templates.mjs'), '--host', host, '--manifest'],
    { encoding: 'utf8' },
  ));
  assert.deepEqual(Object.keys(manifest).sort(), ['host', 'templates']);
  assert.equal(manifest.host, host);
  assert.deepEqual(Object.keys(manifest.templates).sort(), EXPECTED_PATHS[host]);
  return manifest;
}

const assertValid = (schema, fixture, expected, label) => {
  const res = validateAgainstSchema(fixture, schema);
  assert.equal(res.valid, expected, `${label}: ${res.errors.join('; ')}`);
  return res;
};

const liveManifest = readManifest('github');
const liveConfig = { version: 1, ref: 'v0.1.0', host: liveManifest.host, templates: liveManifest.templates };

describe('OFIDD project schemas', () => {
  test('all four schemas compile under strict Ajv 2020, localSchema drops unused $defs, and live CLI --manifest outputs validate', () => {
    const strictAjv = new Ajv2020({ strict: true });
    for (const schema of [mainSchema, localSchema, externalSchema, policySchema]) strictAjv.compile(schema);
    assert.equal(Object.hasOwn(localSchema, '$defs'), false, 'local schema must not keep unused $defs');
    assertValid(mainSchema, liveConfig, true, 'live GitHub manifest');
    assertValid(mainSchema, { version: 1, ref: 'v0.1.0', host: 'gitlab', templates: readManifest('gitlab').templates }, true, 'live GitLab manifest');
  });

  test('main schema accepts valid paths/scripts and rejects unsafe paths and unknown keys', () => {
    for (const fixture of [
      { ...liveConfig, $schema: './ofidd.schema.json', rulesFile: '.ofidd/rules.md', skills: {}, templates: { '.github/pull_request_template.md': null } },
      { ...liveConfig, templates: { a: null } },
      ...['docs/ofidd-rules.md', 'RULES.MD', 'docs/gov.markdown', ':(glob)rules.md'].map(rulesFile => ({ ...liveConfig, rulesFile })),
      ...[DEFAULT_CHECK, 'CHECK.mjs', 'nested/path/check.mjs'].map(rollbackCheckScript => ({ ...liveConfig, rollbackCheckScript })),
    ]) assertValid(mainSchema, fixture, true, JSON.stringify(fixture));

    for (const badPath of [
      '/abs', '../outside', 'a/../b', 'a/..', '.', 'a/.', '.git', '.git.', '.GIT/config', '.ofidd/',
      'a//b', 'a\\b', ' ', '\u0000', 'a\u0000b', 'a\u0007b', 'a\tb', 'a\u000bb', 'a\fb',
      'a\u001fb', 'a\u007fb', 'a\u0085b', 'a\u2028b', 'a\u2029b', 'C:/foo', 'C:foo',
    ]) {
      assertValid(mainSchema, { ...liveConfig, rulesFile: badPath }, false, `rulesFile ${JSON.stringify(badPath)}`);
      assertValid(mainSchema, { ...liveConfig, templates: { [badPath]: null } }, false, `template key ${JSON.stringify(badPath)}`);
    }

    for (const patch of [
      ...['CHECK.MJS', 'nested/path/check.mJs', null, 'check.js', '.mjs', 'dir/.mjs', '/check.mjs',
        '../check.mjs', '.git/check.mjs', 'a//check.mjs', 'a\\check.mjs', 'C:/check.mjs', 'bad\u0000name.mjs'].map(rollbackCheckScript => ({ rollbackCheckScript })),
      { $schema: '  ' }, { $schema: 'x\u0007' }, { ref: 'main' }, { ref: 'v1\u0000' }, { host: 'unsupported' },
      { workspaceDir: '.ofidd' }, { templates: { '.github/pull_request_template.md': 'sha256:bad' } },
      { extraKey: true }, { skills: { BadName: 'enabled' } }, { extraRules: { write: ['x'] } },
      ...[null, 'labels.yml', '.ofidd/config.json', '.gitignore', '.md', 'docs/.md'].map(rulesFile => ({ rulesFile })),
    ]) assertValid(mainSchema, { ...liveConfig, ...patch }, false, `main reject ${JSON.stringify(patch)}`);
  });

  test('local override schema restricts overrides to skills', () => {
    for (const ok of [{}, { version: 1, skills: { companion: 'declined', other: null } }, { skills: null }]) {
      assertValid(localSchema, ok, true, JSON.stringify(ok));
    }
    for (const bad of [
      { $schema: '  ' }, { workspaceDir: '.ofidd' }, { workspaceDir: null }, { ref: 'v0.1.0' }, { host: 'github' },
      { templates: { '.github/pull_request_template.md': null } }, { rulesFile: '.ofidd/rules.md' }, { rulesFile: null },
      { rollbackCheckScript: DEFAULT_CHECK }, { rollbackCheckScript: null }, { version: 2 }, { unknownKey: 1 },
      { skills: { companion: 'invalid' } }, { skills: { BadName: 'enabled' } },
      ...[TRACKER_BASE, PATTERN_TRACKER, null].map(tracker => ({ tracker })),
    ]) assertValid(localSchema, bad, false, `local reject ${JSON.stringify(bad)}`);
  });

  test('external harness schema validates repoIds, optional paths, and rejects in-repo/runtime fields', () => {
    for (const ok of [
      VALID_EXTERNAL_BASE,
      { ...VALID_EXTERNAL_BASE, $schema: './ofidd.external.schema.json', repoId: 'gitlab.com/team-a/shared/sub/api', host: 'gitlab', skills: { companion: 'declined' }, rulesFile: 'rules.md', rollbackCheckScript: 'scripts/rollback-check.mjs' },
      { ...VALID_EXTERNAL_BASE, rulesFile: 'docs/RULES.MARKDOWN', rollbackCheckScript: 'checks/rb.mjs' },
      { version: 1, ref: 'v0.2.0', repoId: 'gitlab.internal:8443/org/sub/app' },
      { version: 1, ref: 'v0.2.0', repoId: 'github.com/org/.github', host: 'github' },
      { version: 1, ref: 'v0.2.0', repoId: 'local:/Users/alice/My Projects/demo' },
      { version: 1, ref: 'v0.2.0', repoId: 'local:C:/Users/alice/demo' },
    ]) assertValid(externalSchema, ok, true, `external accept ${ok.repoId}`);

    for (const bad of [
      { version: 1, ref: 'v0.1.0' },
      ...['', 'github.com/Org/Repo', 'github.com/org/repo.git', 'github.com/org/../repo', 'github.com/org/.',
        'local:relative/path', 'local:/', 'local:/a/../b', 'local:/a/b/', 'local:C:\\Users\\alice\\repo'].map(repoId => ({ ...VALID_EXTERNAL_BASE, repoId })),
      ...[
        { version: 2 }, { ref: 'main' }, { ref: 'HEAD' }, { $schema: '  ' }, { host: 'bitbucket' }, { role: 'full' },
        { templates: { '.github/pull_request_template.md': null } }, { workspaceDir: '.ofidd' }, { extraRules: { write: ['x'] } },
        ...[null, '../outside.md', '/abs/rules.md', 'rules.txt', '.md'].map(rulesFile => ({ rulesFile })),
        ...[null, '../rb.mjs', 'rb.js', 'rb.MJS'].map(rollbackCheckScript => ({ rollbackCheckScript })),
        { activeMode: 'external' }, { externalBindingDormant: true }, { dormantExternalDrafts: true }, { skills: { BadName: 'enabled' } },
      ].map(patch => ({ ...VALID_EXTERNAL_BASE, ...patch })),
    ]) assertValid(externalSchema, bad, false, `external reject ${JSON.stringify(bad)}`);
  });

  test('shared canonical repoId & repoKey conformance vectors match normalizeRepoId, deriveRepoKey, and externalSchema', () => {
    const vectors = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'tests/fixtures/repo-id-vectors.json'), 'utf8'));
    assert.equal(vectors.valid.length, 17);
    assert.equal(vectors.invalid.length, 28);

    for (const { input, expected, expectedRepoKey } of vectors.valid) {
      const normalized = normalizeRepoId(input);
      assert.equal(normalized, expected, `normalizeRepoId(${JSON.stringify(input)})`);
      assert.equal(normalizeRepoId(expected), expected, `idempotent normalizeRepoId(${JSON.stringify(expected)})`);
      assert.equal(deriveRepoKey(normalized), expectedRepoKey, `deriveRepoKey(${JSON.stringify(normalized)})`);
      assertValid(externalSchema, { ...VALID_EXTERNAL_BASE, repoId: normalized }, true, `externalSchema accept ${JSON.stringify(normalized)}`);
    }

    for (const input of vectors.invalid) {
      assert.equal(normalizeRepoId(input), null, `normalizeRepoId reject ${JSON.stringify(input)}`);
      assertValid(externalSchema, { ...VALID_EXTERNAL_BASE, repoId: input }, false, `externalSchema reject ${JSON.stringify(input)}`);
    }
  });

  test('supplementary repoId boundary cases guard single-letter host:port, local-prefixed hosts, and IPv6/drive roots', () => {
    for (const [input, expected] of [
      ['https://a/org/repo.git', 'a/org/repo'],
      ['https://a:443/org/repo.git', 'a/org/repo'],
      ['localhost/org/repo', 'localhost/org/repo'],
      ['localhost:3000/org/repo', 'localhost:3000/org/repo'],
      ['local.example.com/org/repo', 'local.example.com/org/repo'],
    ]) {
      const normalized = normalizeRepoId(input);
      assert.equal(normalized, expected, `normalizeRepoId(${JSON.stringify(input)})`);
      assert.equal(normalizeRepoId(expected), expected, `idempotent normalizeRepoId(${JSON.stringify(expected)})`);
      assertValid(externalSchema, { ...VALID_EXTERNAL_BASE, repoId: normalized }, true, `externalSchema accept ${JSON.stringify(normalized)}`);
    }

    for (const input of [
      'https://a:8080/org/repo.git',
      'ssh://git@a:2222/org/repo.git',
      'a:8080/org/repo',
      'a:2222/org/repo',
      'LOCAL/org/repo',
      'LOCAL:80/org/repo',
      'local:C:/',
      'https://[::1]:8443/org/repo.git',
    ]) {
      assert.equal(normalizeRepoId(input), null, `normalizeRepoId reject ${JSON.stringify(input)}`);
      assertValid(externalSchema, { ...VALID_EXTERNAL_BASE, repoId: input }, false, `externalSchema reject ${JSON.stringify(input)}`);
    }
  });

  test('tracker, legacy autonomy, and change-tiering policy schemas validate cleanly', () => {
    const maxPrefixes = Array.from({ length: 32 }, (_, i) => `A_${String(i).padStart(14, '0')}`);
    const nested = '['.repeat(10000) + '0' + ']'.repeat(10000);
    const malformedPrefixes = JSON.parse(`[${nested},${nested}]`);
    assert.deepEqual(mainSchema.properties.tracker, externalSchema.properties.tracker);

    const invalidTrackers = [
      null, [], 'ENG', {}, { name: 'Team' }, { keyPrefixes: ['ENG'] }, { ...TRACKER_BASE, pattern: '.*' },
      { keyPattern: '.*' }, { name: 'Team', keySeparator: '-' }, { ...PATTERN_TRACKER, keyPrefixes: [] },
      ...[null, 1, ''].map(keyPattern => ({ ...TRACKER_BASE, keyPattern })),
      ...[0, '', ' ', ' Team', 'Team ', 'a\nb', 'a\u0000b', 'a\u007fb', '\u0085', 'a\u0085b', 'a\u2028b', 'a\u2029b', '🚀'.repeat(65)].map(name => ({ ...TRACKER_BASE, name })),
      ...[null, 'ENG', [], ['A', 'A'], [...maxPrefixes, 'B'], [1], [''], ['eng'], ['9A'], ['_A'], ['A-B'], ['A.*'], ['A|B'], ['A '], ['A'.repeat(17)]].map(keyPrefixes => ({ ...TRACKER_BASE, keyPrefixes })),
      ...[null, 1, '_', ' ', '--', '.*'].map(keySeparator => ({ ...TRACKER_BASE, keySeparator })),
    ];

    for (const [schema, base] of [[mainSchema, liveConfig], [externalSchema, VALID_EXTERNAL_BASE]]) {
      const applyDefaults = new Ajv2020({ strict: true, useDefaults: true }).compile(schema);
      for (const tracker of [PATTERN_TRACKER, { ...PATTERN_TRACKER, keyPrefixes: ['REQ'] }]) {
        const cfg = { ...base, tracker: { ...tracker } };
        assert.equal(applyDefaults(cfg), true);
        assert.equal(Object.hasOwn(cfg.tracker, 'keySeparator'), false);
      }
      for (const tracker of [...TRACKER_CASES, INVALID_REGEX_TRACKER, { name: '🚀'.repeat(64), keyPrefixes: maxPrefixes }]) {
        assertValid(schema, { ...base, tracker }, true, `valid tracker ${tracker.name}`);
      }
      assertValid(schema, { ...base, tracker: { ...TRACKER_BASE, keyPrefixes: malformedPrefixes } }, false, 'nested prefixes');
      for (const tracker of invalidTrackers) assertValid(schema, { ...base, tracker }, false, `invalid tracker ${JSON.stringify(tracker)}`);
    }

    for (const [schema, base] of [[mainSchema, liveConfig], [localSchema, {}], [externalSchema, VALID_EXTERNAL_BASE]]) {
      assert.equal(schema.additionalProperties, false);
      assert.equal(Object.hasOwn(schema.properties, 'autonomy'), false);
      assertValid(schema, base, true, schema.title);
      for (const autonomy of [LEGACY_STAGES, {}, null]) {
        assert.deepEqual(assertValid(schema, { ...base, autonomy }, false, `${schema.title} autonomy`).errors, ['$.autonomy: unexpected property']);
      }
    }

    for (const ok of [SAMPLE_POLICY, { version: 1, dimensions: [] }, { ...SAMPLE_POLICY, $schema: './policy.json' }, { ...SAMPLE_POLICY, $schema: 'https://example.org/policy.json' }]) {
      assertValid(policySchema, ok, true, 'valid policy');
    }
    for (const bad of [
      { ...SAMPLE_POLICY, $schema: 'a b' }, { ...SAMPLE_POLICY, $schema: 'a\u0085b' },
      {}, { ...SAMPLE_POLICY, version: 2 }, { ...SAMPLE_POLICY, thresholds: {} }, { ...SAMPLE_POLICY, uncoveredTier: 'low' },
      { ...SAMPLE_POLICY, dimensions: Array(65).fill(POLICY_DIMENSION) }, { ...SAMPLE_POLICY, protectedPaths: Array(65).fill(POLICY_FLOOR) },
      ...[{ id: 'Bad id' }, { question: '  ' }, { criteria: 1 }, { tier: 'other' }, { extra: true }].map(p => ({ ...SAMPLE_POLICY, dimensions: [{ ...POLICY_DIMENSION, ...p }] })),
      ...[[], ['/root'], ['a/../b'], ['.git/*'], ['a//b'], ['x\\y'], ['C:/a'], ['.'], ['']].map(paths => ({ ...SAMPLE_POLICY, protectedPaths: [{ ...POLICY_FLOOR, paths }] })),
      { ...SAMPLE_POLICY, protectedPaths: [{ ...POLICY_FLOOR, tier: 'low' }] },
    ]) assertValid(policySchema, bad, false, 'bad policy');

    for (const changeTieringPolicyFile of ['policy/tiering.json', '../x.json', '.git/x.json', '/x.json', 'x.md', null]) {
      const ok = changeTieringPolicyFile === 'policy/tiering.json';
      assertValid(mainSchema, { ...liveConfig, changeTieringPolicyFile }, ok, `main policy ${changeTieringPolicyFile}`);
      assertValid(externalSchema, { ...VALID_EXTERNAL_BASE, changeTieringPolicyFile }, ok, `ext policy ${changeTieringPolicyFile}`);
      assertValid(localSchema, { changeTieringPolicyFile }, false, `local policy ${changeTieringPolicyFile}`);
    }
  });

  test('hygiene exemptions validate in main schema, block blanket/unsafe globs and protected checks, and fail in local/external schemas', () => {
    const validGlobs = [
      'vendor/**', '**/testdata/**', 'plugins/*/commands/*.md', 'strategies/edd/STRATEGY.md', '**/*.example.md',
      '**/*.template.rst', 'a/b.txt', '**/fixtures/*.md',
    ];
    for (const hygiene of [
      {},
      { ignore: validGlobs },
      { checks: {} },
      {
        checks: {
          'doc-headers': { exempt: ['plugins/*/commands/*.md', 'strategies/edd/STRATEGY.md'] },
          'doc-links': { exempt: ['vendor/**'] },
          'empty-placeholders': { exempt: ['**/testdata/**', '**/*.example.md'] },
          'todo-anchors': { exempt: ['vendor/**'] },
          'review-notes': { exempt: ['vendor/**'] },
        },
      },
      { ignore: ['vendor/**'], checks: { 'doc-headers': {} } },
    ]) {
      assertValid(mainSchema, { ...liveConfig, hygiene }, true, `valid hygiene ${JSON.stringify(hygiene)}`);
    }

    const blanketGlobs = [
      '*', '**', '**/*', '*/**', '*/*', '*.md', '**/*.md', '*.*', '**/*.*', '**/**', '**/?.*', '**/*.markdown',
      '**/*.*.*', '**/*.*.**', '**/*.*.mjs', '**/*.*.md', '*.*.js', '?.?.?',
    ];
    const unsafeGlobs = [
      '', ' ', '/vendor/**', 'vendor/** ', ' vendor/**', '../outside/**', 'a/../b', '.', 'a/.',
      '.git/**', '.GIT/config', 'a//b', 'vendor\\**', 'C:/vendor/**', 'a\u0000b',
    ];
    for (const badGlob of [...blanketGlobs, ...unsafeGlobs]) {
      assertValid(mainSchema, { ...liveConfig, hygiene: { ignore: [badGlob] } }, false, `ignore reject ${JSON.stringify(badGlob)}`);
      assertValid(mainSchema, { ...liveConfig, hygiene: { checks: { 'doc-headers': { exempt: [badGlob] } } } }, false, `exempt reject ${JSON.stringify(badGlob)}`);
    }

    const maxGlobs = Array.from({ length: 65 }, (_, i) => `dir${i}/**`);
    for (const badHygiene of [
      null, [], 'vendor/**', { extra: true }, { ignore: [] }, { ignore: ['vendor/**', 'vendor/**'] },
      { ignore: maxGlobs }, { checks: null }, { checks: { 'doc-headers': { exempt: [] } } },
      { checks: { 'doc-headers': { exempt: ['a.md', 'a.md'] } } }, { checks: { 'doc-headers': { exempt: maxGlobs } } },
      { checks: { 'doc-headers': { extra: true } } },
      { checks: { 'git-tracking-boundary': { exempt: ['.ofidd/**'] } } },
      { checks: { 'duplicate-entrypoints': { exempt: ['CLAUDE.md'] } } },
      { checks: { 'external-footprint': { exempt: ['ofidd.json'] } } },
      { checks: { unknown: { exempt: ['vendor/**'] } } },
    ]) {
      assertValid(mainSchema, { ...liveConfig, hygiene: badHygiene }, false, `bad hygiene ${JSON.stringify(badHygiene)}`);
    }

    for (const hygiene of [{ ignore: ['vendor/**'] }, { checks: { 'doc-headers': { exempt: ['vendor/**'] } } }, {}, null]) {
      assertValid(localSchema, { hygiene }, false, `local reject hygiene ${JSON.stringify(hygiene)}`);
      assertValid(externalSchema, { ...VALID_EXTERNAL_BASE, hygiene }, false, `external reject hygiene ${JSON.stringify(hygiene)}`);
    }
  });
});
