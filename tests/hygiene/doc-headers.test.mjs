import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runHygieneChecks } from '../../skills/ofidd/scripts/check-hygiene.mjs';
import { description, id, run } from '../../skills/ofidd/scripts/hygiene-checks/doc-headers.mjs';

const pass = { status: 'pass', findings: [] };
const header = 'Owns: Backups\nExcludes: Restore\nRecheck when: Storage changes';

function check(files, overrides = {}) {
  return run({
    activeMode: 'in-repo', scope: 'repo', changes: null,
    allTrackedFiles: Object.keys(files), scopeFiles: Object.keys(files),
    entrypoint: 'AGENTS.md', rulesFile: '.ofidd/rules.md',
    inspectFile: file => ({ kind: Object.hasOwn(files, file) ? 'file' : 'missing' }),
    readFile: file => files[file],
    ...overrides,
  });
}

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

test('sibling list items cannot supply missing values for any unordered marker', async () => {
  for (const marker of ['-', '*', '+']) {
    const text = 'Owns: A\nExcludes:\nUnrelated item\nRecheck when: C'.replace(/^/gm, marker + ' ');
    const { findings } = await check({ 'list.md': text });
    assert.equal(findings.length, 1, marker);
    assert.equal(findings[0].line, 2);
    assert.match(findings[0].message, /Excludes/);
  }
});

test('ordered lists cannot fill an empty final field', async () => {
  for (const marker of ['1.', '1)', '12.']) {
    const text = header.replace('Storage changes', '\n' + marker + ' Install the package.');
    const { findings } = await check({ 'steps.md': text });
    assert.equal(findings.length, 1, marker);
    assert.equal(findings[0].line, 3);
    assert.match(findings[0].message, /Recheck when/);
  }
});

test('a separate blockquote cannot fill an empty field', async () => {
  const docs = {
    'note.md': header.replace('Storage changes', '\n> [!NOTE]\n> Details.'),
    'indented.md': header.replace('Storage changes', '\n  > Quoted body'),
  };
  const result = await check(docs);
  assert.deepEqual(result.findings.map(f => [f.path, f.line]), [['note.md', 3], ['indented.md', 3]]);
  assert.deepEqual(await check({ 'quoted.md': header.replace(/^/gm, '> ') }), pass);
});

test('same-quote continuations count as field content until a nested quote or body begins', async () => {
  const quoted = header.replace(/^/gm, '> ');
  const docs = {
    'wrapped.md': quoted.replace('Backups', 'Storage\n> and retention'),
    'final.md': quoted.replace('Recheck when: Storage changes', '**Recheck when:**\n> C'),
    'indented.md': quoted + '\n>   or policy changes',
    'code.md': quoted.replace('Storage changes', '`sample\n>   updated`'),
    'body.md': quoted + '\n  > Body prose',
  };
  assert.deepEqual(await check(docs), pass);
  const changes = Object.keys(docs).map(path => ({
    path, status: 'modified', addedLines: [path === 'wrapped.md' ? 2 : 4],
  }));
  const leaks = await check(docs, { activeMode: 'external', scope: 'diff', changes });
  assert.deepEqual(leaks.findings.map(f => f.path), ['wrapped.md', 'final.md', 'indented.md', 'code.md']);
  const nested = quoted.replace('Storage changes', '\n> > Quoted body');
  assert.equal((await check({ 'nested.md': nested })).findings[0].line, 3);
});

test('block HTML cannot fill an empty field, while inline HTML remains valid', async () => {
  for (const body of ['<div>Body content</div>', '<section class="body">', '<table>', '<pre>Body</pre>', '<hr />']) {
    const docs = { 'body.md': header.replace('Storage changes', '\n' + body) };
    assert.equal((await check(docs)).findings[0]?.line, 3, body);
  }
  assert.deepEqual(await check({ 'inline.md': header.replace('Storage changes', '\n<em>Upgrade</em>') }), pass);
});

test('escaped comment openers and email autolinks stay visible in header values', async () => {
  const docs = {
    'escaped.md': header.replace('Backups', 'Literal \\<!-- marker'),
    'email.md': header.replace('Restore', '<user@example.com>'),
  };
  assert.deepEqual(await check(docs), pass);
  const changes = Object.keys(docs).map(path => ({ path, status: 'added' }));
  const leaks = await check(docs, { activeMode: 'external', scope: 'diff', changes });
  assert.deepEqual(leaks.findings.map(f => f.path), Object.keys(docs));
  const hidden = header.replace('Backups', 'Literal \\\\<!-- marker');
  assert.equal((await check({ 'hidden.md': hidden })).status, 'fail');
});

test('plus lists satisfy in-repo headers and count as external leaks', async () => {
  const docs = { 'plus.md': header.replace(/^/gm, '+ ') };
  assert.deepEqual(await check(docs), pass);
  const changes = [{ path: 'plus.md', status: 'added', addedLines: null }];
  const result = await check(docs, { activeMode: 'external', scope: 'diff', changes });
  assert.deepEqual(result.findings.map(f => f.path), ['plus.md']);
});

