import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runHygieneChecks } from '../../skills/ofidd/scripts/check-hygiene.mjs';
import { description, id, run } from '../../skills/ofidd/scripts/hygiene-checks/doc-headers.mjs';
import { createGitFixture, gitEnv } from '../helpers/git-fixture.mjs';
import { createHygieneContext, PASS as pass } from '../helpers/hygiene-context.mjs';

const header = 'Owns: Backups\nExcludes: Restore\nRecheck when: Storage changes';
const check = (files, overrides = {}) => run(createHygieneContext(files, overrides));

test('exports the registered check and skips external repo scans before accessing the snapshot', async () => {
  assert.equal(id, 'doc-headers');
  assert.ok(description.trim());
  assert.deepEqual(await run({ activeMode: 'external', scope: 'repo' }), pass);
});

test('accepts plain and formatted fields before the body, with optional metadata and title', async () => {
  assert.deepEqual(await check({
    'policy.md': header + '\n\n# Backups',
    'docs/guide.markdown': '\uFEFF---\r\ntitle: Guide\r\n---\r\n\r\n# Guide\r\n\r\n' +
      '> **Owns:** A\r\n> **Excludes:** B\r\n> **Recheck when:** C\r\n\r\nBody.',
    'runbooks/recover.MD': '# Title\n**Owns**: A\n**Excludes**: B\n**Recheck when**: C',
    'nested/design.md': '\n> Owns: A\n>\n> Excludes: B\n> Recheck when: C',
    'docs/setext.md': 'Backup policy\n=============\n\n' + header,
    'docs/quoted.md': '>  **Owns:** A\n>  **Excludes:** B\n>  **Recheck when:** C',
    'wrapped.md': 'Owns: Storage\nand retention\nExcludes: Restore\n  and recovery\nRecheck when: Upgrading',
    'list.md': '- *Owns:* Backups\n- _Excludes:_ Restore\n- **Recheck When: Storage changes**',
    'star.md': '* **Owns** : Backups\n* EXCLUDES : Restore\n* Recheck when : Storage changes',
    'links.md': 'Owns: <https://example.org>\nExcludes: <mailto:a@example.org>\nRecheck when: x < y',
    'comments.md': '<!-- SPDX\nlicense -->\n# Title\n<!-- note -->\n' + header,
    'code.md': header.replace('Backups', 'Escaping `<!--` markers. <!-- annotation -->'),
    'multiline-code.md': header.replace('Backups', 'Escaping `a\n<!-- marker` safely.'),
    'multiline-ticks.md': header.replace('Backups', 'Escaping ``a\n<!-- marker`` safely.'),
    'ticks.md': header.replace('Backups', 'Escaping ``` <!-- ``` markers.'),
    'toml.md': '\uFEFF+++\rtitle = "Test"\r+++\r# Doc\r' + header.replaceAll('\n', '\r'),
  }), pass);
});

test('reports a single actionable block per incomplete document at its header', async () => {
  const result = await check({
    'docs/absent.md': '# Title\n\nBody',
    'docs/partial.md': '---\ntitle: Spec\n---\nOwns: A\nRecheck when: B',
    'docs/empty.md': '> **Owns:** A\n> **Excludes:**   \n> **Recheck when:** C',
  });
  assert.equal(result.status, 'fail');
  assert.deepEqual(result.findings.map(({ path, line }) => [path, line]), [
    ['docs/absent.md', 3], ['docs/partial.md', 4], ['docs/empty.md', 2],
  ]);
  for (const finding of result.findings) {
    assert.equal(finding.severity, 'block');
    assert.match(finding.message, /Excludes/);
    assert.match(finding.fix, /header/i);
  }
  assert.match(result.findings[0].message, /Owns.*Recheck when/);
  assert.doesNotMatch(result.findings[1].message, /Owns|Recheck when/);
});

test('each field needs its own nonblank value', async () => {
  for (const field of ['Owns', 'Excludes', 'Recheck when']) {
    const text = header.replace(new RegExp(field + ': .*'), field + ': \t');
    const { findings } = await check({ 'spec.md': text });
    assert.equal(findings.length, 1);
    assert.ok(findings[0].message.includes(field));
  }
});

test('list items, separate or nested blockquotes and block HTML cannot fill empty fields', async () => {
  for (const marker of ['-', '*', '+']) {
    const text = 'Owns: A\nExcludes:\nUnrelated item\nRecheck when: C'.replace(/^/gm, marker + ' ');
    assert.deepEqual((await check({ 'list.md': text })).findings.map(f => [f.line, /Excludes/.test(f.message)]), [[2, true]], marker);
  }
  const blocked = [
    '\n1. Install.', '\n12) Install.', '\n> [!NOTE]\n> Details.', '\n  > Quoted body', '\n<div>Body</div>',
  ].map(tail => header.replace('Storage changes', tail));
  blocked.push(header.replace(/^/gm, '> ').replace('Storage changes', '\n> > Quoted body'));
  for (const text of blocked) assert.equal((await check({ 'doc.md': text })).findings[0]?.line, 3, text);
  const valid = {
    'quoted.md': header.replace(/^/gm, '> '), 'plus.md': header.replace(/^/gm, '+ '),
    'inline-html.md': header.replace('Storage changes', '\n<em>Upgrade</em>'),
    'email.md': header.replace('Restore', '<user@example.com>'),
  };
  assert.deepEqual(await check(valid), pass);
  const changes = Object.keys(valid).map(path => ({ path, status: 'added', addedLines: null }));
  assert.deepEqual((await check(valid, { activeMode: 'external', scope: 'diff', changes })).findings.map(f => f.path), Object.keys(valid));
});

