import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  CANONICAL_OFIDD_GITIGNORE, DEFAULT_CHECK, INSPECT_CLI, INVALID_REGEX_TRACKER,
  IS_NON_ROOT_POSIX, LEGACY_STAGES, NONE_FILE, POLICY_DIMENSION, POLICY_FLOOR,
  SAMPLE_POLICY, TEMPLATES_DIR, TRACKER_BASE, TRACKER_CASES,
  assertBroken, assertIntact, assertLegacyConfigRejected, assertReport, createWorkspace,
  expectedTracker, gitEnv, gitRun, mkdir, okFile, readFile, symlink, unlink,
  unsafeFile, withChmod, writeFile,
} from '../helpers/setup-assertions.mjs';
import { runHygieneChecks } from '../../skills/ofidd/scripts/check-hygiene.mjs';
import { writeTemplates } from '../../skills/ofidd/scripts/render-templates.mjs';

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function makeV2Templates(makeCase, name, { removeImprovement = true } = {}) {
  const dir = makeCase(name);
  fs.cpSync(TEMPLATES_DIR, dir, { recursive: true });
  if (removeImprovement) unlink(dir, 'issue-templates/improvement.json');
  writeFile(dir, 'issue-templates/release.json', {
    id: 'release', name: 'Release', description: 'Release tracking', titlePrefix: '[Release]: ',
    labels: ['type:feature', 'status:triage'],
    fields: [{ id: 'summary', type: 'textarea', label: 'Summary', description: 'Notes', required: true }],
  });
  return dir;
}