test('multiline code cannot supply header labels or shift later line numbers', async () => {
  const docs = {
    'single.md': 'Owns: `sample\nExcludes: B\nRecheck when: C`',
    'double.md': 'Owns: ``sample\nExcludes: B\nend``\nRecheck when: C',
    'same-quote.md': '> Owns: `sample\n> Excludes: B\n> Recheck when: C`',
  };
  const { findings } = await check(docs);
  assert.deepEqual(findings.map(f => f.path), Object.keys(docs));
  for (const finding of findings) assert.match(finding.message, /Excludes/);
  const changes = Object.keys(docs).map(path => ({ path, status: 'added', addedLines: null }));
  assert.deepEqual(await check(docs, { activeMode: 'external', scope: 'diff', changes }), pass);
  const real = { 'real.md': 'Owns: `example\nExcludes: fake\nend`\nExcludes:\nRecheck when: C' };
  const [empty] = (await check(real)).findings;
  assert.equal(empty.line, 4);
  assert.match(empty.message, /empty.*Excludes/i);
});

test('inline code stays within its Markdown block and outside frontmatter', async () => {
  const open = header.replace('Backups', '`sample');
  const docs = {
    'yaml.md': '---\ntitle: "`"\n---\n' + header + '`',
    'toml.md': '+++\ntitle = "`"\n+++\n' + header + '`',
    'title.md': '# Title `\n' + header + '`',
    'blank.md': open.replace('\n', '\n\n') + '`',
    'quote.md': '> Owns: `sample\n>\n> Excludes: B\n> Recheck when: C`',
    'new-quote.md': 'Owns: `sample\n> Excludes: B\n> Recheck when: C`',
    'bullets.md': open.replace(/^/gm, '- ') + '`',
    'numbered.md': '1. Owns: `sample\n2. Excludes: B\n3. Recheck when: C`',
    'heading.md': open + '\n## Body\nExample`',
    'setext.md': open + '\n---\nExample`',
    'fence.md': open + '\n```md\nExample`\n```',
    'tilde.md': open + '\n~~~\nExample`\n~~~',
    'comment.md': '<!-- note\n\n# Hidden `\n-->\n' + header + '`',
  };
  assert.deepEqual(await check(docs), pass);
  const changes = Object.keys(docs).map(path => ({ path, status: 'added', addedLines: null }));
  const result = await check(docs, { activeMode: 'external', scope: 'diff', changes });
  assert.deepEqual(result.findings.map(f => f.path), Object.keys(docs));
});

test('backslashes can escape an opening delimiter but are literal inside code', async () => {
  for (const count of [1, 2, 3, 4]) {
    const slashes = '\\'.repeat(count);
    const docs = {
      'opening.md': header.replace('Backups', slashes + '`sample') + '`',
      'closing.md': header.replace('Backups', '`sample') + slashes + '`',
    };
    const { findings } = await check(docs);
    assert.deepEqual(findings.map(f => f.path), count % 2 ? ['closing.md'] : Object.keys(docs));
    const changes = Object.keys(docs).map(path => ({ path, status: 'added' }));
    const leaks = await check(docs, { activeMode: 'external', scope: 'diff', changes });
    assert.deepEqual(leaks.findings.map(f => f.path), count % 2 ? ['opening.md'] : []);
  }
  const files = {
    'windows.md': 'Owns: Windows separator `\\` handling\nExcludes: POSIX paths\nRecheck when: Path `normalizer` changes',
    'double.md': 'Owns: ``path\\``\nExcludes: Scripts\nRecheck when: ``path`` changes',
  };
  assert.deepEqual(await check(files), pass);
  const changes = Object.keys(files).map(path => ({ path, status: 'added' }));
  const result = await check(files, { activeMode: 'external', scope: 'diff', changes });
  assert.deepEqual(result.findings.map(f => f.path), Object.keys(files));
});

test('only a literal comment closer can expose fields in a later block', async () => {
  const docs = {
    'quote.md': '<!--\n>\n' + header.replace(/^/gm, '> ') + '\n-->',
    'arrow.md': '<!--\n\n->\n' + header + '\n-->',
  };
  assert.deepEqual((await check(docs)).findings.map(f => f.path), Object.keys(docs));
  const changes = Object.keys(docs).map(path => ({ path, status: 'added' }));
  assert.deepEqual(await check(docs, { activeMode: 'external', scope: 'diff', changes }), pass);
  assert.deepEqual(await check({ 'visible.md': '<!--\n>\n`hidden`\n-->' + header }), pass);
});