test('same-quote continuations and multiline inline code bound field content and diff attribution', async () => {
  const quoted = header.replace(/^/gm, '> ');
  const docs = {
    'wrapped.md': quoted.replace('Backups', 'Storage\n> and retention'),
    'final.md': quoted.replace('Recheck when: Storage changes', '**Recheck when:**\n> C'),
    'indented.md': quoted + '\n>   or policy changes',
    'code.md': quoted.replace('Storage changes', '`sample\n>   updated`'),
    'body.md': quoted + '\n  > Body prose',
    'plain-code.md': header.replace('Storage changes', '`sample\nupdated`'),
    'after-code.md': header.replace('Storage changes', '`sample\nupdated`\nBody'),
  };
  assert.deepEqual(await check(docs), pass);
  const changes = Object.keys(docs).map(path => ({
    path, status: 'modified', addedLines: [path === 'wrapped.md' ? 2 : path === 'after-code.md' ? 5 : 4],
  }));
  assert.deepEqual((await check(docs, { activeMode: 'external', scope: 'diff', changes })).findings.map(f => f.path),
    ['wrapped.md', 'final.md', 'indented.md', 'code.md', 'plain-code.md']);

  const masked = {
    'single.md': 'Owns: `sample\nExcludes: B\nRecheck when: C`',
    'same-quote.md': '> Owns: `sample\n> Excludes: B\n> Recheck when: C`',
  };
  assert.deepEqual((await check(masked)).findings.map(f => f.path), Object.keys(masked));
  const added = Object.keys(masked).map(path => ({ path, status: 'added', addedLines: null }));
  assert.deepEqual(await check(masked, { activeMode: 'external', scope: 'diff', changes: added }), pass);
  const [empty] = (await check({ 'real.md': 'Owns: `example\nExcludes: fake\nend`\nExcludes:\nRecheck when: C' })).findings;
  assert.equal(empty.line, 4);
  assert.match(empty.message, /empty.*Excludes/i);
});

test('does not count fields in metadata, body prose, examples or repeated labels', async () => {
  const docs = {
    'meta.md': '---\n' + header + '\n---\n# Spec\nBody',
    'unclosed.md': '---\n' + header,
    'example.md': '# Title\n\n```md\n' + header + '\n```',
    'indented.md': header.replace(/^/gm, '    '),
    'quoted-code.md': header.replace(/^/gm, '>     '),
    'later.md': 'Overview.\n' + header,
    'interrupted.md': header.replace('Excludes:', '\nBody\nExcludes:'),
    'heading.md': header.replace('Excludes:', '## Body\nExcludes:'),
    'repeated.md': header.replace('Excludes:', 'Owns:'),
    'duplicate.md': header + '\n**OWNS:** Again',
    'empty-first.md': 'Owns:\n' + header,
    'not-frontmatter.md': '\n---\ntitle: Test\n---\n' + header,
    'commented.md': '<!--\n' + header + '\n-->\nBody',
    'comment-value.md': header.replace('Backups', '<!-- todo -->'),
    'placeholder.md': header.replace('Backups', '<one-line invariant/scope>'),
    'template.md': header.replace('Restore', '<...>'),
    'bold.md': header.replace('Backups', '**<one-line invariant>**'),
    'italic.md': header.replace('Backups', '*<...>*'),
    'emphasis.md': header.replace('Backups', '_<...>_'),
    'triple.md': header.replace('Backups', '***<...>***'),
    'nested.md': header.replace('Backups', '**_<...>_**'),
    'break.md': header.replace('Storage changes', '\n---\nBody'),
    'spaced-break.md': header.replace('Storage changes', '\n- - -\nBody'),
    'quoted-break.md': header.replace('Storage changes', '\n> * * *\nBody'),
    'stars.md': header.replace('Storage changes', '\n***\nBody'),
    'underscores.md': header.replace('Storage changes', '\n___\nBody'),
    'setext.md': header.replace('Storage changes', '\n===\nBody'),
  };
  assert.deepEqual((await check(docs)).findings.map(f => f.path), Object.keys(docs));
});