describe('in-repo setup inspection', () => {
  test('change-tiering policy discovery, validation, collisions, and monorepo root gitignore', t => {
    const ws = createWorkspace(t, 'ofidd-inrepo-policy-');
    const { dir, cfg } = ws.seedIntact('policy', 'github', { git: true });
    const check = (extra = {}) => ws.inspect(dir, { inRepo: true, targetRef: cfg.ref, ...extra });
    const setCfg = extra => writeFile(dir, '.ofidd/config.json', { ...cfg, ...extra });
    const name = '.ofidd/change-tiering-policy.json';

    assert.equal(check().effective.changeTieringPolicyFile, null);
    assert.equal(check({ entrypoint: name }).entrypoint.targetState, 'collision');
    writeFile(dir, name, SAMPLE_POLICY);
    assert.equal(check().changeTieringPolicyFile.targetState, 'untracked');
    gitRun(dir, ['add', name]);
    assertReport(check(), { changeTieringPolicyFile: okFile(name), effective: { changeTieringPolicyFile: name } });
    writeFile(dir, '.gitignore', name + '\n');
    assert.equal(check().changeTieringPolicyFile.targetState, 'ignored');
    unlink(dir, '.gitignore');

    for (const invalid of [
      '{', JSON.stringify({ ...SAMPLE_POLICY, dimensions: [POLICY_DIMENSION, POLICY_DIMENSION] }),
      JSON.stringify({ ...SAMPLE_POLICY, protectedPaths: [{ ...POLICY_FLOOR, id: POLICY_DIMENSION.id }] }),
    ]) {
      writeFile(dir, name, invalid);
      assert.ok(assertBroken(check()).changeTieringPolicyFile.errors.length > 0);
    }

    const custom = 'other.json';
    setCfg({ changeTieringPolicyFile: custom });
    assert.equal(check().changeTieringPolicyFile.status, 'missing');
    symlink(dir, custom, name);
    assert.equal(check().changeTieringPolicyFile.targetState, 'symlink');
    unlink(dir, custom);
    writeFile(dir, custom, SAMPLE_POLICY);
    gitRun(dir, ['add', custom]);
    assert.equal(check().effective.changeTieringPolicyFile, custom);
    assert.equal(check({ entrypoint: custom }).changeTieringPolicyFile.targetState, 'collision');
    setCfg({ changeTieringPolicyFile: custom, templates: { ...cfg.templates, [custom]: null } });
    assert.equal(check().changeTieringPolicyFile.targetState, 'collision');
    for (const changeTieringPolicyFile of ['.ofidd/config.json', '.ofidd/runtime/a.json', '.ofidd/prep/a.json']) {
      setCfg({ changeTieringPolicyFile });
      assert.equal(check().changeTieringPolicyFile.targetState, 'collision');
    }

    const mono = ws.seedIntact('monorepo/project');
    const root = path.dirname(mono.dir);
    gitRun(root, ['init', '-q']);
    writeFile(mono.dir, name, SAMPLE_POLICY);
    gitRun(mono.dir, ['add', name]);
    assertIntact(ws.inspect(mono.dir, { inRepo: true, targetRef: mono.cfg.ref }), { effective: { changeTieringPolicyFile: name } });
    writeFile(root, '.gitignore', 'project/' + name + '\n');
    assert.equal(ws.inspect(mono.dir, { inRepo: true, targetRef: mono.cfg.ref }).changeTieringPolicyFile.targetState, 'ignored');
  });

  test('lifecycle states, hosts, tracker config, legacy autonomy rejection, and inspect CLI', t => {
    const ws = createWorkspace(t, 'ofidd-inrepo-life-');
    const empty = ws.makeCase('s01-empty');
    assert.deepEqual(assertReport(ws.inspect(empty), {
      state: 'uninitialized', rootGitignore: { status: 'absent' }, gitignore: { status: 'missing_file' },
      rulesFile: NONE_FILE, rollbackCheckScript: NONE_FILE, effective: null, noExecutionSettings: true,
    }).missingTemplates, []);

    const unrelated = ws.makeCase('s02-unrelated');
    writeFile(unrelated, 'AGENTS.md', '# Project\nRun npm test.\n');
    writeFile(unrelated, '.github/pull_request_template.md', '## Summary\nDescribe your change.\n');
    assertReport(ws.inspect(unrelated), { state: 'uninitialized' });
    const uninitConflict = ws.makeCase('s02-root-conflict');
    writeFile(uninitConflict, '.gitignore', '.ofidd/\n');
    assertReport(ws.inspect(uninitConflict), { state: 'uninitialized', rootGitignore: { status: 'ignores_ofidd', ignoresOfiddTracked: true } });

    const gh = ws.seedIntact('s03-github-ok', 'github');
    const r03 = assertIntact(ws.inspect(gh.dir), {
      recordedManifestVerified: true, gitignore: { status: 'ok' }, rootGitignore: { status: 'absent' },
      rulesFile: NONE_FILE, rollbackCheckScript: NONE_FILE, noExecutionSettings: true,
      effective: { rulesFile: null, tracker: null, hygiene: null, rollbackCheckScript: null },
    });
    const hygiene = { ignore: ['vendor/**'], checks: { 'doc-headers': { exempt: ['prompts/*.md'] } } };
    const hygCase = ws.seedIntact('s03-hygiene', 'github', { extraConfig: { hygiene } });
    assertIntact(ws.inspect(hygCase.dir), { effective: { hygiene } });
    assertReport(ws.inspect(hygCase.dir, { targetRef: 'v0.2.0' }), { state: 'outdated', effective: { hygiene } });
    writeFile(hygCase.dir, '.ofidd/config.local.json', { hygiene });
    assertBroken(ws.inspect(hygCase.dir), { reason: 'schema_invalid_local_config', effective: { hygiene } });
    unlink(hygCase.dir, '.ofidd/config.local.json');
    writeFile(hygCase.dir, '.ofidd/config.json', { ...hygCase.cfg, hygiene: { ignore: ['**'] } });
    assertBroken(ws.inspect(hygCase.dir), { reason: 'schema_invalid_main_config', effective: null });
    assert.equal(Object.hasOwn(r03.effective, 'workspaceDir'), false);
    assertIntact(ws.inspect(ws.seedIntact('s03-benign-root', 'github', { rootGitignore: '.DS_Store\nnode_modules/\n' }).dir), { rootGitignore: { status: 'ok' } });
    assertIntact(ws.inspect(ws.seedIntact('s04-gitlab-ok', 'gitlab').dir));

    const tr = ws.seedIntact('tracker', 'github');
    for (const tracker of TRACKER_CASES) {
      writeFile(tr.dir, '.ofidd/config.json', { ...tr.cfg, tracker });
      assertReport(ws.inspect(tr.dir, { targetRef: 'v0.2.0' }), {
        state: 'outdated', effective: { host: 'github', tracker: expectedTracker(tracker) }, config: { main: { value: { ...tr.cfg, tracker } } },
      });
    }
    writeFile(tr.dir, '.ofidd/config.local.json', { tracker: null });
    assertBroken(ws.inspect(tr.dir, { targetRef: undefined }), { reason: 'schema_invalid_local_config', effective: { tracker: expectedTracker(TRACKER_CASES.at(-1)) } });
    unlink(tr.dir, '.ofidd/config.local.json');
    for (const tracker of [{ name: 'Missing' }, INVALID_REGEX_TRACKER]) {
      writeFile(tr.dir, '.ofidd/config.json', { ...tr.cfg, tracker });
      const r = assertBroken(ws.inspect(tr.dir, { targetRef: undefined }), { config: { main: { status: 'schema_invalid' } }, effective: null });
      if (tracker === INVALID_REGEX_TRACKER) assert.match(r.config.main.errors.join(' '), /tracker\.keyPattern/);
    }
    const dupTr = ws.seedIntact('bad-tracker', 'gitlab', { extraConfig: { tracker: { ...TRACKER_BASE, keyPrefixes: ['ENG', 'ENG'] } } });
    assertBroken(ws.inspect(dupTr.dir, { targetRef: undefined }), { reason: 'schema_invalid_main_config', effective: null });

    const help = execFileSync(process.execPath, [INSPECT_CLI, '--help'], { encoding: 'utf8', env: ws.cliEnv });
    assert.doesNotMatch(help, /--base\b/);
    assert.match(help, /--target-ref/);
    assertReport(ws.cliInspect(gh.dir, ['--target-ref', gh.cfg.ref]).result, { state: 'up-to-date', effective: r03.effective, noExecutionSettings: true });
    assert.match(ws.cliInspect(gh.dir, ['--target-ref', gh.cfg.ref, '--base', 'HEAD'], { expectedStatus: 1 }).error, /Unknown option ['"]--base['"]/);
    const missingTpl = ws.seedIntact('s13-missing-tpl');
    unlink(missingTpl.dir, '.github/pull_request_template.md');
    assertBroken(ws.inspect(missingTpl.dir));
    assert.equal(ws.cliInspect(missingTpl.dir, ['--target-ref', 'v0.1.0']).result.state, 'broken');
    assert.equal(ws.cliInspect(unrelated).result.state, 'uninitialized');
    ws.cliInspect(gh.dir, ['--target-ref', 'main'], { expectedStatus: 1 });

    const skills = { companion: 'declined' };
    const legacy = ws.seedIntact('legacy-config', 'github', { extraConfig: { skills, tracker: TRACKER_BASE } });
    const checkLegacy = () => ws.inspect(legacy.dir, { targetRef: legacy.cfg.ref });
    writeFile(legacy.dir, '.ofidd/config.json', { ...legacy.cfg, autonomy: LEGACY_STAGES });
    assertLegacyConfigRejected(checkLegacy(), 'main');
    assert.equal(checkLegacy().effective, null);
    writeFile(legacy.dir, '.ofidd/config.json', legacy.cfg);
    const override = { skills: { companion: 'enabled' } };
    writeFile(legacy.dir, '.ofidd/config.local.json', { ...override, autonomy: null });
    const badLocal = checkLegacy();
    assertLegacyConfigRejected(badLocal, 'local');
    assertReport(badLocal, { effective: { skills, tracker: expectedTracker(TRACKER_BASE) } });
    writeFile(legacy.dir, '.ofidd/config.local.json', override);
    assertIntact(checkLegacy(), { config: { main: { value: legacy.cfg }, local: { value: override } }, effective: { skills: override.skills, tracker: expectedTracker(TRACKER_BASE) }, noExecutionSettings: true });
    writeFile(legacy.dir, '.ofidd/config.local.json', '{');
    assertBroken(checkLegacy(), { reason: 'invalid_local_json', effective: { skills } });
    unlink(legacy.dir, '.ofidd/config.local.json');
    symlink(legacy.dir, '.ofidd/config.local.json', 'config.json');
    assertBroken(checkLegacy(), { reason: 'unsafe_local_config', effective: { skills } });
    unlink(legacy.dir, '.ofidd/config.local.json');
    unlink(legacy.dir, 'AGENTS.md');
    assertBroken(checkLegacy(), { reason: 'missing_entrypoint', noExecutionSettings: true });
    unlink(legacy.dir, '.ofidd/config.json');
    assertBroken(checkLegacy(), { reason: 'missing_ofidd_config', effective: null, noExecutionSettings: true });
  });

  test('customization, RFC 7396 local merge, target diffs, missing templates, and prior evidence', t => {
    const ws = createWorkspace(t, 'ofidd-inrepo-diff-');
    const s05 = ws.seedIntact('s05-custom', 'github', { extraConfig: { skills: { alpha: 'enabled', beta: 'declined' } } });
    writeFile(s05.dir, '.github/pull_request_template.md', '## Custom PR\n');
    const cfg05 = JSON.parse(readFile(s05.dir, '.ofidd/config.json'));
    cfg05.templates['.github/ISSUE_TEMPLATE/bug.yml'] = null;
    writeFile(s05.dir, '.ofidd/config.json', cfg05);
    unlink(s05.dir, '.github/ISSUE_TEMPLATE/bug.yml');
    writeFile(s05.dir, '.ofidd/config.local.json', { skills: { alpha: null, gamma: 'enabled' } });
    const r05 = assertIntact(ws.inspect(s05.dir), { effective: { skills: { beta: 'declined', gamma: 'enabled' } } });
    assert.deepEqual([r05.templates['.github/pull_request_template.md'].status, r05.templates['.github/ISSUE_TEMPLATE/bug.yml'].status, Object.hasOwn(r05.effective, 'workspaceDir')], ['different', 'opted_out', false]);
    writeFile(s05.dir, '.ofidd/config.local.json', { skills: null });
    assertIntact(ws.inspect(s05.dir), { effective: { skills: {} } });

    const gh = ws.seedIntact('s06-gh');
    const r06 = assertReport(ws.inspect(gh.dir, { targetRef: 'v0.2.0' }), { state: 'outdated', recordedManifestVerified: false });
    assert.deepEqual([r06.targetDiff.added.length, r06.targetDiff.obsolete.length], [0, 0]);
    const v2Tpl = makeV2Templates(ws.makeCase, 'tpl-v2');
    const r07 = assertReport(ws.inspect(gh.dir, { targetRef: 'v0.2.0', templatesDir: v2Tpl }), { state: 'outdated', intact: true });
    assert.deepEqual(r07.targetDiff.added.map(a => [a.path, a.diskStatus]), [['.github/ISSUE_TEMPLATE/release.yml', 'missing']]);
    assert.deepEqual(r07.targetDiff.obsolete, [{ path: '.github/ISSUE_TEMPLATE/improvement.yml', diskStatus: 'file' }]);
    writeFile(gh.dir, '.github/ISSUE_TEMPLATE/release.yml', 'name: Custom\n');
    const r07Conflict = assertReport(ws.inspect(gh.dir, { targetRef: 'v0.2.0', templatesDir: v2Tpl }), { state: 'outdated' });
    assert.deepEqual(r07Conflict.targetDiff.added.map(a => [a.path, a.diskStatus]), [['.github/ISSUE_TEMPLATE/release.yml', 'conflict']]);
    unlink(gh.dir, '.github/ISSUE_TEMPLATE/release.yml');
    assertReport(ws.inspect(gh.dir, { targetRef: undefined }), { intact: true, state: null, needsTargetRef: true });
    assertBroken(ws.inspect(ws.seedIntact('s09', 'github', { ofiddGitignore: '*.local.*\n' }).dir, { targetRef: 'v0.2.0' }), {
      reason: 'missing_ofidd_gitignore_entries', gitignore: { missingEntries: ['prep/', 'runtime/'] },
    });
    const s10 = ws.seedIntact('s10', 'github', { entrypoint: 'CUSTOM_AGENTS.md' });
    assertBroken(ws.inspect(s10.dir));
    assertIntact(ws.inspect(s10.dir, { entrypoint: 'CUSTOM_AGENTS.md' }));

    writeFile(ws.seedIntact('s12-corrupt').dir, '.ofidd/config.json', '{broken');
    assertBroken(ws.inspect(path.join(ws.tmpRoot, 's12-corrupt')));
    for (const [slug, local] of [['ref', { ref: 'v9.9.9' }], ['ws', { workspaceDir: '.ofidd' }]]) {
      const s = ws.seedIntact('s12-' + slug);
      writeFile(s.dir, '.ofidd/config.local.json', local);
      assertBroken(ws.inspect(s.dir));
    }

    writeFile(ws.tmpRoot, 'secret.json', gh.cfg);
    for (const [slug, mutate, reasons] of [
      ['main', s => { unlink(s.dir, '.ofidd/config.json'); symlink(s.dir, '.ofidd/config.json', ws.secretFile); }, []],
      ['local', s => symlink(s.dir, '.ofidd/config.local.json', ws.secretFile), []],
      ['tpl', s => { unlink(s.dir, '.github/pull_request_template.md'); symlink(s.dir, '.github/pull_request_template.md', ws.secretFile); }, []],
      ['gh-dir', s => { const r = path.join(ws.tmpRoot, 'real-gh'); fs.renameSync(path.join(s.dir, '.github'), r); symlink(s.dir, '.github', r); }, []],
      ['ofidd-dir', s => { const r = path.join(ws.tmpRoot, 'real-ofidd'); fs.renameSync(path.join(s.dir, '.ofidd'), r); symlink(s.dir, '.ofidd', r); }, ['unsafe_main_config', 'unsafe_ofidd_gitignore']],
      ['ofidd-ig', s => { unlink(s.dir, '.ofidd/.gitignore'); symlink(s.dir, '.ofidd/.gitignore', ws.secretFile); }, ['unsafe_ofidd_gitignore']],
      ['root-ig', s => symlink(s.dir, '.gitignore', ws.secretFile), ['unsafe_root_gitignore']],
    ]) {
      const s = ws.seedIntact('s14-' + slug);
      mutate(s);
      assertBroken(ws.inspect(s.dir), { reasons }, slug);
    }
    const symRootNoMain = ws.makeCase('s14-sym-root-no-main');
    symlink(symRootNoMain, '.gitignore', ws.secretFile);
    assertBroken(ws.inspect(symRootNoMain), { reason: 'unsafe_root_gitignore' });

    const s15 = ws.seedIntact('s15');
    const cfg15 = JSON.parse(readFile(s15.dir, '.ofidd/config.json'));
    delete cfg15.templates['.github/ISSUE_TEMPLATE/bug.yml'];
    writeFile(s15.dir, '.ofidd/config.json', cfg15);
    assert.deepEqual(assertBroken(ws.inspect(s15.dir), { reason: 'incomplete_templates_map' }).missingTemplates.map(m => [m.path, m.diskStatus]), [['.github/ISSUE_TEMPLATE/bug.yml', 'equal']]);
    writeFile(s15.dir, '.github/ISSUE_TEMPLATE/bug.yml', 'name: Cust\n');
    assert.equal(ws.inspect(s15.dir).missingTemplates[0].diskStatus, 'conflict');
    unlink(s15.dir, '.github/ISSUE_TEMPLATE/bug.yml');
    assert.equal(ws.inspect(s15.dir).missingTemplates[0].diskStatus, 'missing');
    symlink(s15.dir, '.github/ISSUE_TEMPLATE/bug.yml', ws.secretFile);
    const r15u = assertBroken(ws.inspect(s15.dir), { reason: 'unsafe_managed_template' }).missingTemplates[0];
    assert.deepEqual([r15u.diskStatus, r15u.targetState, r15u.symlinkPath], ['unsafe', 'symlink', '.github/ISSUE_TEMPLATE/bug.yml']);

    const v1Tpl = makeV2Templates(ws.makeCase, 'tpl-v1-15b', { removeImprovement: false });
    for (const [host, bugPath, relPath] of [
      ['github', '.github/ISSUE_TEMPLATE/bug.yml', '.github/ISSUE_TEMPLATE/release.yml'],
      ['gitlab', '.gitlab/issue_templates/Bug.md', '.gitlab/issue_templates/Release.md'],
    ]) {
      const dir = ws.makeCase('s15b-' + host);
      const rendered = writeTemplates(host, dir, { templatesDir: v1Tpl });
      writeFile(dir, 'AGENTS.md', '# Rules\nFollow OFIDD.\n');
      writeFile(dir, '.ofidd/.gitignore', CANONICAL_OFIDD_GITIGNORE);
      const cfg = { version: 1, ref: 'v0.1.0', host, templates: { ...rendered.templates } };
      delete cfg.templates[bugPath];
      delete cfg.templates[relPath];
      writeFile(dir, '.ofidd/config.json', cfg);
      const sortPair = rows => rows.sort((a, b) => cmpStr(a[0], b[0]));

      for (const [stage, mutate, diskStatus, obsStatus] of [
        ['equal', () => {}, 'equal', 'file'],
        ['conflict', () => { writeFile(dir, bugPath, 'C\n'); writeFile(dir, relPath, 'C\n'); }, 'conflict', 'file'],
        ['missing', () => { unlink(dir, bugPath); unlink(dir, relPath); }, 'missing', 'missing'],
        ['unsafe', () => { symlink(dir, bugPath, ws.secretFile); symlink(dir, relPath, ws.secretFile); }, 'unsafe', 'symlink'],
      ]) {
        mutate();
        const r = assertBroken(ws.inspect(dir, { targetRef: 'v0.2.0', recordedTemplatesDir: v1Tpl }), {
          reasons: stage === 'unsafe' ? ['incomplete_templates_map', 'unsafe_managed_template'] : ['incomplete_templates_map'],
        }, `${host}-${stage}`);
        assert.deepEqual(sortPair(r.missingTemplates.map(m => [m.path, m.diskStatus])), sortPair([[bugPath, diskStatus], [relPath, diskStatus]]));
        assert.deepEqual(r.targetDiff.added, []);
        if (stage !== 'missing' && stage !== 'unsafe') assert.ok(r.targetDiff.continuing.some(c => c.path === bugPath));
        assert.deepEqual(r.targetDiff.obsolete, [{ path: relPath, diskStatus: obsStatus }]);
        if (stage === 'unsafe') {
          assert.deepEqual(sortPair(r.missingTemplates.map(m => [m.path, m.targetState, m.symlinkPath])), sortPair([[bugPath, 'symlink', bugPath], [relPath, 'symlink', relPath]]));
        }
      }
    }

    for (const [slug, setup, spec] of [
      ['ptr', d => writeFile(d, 'AGENTS.md', 'Follow OFIDD rules.\n'), { reasons: ['missing_ofidd_config'], nonEmptyPriorEvidence: true, rulesFile: NONE_FILE }],
      ['tpl', d => writeTemplates('github', d), { reasons: ['missing_ofidd_config'], nonEmptyPriorEvidence: true }],
      ['ig', d => { writeFile(d, '.ofidd/.gitignore', CANONICAL_OFIDD_GITIGNORE); writeFile(d, '.gitignore', '.ofidd/\n'); }, { reasons: ['missing_ofidd_config', 'root_gitignore_ignores_ofidd'], hasPriorEvidence: ['.ofidd/.gitignore'] }],
      ['local', d => writeFile(d, '.ofidd/config.local.json', { skills: {} }), { reasons: ['missing_ofidd_config'], hasPriorEvidence: ['.ofidd/config.local.json'] }],
      ['agg', d => { writeFile(d, '.ofidd/config.local.json', '{broken'); writeFile(d, '.gitignore', '.ofidd/\n'); }, { reasons: ['invalid_local_json', 'missing_ofidd_config', 'root_gitignore_ignores_ofidd'] }],
    ]) {
      const dir = ws.makeCase('s16-' + slug);
      setup(dir);
      const r = assertBroken(ws.inspect(dir), spec, slug);
      if (slug === 'ptr') assert.deepEqual(r.missingTemplates, []);
    }

    const proto = ws.seedIntact('s17-proto');
    const cfg17 = JSON.parse(readFile(proto.dir, '.ofidd/config.json'));
    Object.defineProperty(cfg17.templates, '__proto__', { value: null, enumerable: true, configurable: true, writable: true });
    writeFile(proto.dir, '.ofidd/config.json', cfg17);
    const rProto = assertIntact(ws.inspect(proto.dir));
    assert.deepEqual([Object.hasOwn(rProto.templates, '__proto__'), rProto.templates.__proto__.status], [true, 'opted_out']);
    const crlf = ws.seedIntact('s17-crlf');
    writeFile(crlf.dir, '.github/pull_request_template.md', readFile(crlf.dir, '.github/pull_request_template.md').replace(/\n/g, '\r\n'));
    assert.equal(ws.inspect(crlf.dir).templates['.github/pull_request_template.md'].status, 'equal');
  });

  test('.ofidd/.gitignore, root .gitignore integration, and real git check-ignore smoke', t => {
    const ws = createWorkspace(t, 'ofidd-inrepo-ig-');
    const cases = [
      ['missing', { ofiddGitignore: null }, { state: 'broken', reason: 'missing_ofidd_gitignore', gitignore: { status: 'missing_file' } }],
      ['no-wild', { ofiddGitignore: 'config.local.json\nprep/\nruntime/\n' }, { state: 'broken', reason: 'missing_ofidd_gitignore_entries', gitignore: { missingEntries: ['*.local.*'] } }],
      ['no-prep', { ofiddGitignore: '*.local.*\nruntime/\n' }, { state: 'broken', reason: 'missing_ofidd_gitignore_entries', gitignore: { missingEntries: ['prep/'] } }],
      ['no-rt', { ofiddGitignore: '*.local.*\nprep/\n' }, { state: 'broken', reason: 'missing_ofidd_gitignore_entries', gitignore: { missingEntries: ['runtime/'] } }],
      ['ig-cfg', { ofiddGitignore: '*.local.*\nprep/\nruntime/\nconfig.json\n' }, { state: 'broken', reason: 'ofidd_gitignore_ignores_tracked', gitignore: { status: 'ignores_tracked', ignoresTrackedFiles: true } }],
      ['ig-self', { ofiddGitignore: '*.local.*\nprep/\nruntime/\n.gitignore\n' }, { state: 'broken', reason: 'ofidd_gitignore_ignores_tracked' }],
      ['catchall', { ofiddGitignore: '*\n' }, { state: 'broken', reason: 'ofidd_gitignore_ignores_tracked' }],
      ['both', { ofiddGitignore: '*.local.*\nprep/\nconfig.json\n' }, { state: 'broken', reasons: ['ofidd_gitignore_ignores_tracked', 'missing_ofidd_gitignore_entries'], gitignore: { missingEntries: ['runtime/'] } }],
      ['neg-prep', { ofiddGitignore: '*.local.*\nprep/*\n!prep/foo\nruntime/\n' }, { state: 'broken', reason: 'missing_ofidd_gitignore_entries', gitignore: { missingEntries: ['prep/'] } }],
      ['neg-loc', { ofiddGitignore: CANONICAL_OFIDD_GITIGNORE + '!notes.local.md\n' }, { state: 'broken', reason: 'missing_ofidd_gitignore_entries', gitignore: { missingEntries: ['*.local.*'] } }],
      ['neg-rt', { ofiddGitignore: '*.local.*\nprep/\nruntime/*\n!runtime/a\n' }, { state: 'broken', gitignore: { missingEntries: ['runtime/'] } }],
      ['posix-root', { rootGitignore: '.ofidd/[[:alpha:]]onfig.json\n' }, { state: 'broken', reason: 'unsafe_root_gitignore', rootGitignore: { status: 'unsafe', targetState: 'unsupported_syntax' } }],
      ['posix-ofidd', { ofiddGitignore: CANONICAL_OFIDD_GITIGNORE + '[[:alpha:]]onfig.json\n' }, { state: 'broken', reason: 'unsafe_ofidd_gitignore', gitignore: { status: 'unsafe', targetState: 'unsupported_syntax' } }],
      ['root-dir', { rootGitignore: '.DS_Store\n.ofidd/\n' }, { state: 'broken', reason: 'root_gitignore_ignores_ofidd', rootGitignore: { status: 'ignores_ofidd', ignoresOfiddTracked: true } }],
      ...['*.local.*\nprep/\n!prep/\nruntime/\n', '*.local.*/\nprep/\nruntime/\n', CANONICAL_OFIDD_GITIGNORE + '!*.md\n',
        '*.local.*\nprep**__ofidd_probe__\nruntime/\n', '*.local.*\nprep[!x]__ofidd_probe__\nruntime/\n']
        .map((ofiddGitignore, i) => ['broken-ig-' + i, { ofiddGitignore }, { state: 'broken' }]),
      ...['*.local.*\nprep/*\nruntime/*\n', CANONICAL_OFIDD_GITIGNORE + 'my-cache/\n!my-cache/keep.txt\n', '\uFEFF' + CANONICAL_OFIDD_GITIGNORE]
        .map((ofiddGitignore, i) => ['ok-ig-' + i, { ofiddGitignore }, { state: 'up-to-date' }]),
      ...['\uFEFF.ofidd/\n', '.ofidd/config.json\n', '.ofidd/.gitignore\n', '.ofidd/\n!.ofidd/config.json\n!.ofidd/.gitignore\n']
        .map((rootGitignore, i) => ['root-ig-' + i, { rootGitignore }, { state: 'broken', reason: 'root_gitignore_ignores_ofidd' }]),
    ];
    for (const [slug, opts, spec] of cases) assertReport(ws.inspect(ws.seedIntact('s11-' + slug, 'github', opts).dir), spec, slug);

    const caseFold = ws.seedIntact('s11-casefold', 'github', { rootGitignore: '.OFIDD/\n', git: true });
    gitRun(caseFold.dir, ['config', 'core.ignorecase', 'true']);
    assertBroken(ws.inspect(caseFold.dir), { reason: 'root_gitignore_ignores_ofidd' });

    const gitDir = ws.makeCase('s19-git-ignore');
    gitRun(gitDir, ['init', '-q']);
    writeFile(gitDir, '.ofidd/.gitignore', CANONICAL_OFIDD_GITIGNORE);
    assert.equal(fs.existsSync(path.join(gitDir, '.gitignore')), false);
    const ignored = rel => {
      const res = spawnSync('git', ['-c', 'core.excludesFile=/dev/null', 'check-ignore', '-q', '--no-index', rel], { cwd: gitDir, env: gitEnv });
      assert.ok(res.status === 0 || res.status === 1);
      return res.status === 0;
    };
    for (const p of ['.ofidd/config.local.json', '.ofidd/notes.local.md', '.ofidd/prep/plan.md', '.ofidd/runtime/trust-gates/receipt.json']) assert.equal(ignored(p), true, p);
    for (const p of ['.ofidd/config.json', '.ofidd/.gitignore', '.ofidd/rules.md', '.ofidd/local.md', DEFAULT_CHECK]) assert.equal(ignored(p), false, p);
  });

  test('rulesFile discovery, safety, collisions, ignore interaction, EACCES, and invalid main JSON', t => {
    const ws = createWorkspace(t, 'ofidd-inrepo-rules-');
    const unsafeSpec = (p, state, source = 'config', sym = null, reasons = ['unsafe_rules_file']) => ({
      state: 'broken', reasons, rulesFile: unsafeFile(p, state, source, sym), effective: { rulesFile: null },
    });

    const s20 = ws.seedIntact('s20');
    writeFile(s20.dir, '.ofidd/rules.md', '# R\n');
    assertIntact(ws.inspect(s20.dir), { rulesFile: okFile('.ofidd/rules.md'), effective: { rulesFile: '.ofidd/rules.md' } });

    const s21 = ws.seedIntact('s21', 'github', { extraConfig: { rulesFile: 'docs/ofidd-rules.md' } });
    writeFile(s21.dir, 'docs/ofidd-rules.md', '# R\n');
    assertIntact(ws.inspect(s21.dir), { rulesFile: okFile('docs/ofidd-rules.md', 'config'), effective: { rulesFile: 'docs/ofidd-rules.md' } });

    const s22 = ws.seedIntact('s22', 'github', { extraConfig: { rulesFile: 'docs/ofidd-rules.md' } });
    writeFile(s22.dir, 'docs/ofidd-rules.md', '# C\n');
    writeFile(s22.dir, '.ofidd/rules.md', '# D\n');
    assertIntact(ws.inspect(s22.dir), { rulesFile: okFile('docs/ofidd-rules.md', 'config'), effective: { rulesFile: 'docs/ofidd-rules.md' } });
    unlink(s22.dir, '.ofidd/rules.md');
    symlink(s22.dir, '.ofidd/rules.md', ws.secretFile);
    assertIntact(ws.inspect(s22.dir), { rulesFile: okFile('docs/ofidd-rules.md', 'config') });

    const s23 = ws.seedIntact('s23', 'github', { extraConfig: { rulesFile: 'docs/missing-rules.md' } });
    for (const seedDefault of [false, true]) {
      if (seedDefault) writeFile(s23.dir, '.ofidd/rules.md', '# D\n');
      assertBroken(ws.inspect(s23.dir), { reason: 'missing_rules_file', rulesFile: { path: 'docs/missing-rules.md', source: 'config', status: 'missing' }, effective: { rulesFile: null } });
    }

    const realDocs = ws.makeCase('real-docs');
    writeFile(realDocs, 'rules.md', '# R\n');
    for (const [slug, mutate, state, sym] of [
      ['sym', d => symlink(d, 'docs/rules.md', ws.secretFile), 'symlink', 'docs/rules.md'],
      ['dir', d => mkdir(d, 'docs/rules.md'), 'not_file', null],
      ['sym-p', d => symlink(d, 'docs', realDocs), 'symlink', 'docs'],
      ['file-p', d => writeFile(d, 'docs', 'x\n'), 'not_dir', null],
    ]) {
      const s = ws.seedIntact('s24-' + slug, 'github', { extraConfig: { rulesFile: 'docs/rules.md' } });
      mutate(s.dir);
      assertReport(ws.inspect(s.dir), unsafeSpec('docs/rules.md', state, 'config', sym), slug);
    }

    const s25 = ws.seedIntact('s25');
    symlink(s25.dir, '.ofidd/rules.md', ws.secretFile);
    assertReport(ws.inspect(s25.dir), unsafeSpec('.ofidd/rules.md', 'symlink', 'auto', '.ofidd/rules.md'));
    const s26 = ws.makeCase('s26');
    symlink(s26, '.ofidd/rules.md', ws.secretFile);
    assertBroken(ws.inspect(s26), { reason: 'unsafe_rules_file', priorEvidence: [], rulesFile: unsafeFile('.ofidd/rules.md', 'symlink', 'auto', '.ofidd/rules.md') });
    const s27 = ws.makeCase('s27');
    writeFile(s27, '.ofidd/rules.md', '# R\n');
    assertReport(ws.inspect(s27), { state: 'uninitialized', priorEvidence: [], exactReasons: [], effective: null, rulesFile: okFile('.ofidd/rules.md') });

    for (const [i, rulesFile] of ['.ofidd/config.json', '.ofidd/config.local.json', '.ofidd/.gitignore', '.gitignore', '.ofidd/prep', '.ofidd/runtime', '.ofidd/runtime/receipt.json', '.github/ISSUE_TEMPLATE/release.yml'].entries()) {
      assertBroken(ws.inspect(ws.seedIntact('s28-nm-' + i, 'github', { extraConfig: { rulesFile } }).dir), { reason: 'schema_invalid_main_config', effective: null }, rulesFile);
    }

    for (const [slug, rulesFile, seedOpts, mutate] of [
      ['pr-tpl', '.github/pull_request_template.md', {}, () => {}],
      ['ep', 'AGENTS.md', {}, () => {}],
      ['prep', '.ofidd/prep/plan.md', {}, d => writeFile(d, '.ofidd/prep/plan.md', '# P\n')],
      ['rt', '.ofidd/runtime/notes.md', {}, d => writeFile(d, '.ofidd/runtime/notes.md', '# R\n')],
      ['loc', '.ofidd/custom.local.md', {}, d => writeFile(d, '.ofidd/custom.local.md', '# L\n')],
      ['loc-noig', '.ofidd/custom.local.md', { ofiddGitignore: null }, d => writeFile(d, '.ofidd/custom.local.md', '# L\n')],
      ['nested-loc', '.ofidd/nested/.local.md', {}, d => { writeFile(d, '.ofidd/nested/.gitignore', '!.local.md\n'); writeFile(d, '.ofidd/nested/.local.md', '# L\n'); }],
      ['loc-dir', '.ofidd/foo.local.dir/rules.md', {}, d => writeFile(d, '.ofidd/foo.local.dir/rules.md', '# L\n')],
      ['optout-tpl', '.github/pull_request_template.md', {}, d => {
        const c = JSON.parse(readFile(d, '.ofidd/config.json'));
        c.templates['.github/pull_request_template.md'] = null;
        writeFile(d, '.ofidd/config.json', c);
        unlink(d, '.github/pull_request_template.md');
      }],
    ]) {
      const s = ws.seedIntact('s28-c-' + slug, 'github', { ...seedOpts, extraConfig: { rulesFile } });
      mutate(s.dir);
      assertReport(ws.inspect(s.dir), unsafeSpec(rulesFile, 'collision'), slug);
    }

    const v2Tpl = makeV2Templates(ws.makeCase, 'tpl-v2-rules');
    const addedGl = ws.seedIntact('s28-gl', 'gitlab', { extraConfig: { rulesFile: '.gitlab/issue_templates/Release.md' } });
    writeFile(addedGl.dir, '.gitlab/issue_templates/Release.md', '# R\n');
    assertReport(ws.inspect(addedGl.dir, { targetRef: 'v0.2.0', templatesDir: v2Tpl }), unsafeSpec('.gitlab/issue_templates/Release.md', 'collision'));
    assertReport(ws.inspect(ws.seedIntact('s28-auto-ep', 'github', { entrypoint: '.ofidd/rules.md' }).dir, { entrypoint: '.ofidd/rules.md' }), unsafeSpec('.ofidd/rules.md', 'collision', 'auto'));
    assertBroken(ws.inspect(ws.makeCase('s28-empty-ep'), { entrypoint: '.ofidd/rules.md' }), { reason: 'unsafe_rules_file', rulesFile: unsafeFile('.ofidd/rules.md', 'collision') });

    const caseCfg = ws.seedIntact('s28-case-a', 'github', { extraConfig: { rulesFile: 'agents.md' }, git: true });
    gitRun(caseCfg.dir, ['config', 'core.ignorecase', 'true']);
    assertReport(ws.inspect(caseCfg.dir), unsafeSpec('agents.md', 'collision'));
    const caseEntry = ws.makeCase('s28-case-e');
    gitRun(caseEntry, ['init', '-q']);
    gitRun(caseEntry, ['config', 'core.ignorecase', 'true']);
    assertBroken(ws.inspect(caseEntry, { entrypoint: '.OFIDD/RULES.MD' }), { reasons: ['unsafe_rules_file', 'unsafe_entrypoint'], rulesFile: unsafeFile('.ofidd/rules.md', 'collision') });
    const epOv = ws.seedIntact('s28-ep-ov', 'github', { entrypoint: '.ofidd/rules.md', extraConfig: { rulesFile: 'README.md' } });
    writeFile(epOv.dir, 'README.md', '# R\n');
    assertBroken(ws.inspect(epOv.dir, { entrypoint: '.ofidd/rules.md' }), { reason: 'unsafe_entrypoint', entrypoint: { status: 'unsafe', targetState: 'collision' } });

    const realGit = ws.makeCase('real-git');
    gitRun(realGit, ['init', '-q']);
    const overlong = 'a'.repeat(300) + '.md';
    for (const [slug, seedOpts, mutate, spec] of [
      ['ofidd-def', { ofiddGitignore: CANONICAL_OFIDD_GITIGNORE + 'rules.md\n' }, d => writeFile(d, '.ofidd/rules.md', '# I\n'), unsafeSpec('.ofidd/rules.md', 'ignored', 'auto')],
      ['root-cfg', { extraConfig: { rulesFile: 'local-rules.md' }, rootGitignore: 'local-rules.md\n' }, d => writeFile(d, 'local-rules.md', '# I\n'), unsafeSpec('local-rules.md', 'ignored')],
      ['root-def', { rootGitignore: '.ofidd/rules.md\n' }, d => writeFile(d, '.ofidd/rules.md', '# I\n'), unsafeSpec('.ofidd/rules.md', 'ignored', 'auto')],
      ['nested', { extraConfig: { rulesFile: 'docs/rules.md' } }, d => { writeFile(d, 'docs/.gitignore', 'rules.md\n'); writeFile(d, 'docs/rules.md', '# I\n'); }, unsafeSpec('docs/rules.md', 'ignored')],
      ['nested-sym', { extraConfig: { rulesFile: 'docs/rules.md' } }, d => { writeFile(d, 'docs/rules.md', '# R\n'); symlink(d, 'docs/.gitignore', ws.secretFile); }, unsafeSpec('docs/rules.md', 'symlink', 'config', 'docs/.gitignore')],
      ['nested-posix', { extraConfig: { rulesFile: 'docs/rules.md' } }, d => { writeFile(d, 'docs/.gitignore', '[[:alpha:]]ules.md\n'); writeFile(d, 'docs/rules.md', '# R\n'); }, unsafeSpec('docs/rules.md', 'unsupported_syntax')],
      ['neg-ofidd', { rootGitignore: '*.md\n', ofiddGitignore: CANONICAL_OFIDD_GITIGNORE + '!rules.md\n' }, d => writeFile(d, '.ofidd/rules.md', '# O\n'), { state: 'up-to-date', rulesFile: okFile('.ofidd/rules.md'), effective: { rulesFile: '.ofidd/rules.md' } }],
      ['neg-docs', { extraConfig: { rulesFile: 'docs/rules.md' }, rootGitignore: '*.md\n' }, d => { writeFile(d, 'docs/.gitignore', '!rules.md\n'); writeFile(d, 'docs/rules.md', '# O\n'); }, { state: 'up-to-date', rulesFile: okFile('docs/rules.md', 'config'), effective: { rulesFile: 'docs/rules.md' } }],
      ['neg-p-docs', { extraConfig: { rulesFile: 'docs/rules.md' }, rootGitignore: 'docs/\n' }, d => { writeFile(d, 'docs/.gitignore', '!rules.md\n'); writeFile(d, 'docs/rules.md', '# I\n'); }, unsafeSpec('docs/rules.md', 'ignored')],
      ['neg-p-ofidd', { rootGitignore: '.ofidd/\n', ofiddGitignore: CANONICAL_OFIDD_GITIGNORE + '!rules.md\n' }, d => writeFile(d, '.ofidd/rules.md', '# I\n'), unsafeSpec('.ofidd/rules.md', 'ignored', 'auto')],
      ['root-sym', {}, d => { writeFile(d, '.ofidd/rules.md', '# R\n'); symlink(d, '.gitignore', ws.secretFile); }, { state: 'broken', reasons: ['unsafe_root_gitignore', 'unsafe_rules_file'], rulesFile: { status: 'unsafe' }, effective: { rulesFile: null } }],
      ['root-posix', { rootGitignore: '[[:alpha:]]ules.md\n' }, d => writeFile(d, '.ofidd/rules.md', '# R\n'), { state: 'broken', reasons: ['unsafe_root_gitignore', 'unsafe_rules_file'], rulesFile: { status: 'unsafe' }, effective: { rulesFile: null } }],
      ['git-ex', { git: true }, d => { writeFile(d, '.git/info/exclude', '.ofidd/rules.md\n'); writeFile(d, '.ofidd/rules.md', '# E\n'); }, unsafeSpec('.ofidd/rules.md', 'ignored', 'auto')],
      ['git-err', {}, d => { writeFile(d, '.git', 'gitdir: /nonexistent-ofidd-gitdir\n'); writeFile(d, '.ofidd/rules.md', '# R\n'); }, unsafeSpec('.ofidd/rules.md', 'git_error', 'auto')],
      ['git-sym', {}, d => { symlink(d, '.git', path.join(realGit, '.git')); writeFile(d, '.ofidd/rules.md', '# R\n'); }, unsafeSpec('.ofidd/rules.md', 'git_error', 'auto')],
      ['overlong', { extraConfig: { rulesFile: overlong } }, () => {}, unsafeSpec(overlong, 'unreadable')],
    ]) {
      const s = ws.seedIntact('s29-' + slug, 'github', seedOpts);
      mutate(s.dir);
      assertReport(ws.inspect(s.dir), spec, slug);
    }

    const rootNoCfg = ws.makeCase('s29-root-nocfg');
    writeFile(rootNoCfg, '.gitignore', '.ofidd/\n');
    writeFile(rootNoCfg, '.ofidd/rules.md', '# I\n');
    assertBroken(ws.inspect(rootNoCfg), { reason: 'unsafe_rules_file', rulesFile: unsafeFile('.ofidd/rules.md', 'ignored') });

    const magic = ws.seedIntact('s29-magic', 'github', { extraConfig: { rulesFile: ':(glob)rules.md' }, git: true });
    writeFile(magic.dir, ':(glob)rules.md', '# M\n');
    assertIntact(ws.inspect(magic.dir), { rulesFile: okFile(':(glob)rules.md', 'config'), effective: { rulesFile: ':(glob)rules.md' } });
    writeFile(magic.dir, '.git/info/exclude', ':(glob)rules.md\n');
    assertReport(ws.inspect(magic.dir), unsafeSpec(':(glob)rules.md', 'ignored'));

    if (IS_NON_ROOT_POSIX) {
      for (const [slug, seedOpts, writeRel, chmodRel, restore, spec] of [
        ['unread', {}, '.ofidd/rules.md', '.ofidd/rules.md', 0o644, unsafeSpec('.ofidd/rules.md', 'unreadable', 'auto')],
        ['locked-p', { extraConfig: { rulesFile: 'locked/rules.md' } }, 'locked/rules.md', 'locked', 0o755, unsafeSpec('locked/rules.md', 'unreadable')],
        ['locked-ofidd', {}, '.ofidd/rules.md', '.ofidd', 0o755, { state: 'broken', reasons: ['unsafe_main_config', 'unsafe_ofidd_gitignore', 'unsafe_rules_file'], rulesFile: { status: 'unsafe', targetState: 'unreadable' }, effective: null }],
      ]) {
        const s = ws.seedIntact('s29-' + slug, 'github', seedOpts);
        writeFile(s.dir, writeRel, '# L\n');
        withChmod(path.join(s.dir, chmodRel), 0o000, restore, () => assertReport(ws.inspect(s.dir), spec, slug));
      }
    }

    for (const [slug, mutate, spec] of [
      ['none', () => {}, { notReasons: ['unsafe_rules_file'], rulesFile: NONE_FILE }],
      ['regular', d => writeFile(d, '.ofidd/rules.md', '# R\n'), { notReasons: ['unsafe_rules_file'], rulesFile: okFile('.ofidd/rules.md') }],
      ['symlink', d => symlink(d, '.ofidd/rules.md', ws.secretFile), { reason: 'unsafe_rules_file', rulesFile: unsafeFile('.ofidd/rules.md', 'symlink', 'auto', '.ofidd/rules.md') }],
    ]) {
      const s = ws.seedIntact('s30-' + slug);
      writeFile(s.dir, '.ofidd/config.json', '{broken');
      mutate(s.dir);
      assertBroken(ws.inspect(s.dir), { reason: 'invalid_main_json', effective: null, ...spec }, slug);
    }
  });

  test('tracked or unignored .ofidd/config.local.json fails closed and integrates with hygiene', async t => {
    const ws = createWorkspace(t, 'ofidd-inrepo-localtrack-');
    const skills = { companion: 'declined' };
    const override = { companion: 'enabled' };
    const local = '.ofidd/config.local.json';

    for (const [repoSlug, setupSlug] of [['local-git', 'local-git'], ['local-parent', 'local-parent/app']]) {
      const { dir, cfg } = ws.seedIntact(setupSlug, 'github', { extraConfig: { skills } });
      gitRun(ws.makeCase(repoSlug), ['init', '-q', '-b', 'main']);
      const check = () => ws.inspect(dir, { targetRef: cfg.ref });
      const assertUnsafe = targetState => assertBroken(check(), {
        intact: false, reason: 'unsafe_local_config', config: { local: { targetState, valid: false } }, effective: { skills },
      });

      writeFile(dir, local, { skills: override });
      assert.deepEqual(check().effective.skills, override);
      writeFile(dir, '.ofidd/.gitignore', CANONICAL_OFIDD_GITIGNORE + '!config.local.json\n');
      assertUnsafe('not_ignored');
      writeFile(dir, '.ofidd/.gitignore', CANONICAL_OFIDD_GITIGNORE);
      gitRun(dir, ['add', '-f', local]);
      assertUnsafe('tracked');
      unlink(dir, local);
      assertUnsafe('tracked');
      writeFile(dir, local, { skills: override });
      gitRun(dir, ['commit', '-q', '-m', 'Track local config']);
      assertUnsafe('tracked');
      gitRun(dir, ['rm', '--cached', '-q', local]);
      assertUnsafe('tracked');
    }

    const stagedOnly = ws.makeCase('local-staged-only');
    gitRun(stagedOnly, ['init', '-q', '-b', 'main']);
    writeFile(stagedOnly, local, { skills: override });
    gitRun(stagedOnly, ['add', '-f', local]);
    unlink(stagedOnly, local);
    const assertTracked = () => assertBroken(ws.inspect(stagedOnly, { targetRef: undefined }), {
      reason: 'unsafe_local_config', config: { local: { targetState: 'tracked' } },
    });
    assertTracked();
    const scan = checks => runHygieneChecks({ repo: stagedOnly, checks, env: ws.cliEnv, homeDir: ws.fakeHome });
    await assert.rejects(scan('git-tracking-boundary'), /unsafe_local_config/);
    gitRun(stagedOnly, ['commit', '-qm', 'Track local override alone']);
    gitRun(stagedOnly, ['rm', '--cached', '-q', local]);
    assertTracked();
    assert.equal((await scan('git-tracking-boundary')).exitCode, 0);
    await assert.rejects(scan('doc-links'), /unsafe_local_config/);
  });
});