test('multiline inline code belongs to the final field through its closing delimiter only', async () => {
  const docs = {
    'indented.md': header.replace('Storage changes', '`sample\n  updated`'),
    'plain.md': header.replace('Storage changes', '`sample\nupdated`'),
    'quoted.md': header.replace('Storage changes', '`sample\nupdated`').replace(/^/gm, '> '),
    'long.md': '# Title\n' + header.replace('Storage changes', '``sample\nmiddle\nupdated``'),
    'body.md': header.replace('Storage changes', '`sample\nupdated`\nBody'),
  };
  const changes = Object.keys(docs).map(path => ({
    path, status: 'modified', addedLines: [path === 'body.md' ? 5 : path === 'long.md' ? 6 : 4],
  }));
  const result = await check(docs, { activeMode: 'external', scope: 'diff', changes });
  assert.deepEqual(result.findings.map(f => f.path), ['indented.md', 'plain.md', 'quoted.md', 'long.md']);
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

test('exempts community docs, state, templates, fixtures and installed skills by purpose', async () => {
  const paths = [
    'README.md', 'packages/a/README.md', 'i18n/README.zh-CN.md', 'CONTRIBUTING.md', 'CHANGELOG.md',
    'SECURITY.md', 'CODE_OF_CONDUCT.md', 'LICENSE.md', 'NOTICE.md', 'AUTHORS.md', 'SUPPORT.md',
    'pkg/SECURITY.md', 'pkg/HISTORY.md', 'pkg/CHANGES.markdown', 'pkg/readme.pt_BR.md',
    'AGENTS.md', '.ofidd/rules.md', '.ofidd/rules.local.md', '.ofidd/prep/draft.md', '.ofidd/runtime/proof.md',
    '.github/ISSUE_TEMPLATE.md', '.github/PULL_REQUEST_TEMPLATE.md',
    '.github/ISSUE_TEMPLATE/bug.md', '.gitlab/merge_request_templates/Default.md',
    'PULL_REQUEST_TEMPLATE.md', 'docs/issue_templates/question.md', 'pkg/Templates/issue.md', 'x.example.md',
    'tests/fixtures/a.md', 'tests/__fixtures__/b.md', 'testdata/doc.md', 'vendor/docs/guide.md', 'a/third_party/z.md',
    'skills/deploy/assets/templates/example.md', '.agents/skills/deploy/notes.md',
    '.other/skills/build/notes.md', 'notes.txt', 'docs/file.md.bak',
  ];
  const inspectFile = file => assert.fail('Unexpected inspection of ' + file);
  assert.deepEqual(await check({}, { allTrackedFiles: paths, inspectFile }), pass);
  assert.deepEqual(await check({}, {
    allTrackedFiles: ['docs/agent.md', 'policy/team.md'],
    entrypoint: 'docs/agent.md', rulesFile: 'policy/team.md', inspectFile,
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

test('keeps standalone docs in scope regardless of host or unmarked directory names', async () => {
  const paths = [
    'skill.md', 'docs/skill.md', 'docs/ordinary.md',
    'design.md', 'docs/ops/restore.markdown', 'runbooks/rollback.MARKDOWN', 'docs/playbooks/ops.md',
    'skills/build/references/build.md', 'skills/build/harness/setup.md',
    'skills/build/assets/guide.md', 'skills/build/playbooks/start.md', 'docs/rules.md',
    '.github/runbooks/deploy.md', '.gitlab/ops.md', 'CLAUDE.md', 'GEMINI.md', 'templates-guide.md',
  ];
  const result = await check(Object.fromEntries(paths.map(file => [file, '# Doc\nBody'])));
  assert.deepEqual(result.findings.map(f => f.path), paths);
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

const gitEnv = { ...process.env };
for (const key of Object.keys(gitEnv)) if (/^GIT_/i.test(key)) delete gitEnv[key];
const helpers = execFileSync('git', ['--exec-path'], { env: gitEnv, encoding: 'utf8' }).trim();
if (fs.existsSync(path.join(helpers, 'git'))) gitEnv.PATH = helpers + path.delimiter + gitEnv.PATH;

function fixture(t) {
  // Use the same Git executable for fixture setup and the check's read-only subprocesses.
  const originalPath = process.env.PATH;
  process.env.PATH = gitEnv.PATH;
  t.after(() => { process.env.PATH = originalPath; });
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'doc-headers-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const home = fs.mkdtempSync(path.join(os.homedir(), '.ofidd-doc-headers-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...gitEnv, HOME: home, OFIDD_HOME: home, XDG_CONFIG_HOME: undefined };
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgSign=false', ...args], { env, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-q');
  const write = (name, text) => {
    const target = path.join(repo, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  const commit = () => {
    git('add', '-A');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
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
  write('.ofidd/config.json', JSON.stringify({ rulesFile: 'policy/team.md' }));
  write('policy/team.md', 'Governance');
  write('manual.md', header);
  write('removed.md', 'Body');
  write('body.md', 'Legacy\n');
  const second = commit();
  fs.unlinkSync(path.join(repo, 'bundle/SKILL.md'));
  write('bundle/extra.md', '# Runbook\nNew instructions');
  write('.ofidd/config.json', JSON.stringify({ rulesFile: 'policy/new.md' }));
  write('policy/new.md', 'New governance');
  write('policy/team.md', '# Runbook\nInstructions');
  const third = commit();
  git('checkout', '-q', '--detach', base);
  await verify({ scope: 'diff', base, head: first }, ['manual.md']);
  git('checkout', '-q', '--detach', first);
  await verify({ scope: 'diff', base: first, head: second }, ['.ofidd/rules.md', 'removed.md']);
  await verify({ scope: 'diff', base: second, head: third }, ['bundle/extra.md', 'policy/team.md']);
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