test('exempts minimal community/legal docs, OFIDD assets, dot-directories, and active managed templates', async () => {
  const paths = [
    'README.md', 'packages/a/README.md', 'i18n/README.zh-CN.md', 'CONTRIBUTING.md', 'CHANGELOG.md',
    'SECURITY.md', 'CODE_OF_CONDUCT.md', 'LICENSE.md', 'COPYING.md', 'NOTICE.md',
    'pkg/SECURITY.md', 'pkg/readme.pt_BR.md',
    'AGENTS.md', '.ofidd/rules.md', '.ofidd/rules.local.md', '.ofidd/prep/draft.md', '.ofidd/runtime/proof.md',
    '.trust-gates/rules.md', '.truth-lines/prep/draft.md', '.claude/commands/run.md',
    'plugins/opencode/.opencode/commands/legion.md', '.changeset/foo.md',
    '.github/ISSUE_TEMPLATE.md', '.github/PULL_REQUEST_TEMPLATE.md', '.github/runbooks/deploy.md',
    '.github/ISSUE_TEMPLATE/bug.md', '.gitlab/ops.md', '.gitlab/merge_request_templates/Default.md',
    '.agents/skills/deploy/notes.md', '.other/skills/build/notes.md',
    'notes.txt', 'docs/file.md.bak',
  ];
  const inspectFile = file => assert.fail('Unexpected inspection of ' + file);
  assert.deepEqual(await check({}, { allTrackedFiles: paths, inspectFile }), pass);
  assert.deepEqual(await check({}, {
    allTrackedFiles: ['docs/agent.md', 'policy/team.md', 'docs/managed-pr.md'],
    entrypoint: 'docs/agent.md', rulesFile: 'policy/team.md', managedTemplates: ['docs/managed-pr.md'], inspectFile,
  }), pass);
});

test('detects skill trees by regular snapshot manifests, independent of directory names', async () => {
  const docs = {
    'bundles/release/SKILL.markdown': 'Skill', 'bundles/release/deep/reference.md': 'Reference',
    'tools/jobs/SKILL.Md': 'Skill', 'tools/jobs/notes.md': 'Notes',
    'tools/manual/SKILL.md': 'link', 'tools/manual/notes.md': 'Notes',
  };
  const result = await check(docs, {
    inspectFile: file => ({ kind: file === 'tools/manual/SKILL.md' ? 'symlink' : 'file' }),
  });
  assert.deepEqual(result.findings.map(f => f.path), ['tools/manual/notes.md']);
});

test('keeps standalone docs, non-dot-dir fixtures/vendor/templates, and dot-files in scope unless configured', async () => {
  const paths = [
    'skill.md', 'docs/skill.md', 'docs/ordinary.md',
    'design.md', 'docs/ops/restore.markdown', 'runbooks/rollback.MARKDOWN', 'docs/playbooks/ops.md',
    'skills/build/references/build.md', 'skills/build/harness/setup.md',
    'skills/build/assets/guide.md', 'skills/build/playbooks/start.md', 'docs/rules.md',
    'CLAUDE.md', 'GEMINI.md', 'templates-guide.md', '.hidden.md', 'docs/.notes.md',
    'vendor/docs/guide.md', 'a/third_party/z.md', 'tests/fixtures/a.md', 'tests/__fixtures__/b.md',
    'testdata/doc.md', 'pkg/Templates/issue.md', 'x.example.md', 'PULL_REQUEST_TEMPLATE.md',
    'docs/issue_templates/question.md', 'AUTHORS.md', 'SUPPORT.md', 'pkg/HISTORY.md', 'pkg/CHANGES.markdown',
  ];
  const result = await check(Object.fromEntries(paths.map(file => [file, '# Doc\nBody'])));
  assert.deepEqual(result.findings.map(f => f.path), paths);
});

test('in-repo hygiene config exempts exact paths and globs while external mode ignores both dot-dirs and hygiene', async () => {
  const docs = {
    'vendor/lib/guide.md': '# Vendor\nBody',
    'tests/testdata/sample.md': '# Fixture\nBody',
    'plugins/foo/commands/legion.md': '# Command\nBody',
    'strategies/edd/STRATEGY.md': '# Strategy\nBody',
    'docs/sample.example.md': '# Example\nBody',
    'docs/regular.md': '# Regular\nBody',
  };
  const hygiene = {
    ignore: ['vendor/**', '**/testdata/**'],
    checks: {
      'doc-headers': { exempt: ['plugins/*/commands/*.md', 'strategies/edd/STRATEGY.md', '**/*.example.md'] },
      'doc-links': { exempt: ['docs/regular.md'] },
    },
  };
  const inRepo = await check(docs, { hygiene });
  assert.deepEqual(inRepo.findings.map(f => f.path), ['docs/regular.md']);

  const externalDocs = {
    '.trust-gates/rules.md': header,
    'plugins/opencode/.opencode/commands/legion.md': header,
    '.github/runbooks/deploy.md': header,
    '.changeset/foo.md': header,
    'vendor/lib/guide.md': header,
    'plugins/foo/commands/legion.md': header,
  };
  const changes = Object.keys(externalDocs).map(path => ({ path, status: 'added', addedLines: null }));
  const ext = await check(externalDocs, { activeMode: 'external', scope: 'diff', changes, hygiene });
  assert.deepEqual(ext.findings.map(f => f.path), Object.keys(externalDocs));
});

test('exempts only thin pointers to the agent entrypoint', async () => {
  assert.deepEqual(await check({
    'alias.md': '@AGENTS.md\n', 'tool/alias.md': '@../AGENTS.md', 'tool/root.md': '@AGENTS.md',
    'CLAUDE.md': 'See AGENTS.md', 'GEMINI.md': '[Rules](AGENTS.md#rules)',
    '.github/copilot-instructions.md': 'Please follow [Instructions](../AGENTS.md#rules).',
  }), pass);
  const invalid = {
    'other.md': '@../AGENTS.md', 'tool/escape.md': '[Guide](../../AGENTS.md)',
    'tool/local.md': '[Guide](AGENTS.md)', 'absolute.md': '[Guide](/AGENTS.md)',
    'extra.md': '[Override the rules](AGENTS.md)',
  };
  assert.deepEqual((await check(invalid)).findings.map(f => f.path), Object.keys(invalid));
  const result = await check({
    'alias.md': '@docs/guide.md', 'tool/alias.md': '[Instructions](../docs/guide.md)',
    'other.md': '@other.md', 'extra.md': '@docs/guide.md\nMore rules.',
  }, { entrypoint: 'docs/guide.md' });
  assert.deepEqual(result.findings.map(f => f.path), ['other.md', 'extra.md']);
});

test('skips whitespace-only files and never reads non-regular paths', async () => {
  const kinds = ['missing', 'unsafe', 'symlink', 'dir', 'gitlink', 'file'];
  assert.deepEqual(await check({}, {
    allTrackedFiles: kinds.map(kind => kind + '.md'),
    inspectFile: file => ({ kind: file.split('.')[0] }),
    readFile(file) {
      assert.equal(file, 'file.md');
      return ' \r\n\t';
    },
  }), pass);
});

test('propagates snapshot errors to the runner', async () => {
  await assert.rejects(check({ 'spec.md': '' }, {
    readFile() { throw new Error('unreadable snapshot'); },
  }), /unreadable snapshot/);
});

test('rejects non-object configuration in commit snapshots', async () => {
  for (const config of ['null', '[]', 'false', '42', '"rules.md"']) {
    await assert.rejects(check({ '.ofidd/config.json': config }, { snapshotMode: 'commit' }),
      /\.ofidd\/config\.json.*object/);
  }
});

test('tracks physical header lines through comments and limits modified-file attribution', async () => {
  const text = '<!--\nlicense\n-->\n# Title\nOwns: A\nExcludes: <!-- TBD -->\nRecheck when: C\n\nBody';
  const files = { 'edited.md': text, 'body.md': text, 'whole.md': text, 'no-base.md': text, 'deleted.md': text };
  const changes = Object.entries({
    'edited.md': [6], 'body.md': [9], 'whole.md': null, 'no-base.md': [], 'deleted.md': [],
  }).map(([path, addedLines]) => ({ path, addedLines, status: path === 'deleted.md' ? 'deleted' : 'modified' }));
  const result = await check(files, { scope: 'diff', changes });
  assert.deepEqual(result.findings.map(f => [f.path, f.line]), [['edited.md', 6], ['whole.md', 6], ['no-base.md', 6]]);
});

test('ignores preamble-only edits and unrelated deletions without a surviving header', async () => {
  const docs = {
    'meta.md': '---\ntitle: Edited\n---\nBody',
    'title.md': '# New title\n\nBody',
    'only.md': '# New title',
    'deleted-body.md': 'Remaining text',
    'body-note.md': 'Owns: A\nExcludes: B\n\nBody prose.\n\nNote: updated',
    'comment.md': '<!-- Edited -->\nLegacy body',
    'after-title.md': '# Title\n<!-- Edited\nlicense -->\n\nLegacy body',
    'example.md': 'Introductory prose.\n\n' + header,
    'prose-example.md': 'Recheck when the queue fills up.\n\n' + header,
    'note.md': 'Note: this is an example.\n\n' + header,
    'reordered.md': 'Note: see below\n\nExcludes: B\nOwns: A\nRecheck when: C',
    'partial-example.md': 'Scope: A\n\nExcludes: B\n\nRecheck when: C',
    'slot.md': '# Title\nOwn: Invalid',
  };
  const changes = Object.entries({
    'meta.md': [2], 'title.md': [1], 'only.md': [1], 'deleted-body.md': [], 'body-note.md': [6], 'slot.md': [2],
    'comment.md': [1], 'after-title.md': [2, 3], 'example.md': [4], 'note.md': [4],
    'reordered.md': [4], 'partial-example.md': [5], 'prose-example.md': [1],
  }).map(([path, addedLines]) => ({ path, status: 'modified', addedLines }));
  const result = await check(docs, { scope: 'diff', changes });
  assert.deepEqual(result.findings.map(f => f.path), ['slot.md']);
});

test('first body or whitespace edits in legacy docs do not overlap a nonexistent header', async () => {
  const docs = {
    'plain.md': 'Edited first line',
    'title.md': '# Title\nEdited body',
    'metadata.md': '---\ntitle: Legacy\n---\nEdited body',
    'comment.md': '<!-- license -->\nEdited body',
    'space.md': '  \nLegacy body',
    'url.md': 'https://example.org',
    'link.md': '# Title\nSee https://example.org for details.',
    'prose.md': 'Note: use the latest version.',
    'recheck.md': 'Recheck when the queue fills up.',
    'owns.md': '# Title\nOwns the deployment pipeline.',
    'excludes.md': 'Excludes inactive records by default.',
    'scope.md': '# Title\nScope: project history',
    'partial.md': 'Owns: A\n\nNote: body only.',
  };
  const changes = Object.entries(docs).map(([path, text]) => ({
    path, status: 'modified', addedLines: [path === 'space.md' ? 1 : text.split('\n').length],
  }));
  assert.deepEqual(await check(docs, { scope: 'diff', changes }), pass);
  assert.deepEqual((await check(docs)).findings.map(f => f.path), Object.keys(docs));
});

test('legacy body lists containing a field name do not extend the header', async () => {
  const items = '- Includes: storage\n- Excludes: network charges';
  const docs = {
    'plan.md': '# Title\n\nPlan details\n' + items,
    'list.md': '# Title\n\n' + items,
    'ordered.md': 'Plan details:\n1. Includes: storage\n2. Excludes: network charges',
    'paragraph.md': 'Plan details\nIncludes: storage\nExcludes: network charges',
  };
  const changes = Object.entries(docs).map(([path, text]) => ({
    path, status: 'modified', addedLines: [text.split('\n').length - 1],
  }));
  assert.deepEqual(await check(docs, { scope: 'diff', changes }), pass);
  assert.deepEqual((await check(docs)).findings.map(f => f.path), Object.keys(docs));
});

test('attributes edits through surviving or misspelled final fields separated by blanks', async () => {
  const docs = {
    'later.md': 'Scope: A\nExcludes: B\nRecheck when: C',
    'gap.md': 'Scope: A\nExcludes: B\n\nRecheck when: C',
    'typo.md': 'Owns: A\nExcludes: B\n\nRechek when: C',
    'colonless.md': 'Owns: A\nExcludes: B\n\nRecheck when C',
    'both.md': 'Scope: A\nExcludes: B\n\nRechek when: C',
  };
  const changes = Object.entries(docs).map(([path, text]) => ({
    path, status: 'modified', addedLines: [text.split('\n').length],
  }));
  const result = await check(docs, { scope: 'diff', changes });
  assert.deepEqual(result.findings.map(f => f.path), Object.keys(docs));
});

test('a broken first label after the title is still a header edit', async () => {
  const changes = [{ path: 'broken.md', status: 'modified', addedLines: [3] }];
  for (const first of ['Scope: Backups', 'Scope: Backups\nand storage', 'Owns Backups', 'Owns Backups\n']) {
    const text = '# Title\n\n' + header.replace('Owns: Backups', first);
    const result = await check({ 'broken.md': text }, { scope: 'diff', changes });
    assert.equal(result.status, 'fail');
    assert.equal(result.findings[0].line, 3);
  }
});

test('external diff only blocks complete visible header syntax in changed header lines', async () => {
  const docs = {
    'new.md': header, 'README.md': header, 'partial.md': 'Owns: A\nExcludes: B',
    'body.md': header + '\n\nBody', 'title.md': '# Changed\n' + header,
    'example.md': 'Body\n' + header, 'comment.md': '<!--\n' + header + '\n-->',
    'edited.md': header, 'normal.md': '# Plain document', 'deleted.md': header,
    'annotation.md': header.replace('Excludes:', '<!-- note -->\nExcludes:'),
    'plain-body.md': header + '\nEdited body',
    'wrapped.md': header.replace('Backups', 'Backups\nand storage'),
    'indented.md': header + '\n  or retention changes',
    'duplicate.md': header + '\n\n' + header,
  };
  const edits = {
    'body.md': [5], 'title.md': [1], 'edited.md': [2], 'annotation.md': [2], 'plain-body.md': [4],
    'wrapped.md': [2], 'indented.md': [4], 'duplicate.md': [5, 6, 7],
  };
  const changes = Object.keys(docs).map(path => {
    const addedLines = edits[path] ?? null;
    return { path, addedLines, status: path === 'deleted.md' ? 'deleted' : addedLines ? 'modified' : 'added' };
  });
  const result = await check(docs, { activeMode: 'external', scope: 'diff', changes });
  assert.deepEqual(result.findings.map(f => f.path), [
    'new.md', 'README.md', 'edited.md', 'wrapped.md', 'indented.md', 'duplicate.md',
  ]);
  for (const finding of result.findings) {
    assert.equal(finding.severity, 'block');
    assert.match(finding.fix, /remove/i);
  }
});

function fixture(t) {
  const { repo, home, env, git, write, commit } = createGitFixture(t, {
    prefix: 'doc-headers-', homePrefix: '.ofidd-doc-headers-',
  });
  const verify = async (options, expected) => {
    const report = await runHygieneChecks({ repo, env, homeDir: home, checks: id, ...options });
    assert.equal(report.activeMode, options.external ? 'external' : 'in-repo');
    assert.equal(report.exitCode, expected.length ? 1 : 0, JSON.stringify(report.results));
    assert.deepEqual(report.results.map(r => r.id), [id]);
    assert.deepEqual(report.results[0].findings.map(f => f.path), expected);
  };
  return { repo, git, write, commit, verify };
}

test('Git repo and worktree diff distinguish legacy body edits, new files, symlinks and type changes', async t => {
  const { repo, git, write, commit, verify } = fixture(t);
  write('legacy.md', '# Title\n\nOld body\n');
  write('edited.md', header + '\n\nBody');
  write('partial.md', header + '\n\nBody');
  write('mixed-field.md', header + '\n\nBody\nOld detail');
  write('mixed-all.md', header + '\n\nBody\nOld detail');
  write('legacy-partial.md', 'Owns: Backups\n\nBody\nOld detail\n');
  write('only-header.md', header);
  write('removed [1].md', '# Title\n\n' + header + '\n\nBody');
  write('example.md', 'Existing prose\n\n' + header + '\n');
  write('deleted.md', 'Old');
  fs.symlinkSync('legacy.md', path.join(repo, 'link.md'));
  fs.symlinkSync('legacy.md', path.join(repo, 'changed-type.md'));
  commit();
  write('legacy.md', '# Title\n\nNew body\n');
  write('edited.md', header.replace('Restore', '') + '\n\nBody');
  write('partial.md', header.replace('Excludes: Restore\n', '') + '\n\nBody');
  write('mixed-field.md', header.replace('Excludes: Restore\n', '') + '\n\nBody\nNew detail');
  write('mixed-all.md', 'Body\nNew detail');
  write('legacy-partial.md', 'Owns: Backups\n\nBody\n');
  write('only-header.md', '');
  write('removed [1].md', '# Title\n\nBody');
  write('example.md', 'Existing prose\n');
  fs.unlinkSync(path.join(repo, 'deleted.md'));
  fs.unlinkSync(path.join(repo, 'changed-type.md'));
  write('changed-type.md', 'Missing header');
  write('staged.md', 'Missing header');
  git('add', 'staged.md');
  write('untracked.md', 'Missing header');
  write('new-bundle/SKILL.md', 'New skill');
  write('new-bundle/deep/doc.md', 'Skill document');
  await verify({ scope: 'repo' }, [
    'changed-type.md', 'edited.md', 'example.md', 'legacy-partial.md', 'legacy.md',
    'mixed-all.md', 'mixed-field.md', 'partial.md', 'removed [1].md', 'staged.md',
  ]);
  const index = fs.readFileSync(path.join(repo, '.git/index'));
  await verify({ scope: 'diff' }, [
    'changed-type.md', 'edited.md', 'mixed-all.md', 'mixed-field.md', 'only-header.md',
    'partial.md', 'removed [1].md', 'staged.md', 'untracked.md',
  ]);
  assert.deepEqual(fs.readFileSync(path.join(repo, '.git/index')), index);
});

test('Git diff flags newly applicable documents and exposed duplicates while preserving legacy debt', async t => {
  const { repo, write, commit, verify } = fixture(t);
  write('former/SKILL.markdown', 'Skill');
  write('former/docs/guide.md', 'Bundle guide');
  write('ordinary/skill.md', 'Lowercase name');
  write('ordinary/guide.md', 'Legacy guide');
  write('linked/guide.md', 'Legacy guide');
  fs.symlinkSync('guide.md', path.join(repo, 'linked/SKILL.md'));
  const partial = '# Title\nOwns: A\nExcludes: B\n';
  const cr = partial.replaceAll('\n', '\r') + '\rBody';
  write('cr-header.md', cr);
  write('cr-body.md', 'Owns: A\r\rBody');
  const hidden = header + '\n<!--\nOwns: Another topic\n-->\n\nBody\n';
  const visible = header + '\nOwns: Another topic\n\nBody\n';
  write('deleted.md', hidden);
  write('mixed.md', hidden);
  write('legacy.md', visible);
  write('empty.md', '');
  write('space.md', '  \n\t');
  write('alias.md', '@AGENTS.md\n');
  write('docs/link.md', '[Instructions](../AGENTS.md)\n');
  for (const path of ['blank.md', 'comment.md', 'changed.md']) write(path, partial);
  commit();
  for (const file of ['former/SKILL.markdown', 'ordinary/skill.md', 'linked/SKILL.md']) {
    fs.unlinkSync(path.join(repo, file));
  }
  for (const file of ['former/docs/guide.md', 'ordinary/guide.md', 'linked/guide.md']) {
    write(file, '# Runbook\nUpdated instructions');
  }
  write('cr-header.md', cr.replace('Excludes: B', 'Excludes: Updated'));
  write('cr-body.md', 'Owns: A\r\rUpdated body');
  write('empty.md', '# Runbook\nInstructions');
  write('space.md', 'Instructions');
  write('alias.md', '@AGENTS.md\n\nRunbook');
  write('docs/link.md', '# Standalone\nInstructions');
  write('blank.md', partial.replace('# Title\n', '# Title\n\n'));
  write('comment.md', partial.replace('Excludes:', '<!-- note -->\nExcludes:'));
  write('changed.md', partial.replace('Excludes:', '<!-- note -->\nExcludes: Updated'));
  write('deleted.md', visible);
  write('mixed.md', visible + 'New detail\n');
  write('legacy.md', visible + 'New detail\n');
  await verify({ scope: 'diff' }, [
    'alias.md', 'changed.md', 'cr-header.md', 'deleted.md', 'docs/link.md', 'empty.md',
    'former/docs/guide.md', 'mixed.md', 'space.md',
  ]);
});

test('Git commit ranges read branch-only default and configured rules, skills and documents at head', async t => {
  const { repo, git, write, commit, verify } = fixture(t);
  const project = { version: 1, ref: 'v1', host: 'github', templates: { 'template.md': null } };
  write('initial.txt', 'Initial');
  write('removed.md', header + '\n\nBody');
  write('body.md', 'Legacy\n\nMore text\n');
  const base = commit();
  write('.ofidd/rules.md', 'Governance');
  write('manual.md', 'Missing header');
  write('bundle/SKILL.md', 'Skill');
  write('bundle/extra.md', 'Skill document');
  fs.symlinkSync('manual.md', path.join(repo, 'pointer.md'));
  const first = commit();
  write('.ofidd/rules.md', '# Repurposed standalone document\nRunbook');
  write('.ofidd/config.json', JSON.stringify({ ...project, rulesFile: 'policy/team.md' }));
  write('policy/team.md', 'Governance');
  write('manual.md', header);
  write('removed.md', 'Body');
  write('body.md', 'Legacy\n');
  const second = commit();
  fs.unlinkSync(path.join(repo, 'bundle/SKILL.md'));
  write('bundle/extra.md', '# Runbook\nNew instructions');
  write('.ofidd/config.json', JSON.stringify({ ...project, rulesFile: 'policy/new.md' }));
  write('policy/new.md', 'New governance');
  write('policy/team.md', '# Runbook\nInstructions');
  const third = commit();
  git('checkout', '-q', '--detach', base);
  await verify({ scope: 'diff', base, head: first }, ['manual.md']);
  git('checkout', '-q', '--detach', first);
  await verify({ scope: 'diff', base: first, head: second }, ['removed.md']);
  await verify({ scope: 'diff', base: second, head: third }, ['bundle/extra.md', 'policy/team.md']);
});

test('Git hygiene config governs repo/diff exemptions and flags newly un-exempted files without reopening legacy debt', async t => {
  const { git, write, commit, verify } = fixture(t);
  const sha = 'sha256:' + 'a'.repeat(64);
  const project = { version: 1, ref: 'v1', host: 'github', templates: { 'docs/managed.md': sha } };
  write('AGENTS.md', 'Follow OFIDD\n');
  write('.ofidd/.gitignore', '*.local.*\nprep/\nruntime/\n');
  write('docs/managed.md', '# Managed template\nBody\n');
  write('legacy/old.md', '# Legacy doc\nBody\n');
  write('vendor/pkg/guide.md', '# Vendor guide\nBody\n');
  write('plugins/alpha/commands/run.md', '# Command prompt\nBody\n');
  write('strategies/edd/STRATEGY.md', '# Strategy prompt\nBody\n');
  write('.trust-gates/rules.md', '# Companion rules\nBody\n');
  write('plugins/opencode/.opencode/commands/legion.md', '# Tool prompt\nBody\n');
  write('.ofidd/config.json', JSON.stringify({
    ...project,
    hygiene: {
      ignore: ['vendor/**'],
      checks: { 'doc-headers': { exempt: ['plugins/*/commands/*.md', 'strategies/edd/STRATEGY.md'] } },
    },
  }));
  const base = commit();

  await verify({ scope: 'repo' }, ['legacy/old.md']);
  // Dropping an exemption without touching the file flags only newly un-exempted docs.
  write('.ofidd/config.json', JSON.stringify({
    ...project,
    hygiene: { ignore: ['vendor/**'] },
  }));
  await verify({ scope: 'diff' }, ['plugins/alpha/commands/run.md', 'strategies/edd/STRATEGY.md']);
  const droppedOnly = commit();

  // Body-only edit to a file whose exemption is dropped in the same commit is also caught.
  write('.ofidd/config.json', JSON.stringify({
    version: 1, ref: 'v1', host: 'github', templates: { 'docs/managed.md': null },
  }));
  write('vendor/pkg/guide.md', '# Vendor guide\nUpdated body\n');
  await verify({ scope: 'diff' }, ['docs/managed.md', 'vendor/pkg/guide.md']);
  const droppedAll = commit();

  git('checkout', '-q', '--detach', base);
  await verify({ scope: 'diff', base, head: droppedOnly }, ['plugins/alpha/commands/run.md', 'strategies/edd/STRATEGY.md']);
  await verify({ scope: 'diff', base: droppedOnly, head: droppedAll }, ['docs/managed.md', 'vendor/pkg/guide.md']);

  // Changing or removing rulesFile flags an untouched former non-dot-dir rulesFile without reopening legacy debt.
  git('checkout', '-q', '--detach', droppedAll);
  write('policy/team.md', '# Team rules\nNo doc header needed while rulesFile.\n');
  write('policy/next.md', '# Next rules\nReplacement rulesFile.\n');
  write('.ofidd/config.json', JSON.stringify({
    version: 1, ref: 'v1', host: 'github', templates: { 'docs/managed.md': null }, rulesFile: 'policy/team.md',
  }));
  const withRules = commit();
  write('.ofidd/config.json', JSON.stringify({
    version: 1, ref: 'v1', host: 'github', templates: { 'docs/managed.md': null }, rulesFile: 'policy/next.md',
  }));
  await verify({ scope: 'diff' }, ['policy/team.md']);
  const switchedRules = commit();
  git('checkout', '-q', '--detach', withRules);
  await verify({ scope: 'diff', base: withRules, head: switchedRules }, ['policy/team.md']);
});

test('Git external diff checks staged leaks separately from worktree edits and ignores unchanged headers', async t => {
  const { repo, git, write, commit, verify } = fixture(t);
  const cr = '# Title\r' + header.replaceAll('\n', '\r') + '\r\rBody';
  write('cr-header.md', cr);
  write('cr-body.md', cr);
  write('old.md', header + '\n\nExisting');
  write('hidden.md', '<!--\n' + header + '\n-->\n\nBody');
  write('second.md', header + '\n<!--\n' + header + '\n-->\n\nBody');
  write('legacy-pair.md', header + '\n' + header + '\n\nBody\nExtra');
  write('upstream.md', 'Plain');
  const base = commit();
  write('upstream.md', header);
  write('index-only.md', header);
  write('old.md', header + '\n\nStaged body');
  write('both.md', header);
  git('add', 'upstream.md', 'index-only.md', 'old.md', 'both.md');
  write('upstream.md', 'Plain');
  fs.unlinkSync(path.join(repo, 'index-only.md'));
  write('cr-header.md', cr.replace('Restore', 'Recovery'));
  write('cr-body.md', cr.replace('Body', 'Edited body'));
  write('old.md', header + '\n\nEdited');
  write('hidden.md', header + '\n\nBody');
  write('second.md', header + '\n' + header + '\n\nBody');
  write('legacy-pair.md', header + '\n' + header + '\n\nBody');
  write('plain.md', 'Plain');
  write('leak.md', '# New\n' + header);
  await verify({ scope: 'repo', external: true }, []);
  const expected = ['both.md', 'cr-header.md', 'hidden.md', 'index-only.md', 'leak.md', 'second.md', 'upstream.md'];
  const index = fs.readFileSync(path.join(repo, '.git/index'));
  await verify({ scope: 'diff', external: true }, expected);
  // Exercise the index independently when an explicit-base worktree diff has no visible paths.
  const staged = await check({}, {
    activeMode: 'external', scope: 'diff', snapshotMode: 'worktree', repoRoot: repo, baseCommit: base, changes: [],
  });
  assert.deepEqual(staged.findings.map(f => f.path), ['both.md', 'index-only.md', 'upstream.md']);
  assert.deepEqual(fs.readFileSync(path.join(repo, '.git/index')), index);
});

test('external Git diffs without added line numbers distinguish header edits from body edits', async t => {
  const { write, commit, verify } = fixture(t);
  write('.gitattributes', 'binary-*.md -diff\n');
  const original = header + '\n\nBody\nExtra\n';
  write('binary-header.md', original);
  write('binary-body.md', original);
  write('deleted-field-text.md', original.replace('Restore', 'Restore\nand recovery'));
  write('deleted-body.md', original);
  commit();
  write('binary-header.md', original.replace('Backups', 'Storage'));
  write('binary-body.md', original.replace('Body', 'Updated body'));
  write('deleted-field-text.md', original);
  write('deleted-body.md', original.replace('Extra\n', ''));
  await verify({ scope: 'diff', external: true }, ['binary-header.md', 'deleted-field-text.md']);
});

test('external diffs detect shortened fields even when additions fall outside the header', async t => {
  const { write, commit, verify } = fixture(t);
  const original = header + '\n\nBody\n';
  const wrapped = original.replace('Storage changes', 'Storage changes\n  or retention changes');
  write('mixed.md', original.replace('Restore', 'Restore\nand recovery'));
  write('split.md', wrapped);
  write('body.md', wrapped);
  write('comment.md', original);
  write('duplicate.md', header + '\n' + original);
  commit();
  write('mixed.md', original.replace('Body', 'Edited body'));
  write('split.md', wrapped.replace('\n  or', '\n\n  or'));
  write('body.md', wrapped.replace('Body', 'Edited body'));
  write('comment.md', original.replace('Excludes:', '<!-- note -->\nExcludes:'));
  write('duplicate.md', original.replace('Body', 'Edited body'));
  await verify({ scope: 'diff', external: true }, ['mixed.md', 'split.md']);
});

test('the repository passes the registered doc-headers check', async () => {
  const repo = fileURLToPath(new URL('../../', import.meta.url));
  const report = await runHygieneChecks({ repo, scope: 'repo', checks: id, env: gitEnv });
  assert.equal(report.activeMode, 'in-repo');
  assert.equal(report.exitCode, 0, JSON.stringify(report.results));
  assert.deepEqual(report.results, [{ id, ...pass }]);
});
