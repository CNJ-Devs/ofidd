import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runHygieneChecks } from '../../skills/ofidd/scripts/check-hygiene.mjs';
import { description, id, run } from '../../skills/ofidd/scripts/hygiene-checks/empty-placeholders.mjs';

const pass = { status: 'pass', findings: [] };

function context(files, overrides = {}) {
  return {
    activeMode: 'in-repo',
    scope: 'repo',
    allTrackedFiles: Object.keys(files),
    changes: null,
    inspectFile(path) {
      assert.ok(Object.hasOwn(files, path), `Unexpected inspection of ${path}`);
      return { kind: 'file' };
    },
    readFile: path => files[path],
    ...overrides,
  };
}

test('exports the registered check and reports one actionable block per empty document', async () => {
  assert.equal(id, 'empty-placeholders');
  assert.ok(description.trim());
  const files = {
    'empty.md': '',
    'blank.MARKDOWN': '\uFEFF \r\n\t',
    'draft.mdx': '{/* first */}\n{/* second\ncomment */}',
    'nested/notes.rst': '---\n---',
    'guide.adoc': '<!-- draft -->\n',
    'metadata.md': '---\n标题: Draft\ntags:\n- guide\nsummary: |\n    intro\n---',
    'literal.md': '---\ndescription: |\n  - `TBD`\n---',
    'folded.md': '---\ndescription: >-\n  - [Install](install.md)\n---',
  };
  const { status, findings } = await run(context(files));
  assert.equal(status, 'fail');
  assert.deepEqual(findings.map(f => f.path), Object.keys(files));
  for (const finding of findings) {
    assert.equal(finding.severity, 'block');
    assert.equal(finding.line, 1);
    assert.ok(finding.message.trim());
    assert.ok(finding.fix.trim());
  }
});

test('recognizes each whole-line marker alone, regardless of case', async () => {
  for (const marker of [
    'Tbd', 'TODO', 'tba', 'wIp', 'Coming soon', 'placeholder', '...', 'N/A', '<TO BE FILLED>',
    'Coming soon.', 'TBD...', '_TBD_', '**WIP**', '[TBD]', '- TBD', 'TODO:', '…', '* **TBD**',
    '**TBD**.', '_WIP_!', '**TODO:**', '[TBA]...', '- _Coming soon!_', '- ...', '- …',
  ]) {
    const result = await run(context({ 'stub.md': `  ${marker}  \n` }));
    assert.equal(result.status, 'fail', marker);
    assert.equal(result.findings.length, 1, marker);
  }
});

test('ordered lists block only when every item is a placeholder', async () => {
  const { findings } = await run(context({
    'ordered.md': '# Guide\n\n1. TODO\n2. TBD',
    'mixed.mdx': '10) **WIP**\n- [TBD]\n11) Coming soon.',
    'real.md': '1. TODO\n2. Install the CLI.',
    'anchor.md': '1. TODO(#42) write examples',
    'example.md': '1. `TBD`',
    'underline.md': '1. TODO\n===',
  }));
  assert.deepEqual(findings.map(f => [f.path, f.line]), [['ordered.md', 3], ['mixed.mdx', 1]]);
});

test('points to the first marker or heading in the original source', async () => {
  const { findings } = await run(context({
    'heading.md': '\n# Title\n  ## Section ##\n######\n',
    'mixed.md': '\uFEFF---\r\ntitle: Draft\r\n---\r\n# Title\r\n<!-- a\r\nb -->\r\nTODO <!-- owner -->\r\n### More\r\nTBD',
    'multiple.md': '---\ntitle: Draft\n...\n<!-- hidden --> WIP\nComing soon',
  }));
  assert.deepEqual(findings.map(f => f.line), [2, 7, 4]);
});

test('preserves real prose, code examples, non-headings, and incomplete delimiters', async () => {
  for (const body of [
    'TBD means the date is unknown.', 'Use a placeholder here.', 'Coming soon to a city near you',
    'TODO(#42) implement retries', '...and more', 'N/A for this client', 'TBA1', '#hashtag', '####### text',
    '[TBD](glossary.md)', '**WIP** means work in progress.', '- TODO: document retries', 'TODO(#42)',
    '# Examples\n```md\n# TODO\nTBD\n```', '~~~\nplaceholder\n~~~', '`TBD`', '    TODO', '\t# example',
    '---\ntitle: Example\n---\n# Heading\nTODO\nActive content.', '---\nStill visible',
    '<!-- incomplete', '<!-- first -->actual text<!-- last -->', 'WIP\n<!-- a -->\n[Guide](guide.md)',
  ]) {
    assert.deepEqual(await run(context({ 'guide.md': body })), pass, body);
  }
});

test('does not mistake Markdown thematic breaks around prose or code for YAML metadata', async () => {
  assert.deepEqual(await run(context({
    'article.md': '---\nThe placeholder is optional.\n---',
    'example.md': '---\n```\nTBD\n```\n---',
    'link.md': '---\n[Quick start](guide.md)\n---',
    'code.md': '---\n    echo "TBD"\n---',
    'list.md': '---\n- Read the guide\n---',
    'steps.md': '---\nNote: Follow these steps:\n- Install the app\n---',
    'numbered.md': '---\nNote: Follow these steps:\n- Step 1: Install\n---',
    'linked.md': '---\nSteps:\n- [Install](install.md)\n---',
    'inline-link.md': '---\nGuide: [Install](install.md)\n---',
    'inline-code.md': '---\nRead: `TBD`\n---',
    'list-code.md': '---\nSyntax:\n- `TBD`\n---',
    'indented-list.md': '---\nSteps:\n  - [Install](install.md)\n---',
    'inline.md': '---\nNote: Run this command\n- Read the manual\n---',
    'fence.md': '---\nSteps:\n  ```sh\n  echo hello\n  ```\n---',
    'tilde.md': '---\nSteps:\n  ~~~\n  TODO\n  ~~~\n---',
    'expression.mdx': '---\n{renderBanner()}\n---',
    'continuation.mdx': '---\nSteps:\n  {renderBanner()}\n---',
    'item.mdx': '---\nSteps:\n  - {renderBanner()}\n---',
    'value.mdx': '---\nSteps: {renderBanner()}\n---',
    'url.mdx': '---\n{renderBanner("https://example.org")}\n---',
    'mixed.md': '---\ntitle: Demo\n{more: metadata}\n---',
    'reverse.md': '---\n{title: Demo}\nother: field\n---',
    'uneven.md': '---\nReal sentence.\n----',
    'spaced.md': '- - -\nReal sentence.\n---',
  })), pass);
});

test('keeps anchors, URLs and adjacent hashes distinct from YAML keys and comments', async () => {
  const files = {
    'anchor.md': '---\nPreview: {#section-id}\ntitle: Demo\n---',
    'hash.md': '---\nPreview: {#secret in box}\ntitle: Demo\n---',
    'url.md': '---\n{https://example.org}\n---',
    'bullet.md': '---\n{- Guide: Intro}\n---',
    'sequence.md': '---\nRead: [Guide]#anchor\n---',
    'mapping.md': '---\n{title: Demo}#trailing\n---',
  };
  assert.deepEqual(await run(context(files)), pass);
});

test('does not consume unquoted nested colons or invalid scalar continuations as frontmatter', async () => {
  for (const content of [
    '\nNote: Step 1: [Install](install.md) before use.\n',
    'meta:\n  note: Step 2: read the guide', 'items:\n  - note: Step 3: see the manual',
    'description: |\n  Example\n# Heading\n    echo hello',
    'tags: [one, two]\n    echo hello', 'options: {title: Demo}\n  Real text.',
    'description: Text\n# Heading\n  Real text.', 'title: "Guide"\n    echo hello',
    'title: "First\n  second line"\n    echo hello', "title: 'First\n  second line'\n    echo hello",
    'title: Guide\n\techo hello', 'steps:\n\t- example', 'steps:\n  \t# echo hello',
    '    # echo hello', '#hashtag', '####### text',
  ]) {
    assert.deepEqual(await run(context({ 'guide.md': `---\n${content}\n---` })), pass, content);
  }
});

test('keeps Markdown emphasis visible while accepting quoted YAML strings', async () => {
  const { findings } = await run(context({
    'notice.md': '---\n\nNote: **Back up first.**\n\n---',
    'steps.md': '---\nSteps:\n  - **Install**\n---',
    'nested.mdx': '---\nmeta:\n  warning: *Make a copy*\n---',
    'quoted.md': '---\nNote: "**Back up first.**"\n---\nTBD',
    'quoted-list.md': "---\nSteps:\n  - '**Install**'\n---\nWIP",
  }));
  assert.deepEqual(findings.map(f => [f.path, f.line]), [['quoted.md', 4], ['quoted-list.md', 5]]);
});

test('preserves unquoted leading @ mentions and accepts quoted YAML contacts', async () => {
  const { findings } = await run(context({
    'contact.md': '---\nContact: @support for help.\n\n---',
    'list.mdx': '---\nContacts:\n  - @support\n---',
    'quoted.md': '---\nContact: "@support"\n---\nTBD',
    'email.md': '---\nContact: support@example.org\n---\nWIP',
  }));
  assert.deepEqual(findings.map(f => [f.path, f.line]), [['quoted.md', 4], ['email.md', 4]]);
});

test('only whitespace and separated comments may follow a quoted YAML value', async () => {
  for (const note of [
    '"TBD" means the date is unknown.', '"Install" [the CLI](install.md) before continuing.',
    '"Demo"#anchor', "'Demo' explains the example.", "'It''s a\n  guide'#anchor",
    '"An escaped \\"quote\\"\n  inside" is followed by text.',
  ]) {
    assert.deepEqual(await run(context({ 'guide.md': `---\nNote: ${note}\n---` })), pass, note);
  }
  for (const note of ['"Demo" # note', "'It''s a\n  guide' # note", '"Guide"   ']) {
    assert.equal((await run(context({ 'stub.md': `---\nNote: ${note}\n---\nTBD` }))).status, 'fail', note);
  }
});

test('distinguishes YAML scalar indentation from tabs, nested prose and reference images', async () => {
  for (const metadata of [
    'description: |\n\techo hello', 'description: |2\n \techo hello',
    '{title: Guide}\n\t# echo hello', '{title: Guide}\n  \t# echo hello',
    'Diagram: ![Architecture][arch]', 'Note: Please read\n  Step 1: Install the app',
  ]) {
    assert.deepEqual(await run(context({ 'guide.md': `---\n${metadata}\n---` })), pass, metadata);
  }
  for (const metadata of [
    'items:\n  - |\n    - [a](url)', 'items:\n  - >-\n    - `example`\n  - next',
    'description: |2\n  - [a](url)', 'description: >2-\n  - [a](url)',
    'items:\n  - |+2\n    ![Example][ref]', 'badges: ["![CI](ci.svg)"]',
  ]) {
    assert.equal((await run(context({ 'stub.md': `---\n${metadata}\n---\nTBD` }))).status, 'fail', metadata);
  }
});

test('distinguishes Markdown blockquotes and dedented prose from YAML scalar content', async () => {
  for (const metadata of [
    'Note:\n  > [Install the CLI](install.md)', 'Note: Read on\n  > Important',
    'Steps:\n  - > [Install](install.md)', 'Note: > [Install](install.md)',
    'description: |\n    Example\n  [Install](install.md)',
    'items:\n  - >-\n\n      Example\n    [Install](install.md)',
  ]) {
    assert.deepEqual(await run(context({ 'guide.md': `---\n${metadata}\n\n---` })), pass, metadata);
  }
  for (const metadata of [
    'description: >\n\n    > quoted text\n    [link](url)',
    'description: |2\n    Example\n  [link](url)', 'items:\n  - >\n    quote\n  - next',
  ]) {
    assert.equal((await run(context({ 'stub.md': `---\n${metadata}\n---\nTBD` }))).status, 'fail', metadata);
  }
});

test('requires nested YAML collections to match their parent and sibling indentation', async () => {
  for (const metadata of [
    'Steps:\n- Install.\n  Note: See [docs](docs.md).',
    'meta:\n  note: read\n    Step 1: Install', 'meta:\n  note: read\n  - Install',
    'meta:\n  - Install\n  next: Run', 'meta:\n  - name: Demo\n    title: Guide\n   Note: Install',
  ]) {
    assert.deepEqual(await run(context({ 'guide.md': `---\n${metadata}\n---` })), pass, metadata);
  }
  for (const metadata of [
    'meta:\n  note: read\n  tags:\n    - one\n    - two\n  title: Demo\nother: value',
    'meta:\n  tags:\n  - one\n  - two\n  title: Demo',
    'items:\n- name: Guide\n  tags:\n  - basic\n  - intro\n  title: Demo\n- name: Other\nlast: value',
    'meta:\n  items:\n    - name: Guide\n      options:\n        title: Demo\n    - name: Other',
    'items:\n  - - one\n    - two\n  - - three\n    - four',
    'groups:\n- - name: Guide\n    intro: |\n      [link](url)\n  - name: Other',
  ]) {
    assert.equal((await run(context({ 'stub.md': `---\n${metadata}\n---\nTODO` }))).status, 'fail', metadata);
  }
});

test('dedented hash lines terminate block scalars before Markdown resumes', async () => {
  assert.deepEqual(await run(context({
    'guide.md': '---\ndescription: |\n  Example\n# Heading\n  [Install](install.md)\n---',
    'nested.mdx': '---\nmeta:\n  description: >-\n    Example\n  # Heading\n    {renderBanner()}\n---',
  })), pass);
});

test('preserves Markdown lists, formatted labels and images between thematic breaks', async () => {
  const files = {
    'bullets.md': '---\nSteps:\n  * [Install](install.md)\n  * [Run](run.md)\n---',
    'plus.md': '---\nSteps:\n  + [Install](install.md)\n---',
    'ordered.md': '---\nSteps:\n  1. [Install](install.md)\n---',
    'label.md': '---\nSteps:\n  - **Install**: [Guide](install.md)\n---',
    'inner-label.md': '---\nSteps:\n  - **Install:** [Guide](install.md)\n---',
    'inner-component.mdx': '---\nSteps:\n  - **Preview:** {renderBanner()}\n---',
    'inner-image.md': '---\nSteps:\n  - _Install:_ ![Guide](guide.png)\n---',
    'underscore.mdx': '---\nSteps:\n  - __Preview:__ {renderBanner()}\n---',
    'formatted.md': '---\nSteps:\n  - **Install**: Follow these steps.\n---',
    'component.mdx': '---\nSteps:\n  - **Preview**: {renderBanner()}\n---',
    'step.mdx': '---\nSteps:\n  - Step (1): {renderBanner()}\n---',
    'image.md': '---\nDiagram: ![Architecture](arch.png)\n---',
    'list-image.md': '---\nSteps:\n  - Diagram: ![Architecture](arch.png)\n---',
    'caption.md': '---\nSteps:\n  - ![Architecture: overview](arch.png)\n---',
    'code.md': '---\nSteps:\n  - `Note: text`\n---',
  };
  assert.deepEqual(await run(context(files)), pass);
});

test('keeps nested links and MDX expressions between thematic breaks visible', async () => {
  for (const [file, entry] of [
    ['guide.mdx', '  - Preview: {renderBanner()}'], ['guide.mdx', '  Preview: {renderBanner()}'],
    ['guide.mdx', '  - Install: [Guide](install.md)'], ['guide.mdx', '  Guide: [Install](guide.md)'],
    ['guide.mdx', '  - name: Guide\n    Preview: {renderBanner()}'], ['guide.mdx', '  section:\n    Link: [Guide](guide.md)'],
    ['guide.md', '  options: {\n    Preview: {renderBanner()}\n  }'], ['guide.md', '  options: {\n    Link: [Guide](guide.md)\n  }'],
    ['guide.mdx', '  description: |\n    Example\n  Preview: {renderBanner()}'],
    ['guide.mdx', '  - description: >-\n      Example\n    Link: [Guide](guide.md)'],
  ]) {
    assert.deepEqual(await run(context({ [file]: `---\nSteps:\n${entry}\n---` })), pass, entry);
  }
});

test('skips legal files, Git host templates, active managed templates, and configured hygiene paths without hardcoded fixture guesses', async () => {
  const ignored = [
    '.gitkeep', '.keep', '__init__.py', 'index.ts', 'file.md.bak', 'data.txt', 'LICENSE', 'nested/LICENSE.en.md',
    'COPYING.md', 'sub/NOTICE.en.md', '.github/ISSUE_TEMPLATE/bug.md', '.github/PULL_REQUEST_TEMPLATE/new.md',
    '.github/pull_request_template.md', '.github/pull_request_template.en.md', '.github/issue_template.md',
    '.gitlab/issue_templates/bug.md', '.gitlab/merge_request_templates/new.md',
  ];
  const docs = [
    'tests/README.md', 'docs/license-management.md', 'docs/templates.md', 'docs/notice-board.md',
    '.github/pull_request_template-guide.md', 'docs/issue_template-notes.md', 'other/issue_template.md',
    'tests/fixtures/empty.md', 'spec/__fixtures__/heading.md', 'src/testdata/stub.md',
    'templates/guide.md', 'src/__templates__/guide.md', 'guide.template.rst', 'nested/file.example.mdx',
    'ISSUE_TEMPLATE.md', 'pull_request_template/feature.md', 'docs/issue_template/bug.md',
    'docs/PULL_REQUEST_TEMPLATE.md', 'PULL_REQUEST_TEMPLATE.en.md',
  ];
  const { findings } = await run(context(Object.fromEntries(docs.map(file => [file, ''])), {
    allTrackedFiles: [...ignored, ...docs],
  }));
  assert.deepEqual(findings.map(f => f.path), docs);

  // Active managed templates and hygiene exclusions apply in-repo only, never in external mode.
  const configured = {
    'docs/managed.md': '', 'tests/fixtures/empty.md': '', 'nested/file.example.mdx': '', 'docs/kept.md': '',
  };
  const hygiene = {
    ignore: ['tests/fixtures/**'],
    checks: { 'empty-placeholders': { exempt: ['**/*.example.mdx'] }, 'doc-headers': { exempt: ['docs/kept.md'] } },
  };
  const inRepo = await run(context(configured, { hygiene, managedTemplates: ['docs/managed.md'] }));
  assert.deepEqual(inRepo.findings.map(f => f.path), ['docs/kept.md']);
  const external = await run(context(configured, { activeMode: 'external', hygiene, managedTemplates: ['docs/managed.md'] }));
  assert.deepEqual(external.findings.map(f => f.path), Object.keys(configured));
});

test('never reads non-regular snapshot entries', async () => {
  const kinds = ['dir', 'symlink', 'gitlink', 'missing', 'unsafe'];
  assert.deepEqual(await run(context({}, {
    allTrackedFiles: kinds.map(kind => `${kind}.md`),
    inspectFile: path => ({ kind: path.split('.')[0] }),
    readFile: assert.fail,
  })), pass);
});

for (const activeMode of ['in-repo', 'external']) {
  test(`${activeMode} diff checks changed regular documents, even after body deletion or type change`, async () => {
    const files = {
      'added.md': 'TBD', 'modified.md': '# Title', 'new.md': '', 'valid.md': 'Real content.', 'replacement.md': '',
    };
    const changes = [
      { path: 'added.md', status: 'added', addedLines: null },
      { path: 'deleted.md', status: 'deleted', addedLines: [] },
      { path: 'modified.md', status: 'modified', addedLines: [] },
      { path: 'new.md', status: 'untracked', addedLines: null },
      { path: 'replacement.md', status: 'typechange', addedLines: null },
      { path: 'link.md', status: 'typechange', addedLines: null },
      { path: 'valid.md', status: 'modified', addedLines: [1] },
    ];
    const ctx = context(files, {
      activeMode, scope: 'diff', changes, scopeFiles: changes.map(c => c.path), allTrackedFiles: ['untouched.md'],
    });
    const result = await run({
      ...ctx, inspectFile: file => file === 'link.md' ? { kind: 'symlink' } : ctx.inspectFile(file),
    });
    assert.equal(result.status, 'fail');
    assert.deepEqual(result.findings.map(f => f.path), ['added.md', 'modified.md', 'new.md', 'replacement.md']);
  });
}

test('external repository scans report the same tracked stubs as in-repo scans', async () => {
  const ctx = context({ 'upstream.md': '', 'valid.md': 'Active guide.' });
  const result = await run({ ...ctx, activeMode: 'external' });
  assert.deepEqual(result, await run(ctx));
  assert.deepEqual(result.findings.map(f => f.path), ['upstream.md']);
});

test('commit mode uses the selected snapshot and surfaces read errors to the runner', async () => {
  const ctx = context({ 'README.md': 'TODO' }, {
    scope: 'diff', snapshotMode: 'commit', changes: [{ path: 'README.md', status: 'modified', addedLines: [1] }],
  });
  assert.equal((await run(ctx)).status, 'fail');
  await assert.rejects(run({ ...ctx, readFile() { throw new Error('Missing blob'); } }), /Missing blob/);
});

test('removes frontmatter before comments and preserves original line numbers', async () => {
  const { findings } = await run(context({
    'yaml.md': '---\n  # note\n$schema: "schema.json"\npage title: "<!--"\n---\n# Guide\nTODO\n<!-- end -->',
    'inline.md': '<!-- owner -->    TODO',
    'jsx.mdx': '# Draft\n{/* comment\n     hidden */}\n_TBD_',
    'comments.mdx': '{/* first */} {/* second */}',
    'mixed.md': '<!-- {/* -->\nTODO',
    'spaced.mdx': '{ /* TODO */ }\n# Guide\nWIP',
    'multiline.mdx': '{  /* TODO\nmore */  }',
    'wrapped.mdx': '{\n  /* TODO */\n}\nWIP',
  }));
  assert.deepEqual(findings.map(f => [f.path, f.line]), [
    ['yaml.md', 7], ['inline.md', 1], ['jsx.mdx', 4], ['comments.mdx', 1], ['mixed.md', 2],
    ['spaced.mdx', 3], ['multiline.mdx', 1],
    ['wrapped.mdx', 4],
  ]);
});

test('accepts multiline scalar and collection metadata without consuming the body', async () => {
  for (const metadata of [
    'title: Demo\ndescription: This is a long\n  description of the page.',
    'tags: [\n  one,\n  two\n]', 'options: {\n  title: Demo,\n  tags: [a, b]\n}',
    'items:\n  - name: Guide\n    tags: [one, two]', '{}', '{title: Demo}', '{\n  title: Demo\n}',
    'tags: [one, two] # metadata', 'tags: [\n  [one],\n  [two]\n]', '{"title":"Guide"}',
    'steps:\n  {title: Demo}', 'steps:\n  - {title: Demo}', 'steps: {title: Demo}',
    'options: { # config\n  title: Demo\n}', '{ # config\n  # settings\n  title: Demo\n}',
    'meta:\n  options: { # config\n    title: Demo\n  }',
    'options: {labels: { # nested\n  title: Demo\n}, link: "[Guide](guide.md)"}',
    'options: { # settings\n  title: Demo\n} # note', 'options: {\n# settings\n  title: Demo\n}',
    'options: {"title":"Demo"}', 'options: {title:}', 'options: {title:, key: Value}',
    'title: 1. Introduction', 'title: + Features',
    'title: "Step 1: Install"', "title: 'Step 1: Install'", 'title: Demo # note: title',
    'links: ["[Guide](guide.md)"]', 'tags: [one, "[Guide](guide.md)"]', 'badges: ["![CI](ci.svg)"]',
    'categories:\n  - 1. Guides\n  - 2. Reference', 'categories:\n- 1. Guides',
    'title:\n  # explanation\n  Demo', 'title: "First line\n  second line"',
    'title: "First line\n  [Guide](guide.md)"', "title: 'First line\n  It''s a guide: [link](url)'",
    'title: "Simple\n  #1 category\n  quoted value"', "title: 'Simple\n  #1 category\n  quoted value'",
    'description: |\n  \t# echo hello', 'description: |\n  Example\ntitle: Demo',
    'items:\n  - "Step (1): {renderBanner()}"\n  - "**Install**: [Guide](install.md)"',
    'description: |\n  # Example\n\n  * [Install](install.md)\n  ![Guide](guide.png)',
  ]) {
    const prefix = `---\n${metadata}\n---\n# Guide\n`;
    const result = await run(context({ 'stub.md': prefix + 'TBD', 'guide.md': prefix + 'Read this.' }));
    assert.deepEqual(result.findings.map(f => [f.path, f.line]), [['stub.md', prefix.split('\n').length]], metadata);
  }
});

test('nested literal and folded scalars end at the indentation of their key', async () => {
  for (const style of ['|', '>', '|-', '>-']) {
    const files = {
      'mapping.md': `---\nmeta:\n  description: ${style}\n    - \`TBD\`\n  title: Demo\n---\nTBD`,
      'sequence.mdx': `---\nitems:\n  - description: ${style}\n      - [Link](dest)\n    title: Demo\n  - name: Other\n---\nWIP`,
    };
    const { findings } = await run(context(files));
    assert.deepEqual(findings.map(f => [f.path, f.line]), [['mapping.md', 7], ['sequence.mdx', 8]], style);
  }
});

test('leaves code and visible text intact when removing comments', async () => {
  for (const body of [
    '    <!-- illustration -->', '\t<!-- illustration -->', '```html\n<!-- example -->\n```',
    '`<!-- -->`', '<!-- hidden -->Body<!-- hidden -->',
    '---\ntitle: "<!--"\n---\nVisible text\n<!-- end -->',
    '# The `<!--` token\nReal paragraph.\n<!-- closed -->', '`**TBD**.`',
  ]) assert.deepEqual(await run(context({ 'guide.md': body })), pass, body);
  for (const body of [
    '```html\n<!-- example -->\n```', '~~~\n{/* example */}\n~~~', '`<!-- -->`',
    '{/* hidden */}Body{/* hidden */}', 'export const meta = { title: "Guide" };',
    '<InstallGuide />', '{ /* note */ renderBanner() }', '{ /* first */ renderBanner() /* last */ }',
    '{value}', '`**TBD**.`',
  ]) assert.deepEqual(await run(context({ 'guide.mdx': body })), pass, body);
  assert.deepEqual(await run(context({ 'guide.md': '{/* visible outside MDX */}' })), pass);
  assert.deepEqual(await run(context({ 'guide.rst': '    <!-- illustration -->' })), pass);
});

test('only odd backslash runs escape Markdown HTML comment openers', async () => {
  for (const count of [1, 2, 3, 4]) {
    const body = `# Writing ${'\\'.repeat(count)}<!-- comments\n\nReal paragraph.\n\n<!-- footer -->`;
    const result = await run(context({ 'guide.md': body }));
    assert.deepEqual(result.findings.map(f => f.path), count % 2 ? [] : ['guide.md']);
  }
});

test('escaped JSX and backtick openers leave subsequent Markdown visible', async () => {
  for (const count of [1, 2, 3, 4]) {
    const slash = '\\'.repeat(count);
    const body = `# Writing ${slash}{/* comments\n\nReal paragraph.\n\n{/* footer */}`;
    const result = await run(context({ 'guide.mdx': body }));
    assert.equal(result.status, count % 2 ? 'pass' : 'fail', body);
  }
  for (const heading of ['# Escaping \\` and `<!--`', '# Escaping \\``<!--`']) {
    assert.deepEqual(await run(context({ 'guide.md': heading + '\n\nReal paragraph.\n\n<!-- footer -->' })), pass, heading);
    assert.deepEqual(await run(context({ 'guide.mdx': heading + '\n\nReal paragraph.\n\n{/* footer */}' })), pass, heading);
  }
});

test('only an equal-length backtick run closes an inline code span', async () => {
  for (const heading of [
    '# Print `a ``` <!-- b`', '# Documenting ` ``` ` and `<!--`',
    '# Example ``a ` ``` <!-- b``',
  ]) {
    assert.deepEqual(await run(context({ 'guide.md': heading + '\n\nReal paragraph.\n\n<!-- footer -->' })), pass, heading);
    assert.deepEqual(await run(context({ 'guide.mdx': heading + '\n\nReal paragraph.\n\n{/* footer */}' })), pass, heading);
  }
  const stub = '# Example `a ``` b` <!-- hidden\nMore notes -->\nTODO';
  assert.equal((await run(context({ 'stub.md': stub }))).findings[0].line, 3);
});

test('keeps leading-space AsciiDoc literal paragraphs visible', async () => {
  assert.deepEqual(await run(context({
    'heading.adoc': '= Guide\n\n  = this is literal text',
    'marker.adoc': '= Guide\n\n TODO', 'comment.adoc': '   <!-- example -->',
  })), pass);
  assert.equal((await run(context({ 'stub.adoc': '= Guide\n  \nTBD' }))).status, 'fail');
});

test('ignores complete AsciiDoc block comments without hiding examples or shifting findings', async () => {
  const { findings } = await run(context({
    'draft.adoc': '= Guide\n\n////\nDrafting notes only\n////\n\nTBD',
    'only.adoc': '////\n    indented\n<!--\n////',
    'two.adoc': '////\none\n////\n////\ntwo\n////\nWIP',
    'open.adoc': '= Guide\n////\nVisible text.',
    'listing.adoc': '----\n////\nTBD\n////\n----',
    'literal.adoc': '....\n////\nTBD\n////\n....',
    'body.adoc': '////\nHidden\n////\nVisible text.',
    'other.md': '////\nVisible text.\n////',
  }));
  assert.deepEqual(findings.map(f => [f.path, f.line]), [['draft.adoc', 7], ['only.adoc', 1], ['two.adoc', 7]]);
});

test('ignores native comments while preserving line numbers, directives and literal content', async () => {
  const { findings } = await run(context({
    'note.rst': 'Guide\n=====\n\n.. Author note\n\nTBD',
    'continued.rst': '.. Author note\n   continued\n\n    still hidden\n\nWIP',
    'only.rst': '..\n   hidden text',
    'note.adoc': '= Guide\n\n// Author note\n\nTBD',
    'only.adoc': '// Author note',
  }));
  assert.deepEqual(findings.map(f => [f.path, f.line]), [
    ['note.rst', 6], ['continued.rst', 6], ['only.rst', 1], ['note.adoc', 5], ['only.adoc', 1],
  ]);
  assert.deepEqual(await run(context({
    'directive.rst': '.. note:: Important', 'domain.rst': '.. py:function:: run()',
    'target.rst': '.. _guide: https://example.org', 'footnote.rst': '.. [1] Reference',
    'literal.rst': '::\n\n    .. example', 'body.rst': '.. comment\n   hidden\nVisible body',
    'body.adoc': '// comment\nVisible body', 'literal.adoc': '----\n// comment\n----',
    'other.md': '.. Author note\n// Another note',
  })), pass);
});

test('a blank line ends an empty RST comment before a quotation', async () => {
  const { findings } = await run(context({
    'quote.rst': '..\n\n    A visible quotation.',
    'spaces.rst': '..  \n  \n    Another quotation.',
    'continued.rst': '..\n    Hidden note.\n\n    Still hidden.\nTBD',
    'empty.rst': '..\n\nTBD',
  }));
  assert.deepEqual(findings.map(f => [f.path, f.line]), [['continued.rst', 5], ['empty.rst', 3]]);
});

test('two-character RST adornments must cover the entire title', async () => {
  const { findings } = await run(context({
    'short.rst': 'UI\n==\n\nTBD',
    'overline.rst': '--\nUI\n--',
    'long.rst': 'API\n==\n\nTBD',
    'single.rst': 'X\n=',
  }));
  assert.deepEqual(findings.map(f => [f.path, f.line]), [['short.rst', 4], ['overline.rst', 2]]);
});

test('bracketed Setext title prefixes stay distinct from links and references', async () => {
  const { findings } = await run(context({
    'cli.md': '[CLI] Installation\n==================\n\nTBD',
    'api.mdx': '[API] Usage\n---',
    'link.md': '[Guide](guide.md)\n---',
    'image.md': '![Guide](guide.png)\n---',
    'reference.md': '[Guide][manual]\n---',
    'collapsed.md': '[Guide][]\n---',
    'shortcut.md': '[Guide]\n---',
    'definition.md': '[Guide]: guide.md\n---',
  }));
  assert.deepEqual(findings.map(f => [f.path, f.line]), [['cli.md', 4], ['api.mdx', 1]]);
});

test('recognizes multiline Setext headings without swallowing adjacent blocks', async () => {
  const { findings } = await run(context({
    'wrapped.md': 'Line 1\nLine 2\n---', 'long.mdx': '\nLine 1\nLine 2\nLine 3\n===\nTBD',
    'short.markdown': 'Line 1\nLine 2\n--',
  }));
  assert.deepEqual(findings.map(f => [f.path, f.line]), [['wrapped.md', 1], ['long.mdx', 6], ['short.markdown', 1]]);
  assert.deepEqual(await run(context({
    'paragraph.md': 'Body.\n\nLine 1\nLine 2\n---', 'list.md': 'Body.\n- item\n---',
    'real.md': '---\nReal paragraph\non two lines.\n---', 'block.mdx': 'Text\n<Guide />\n---',
    'atx.md': 'Body.\n# Heading\n---', 'rst.rst': 'Body.\nTitle\n=====',
  })), pass);
});

test('recognizes underlined inline code titles without hiding examples before breaks', async () => {
  const { findings } = await run(context({
    'cli.md': '`my-cli`\n======\n\nTBD',
    'cli.rst': '``my-cli``\n======\n\nTBD',
    'options.mdx': '`my-cli` options\n=============',
    'options.rst': '``my-cli`` options\n==============',
    'example.md': '`echo hi`\n---',
    'between.md': '---\n`echo hi` prints a greeting.\n---',
    'example.rst': '``echo hi``\n-------',
    'short.rst': '``my-cli``\n===',
    'unclosed.md': '`my-cli\n======',
    'mismatch.md': '`my-cli``\n======',
    'paragraph.md': '`echo hi`\nReal paragraph.\n======',
    'body.md': '`my-cli`\n======\n\nRun this command.',
  }));
  assert.deepEqual(findings.map(f => [f.path, f.line]), [
    ['cli.md', 4], ['cli.rst', 4], ['options.mdx', 1], ['options.rst', 1],
  ]);
});

test('recognizes AsciiDoc apostrophe breaks only outside literal content', async () => {
  const { findings } = await run(context({
    'guide.adoc': "= Guide\n\n'''\n\nTBD",
    'only.adoc': "'''",
    'literal.adoc': "  '''",
    'example.adoc': "----\n'''\n----",
    'body.adoc': "= Guide\n\n'''\n\nRead this guide.",
    'other.md': "'''",
  }));
  assert.deepEqual(findings.map(f => [f.path, f.line]), [['guide.adoc', 5], ['only.adoc', 1]]);
});

test('recognizes native headings and separators with no substantive body', async () => {
  const files = {
    'doc.adoc': '= Introduction\n\n== Details\nTBD',
    'under.rst': 'Guide\n=====\n\nDetails\n-------',
    'over.rst': '********\nOverview\n********\n\nNotes\n~~~~~',
    'title.md': 'Title\n===\n\nSubtitle\n---',
    'after-break.md': '***\nTitle\n===\nTBD',
    'adjacent.md': 'Title\n---\nSubtitle\n---\nTBD',
    'stub.md': 'TBD\n===',
    'between.md': '---\nTBD\n---',
    'wrapped-marker.md': '[TBD]\n---',
    'list-marker.mdx': '- TBD\n---',
    'angle-marker.md': '<to be filled>\n---',
    'stub.rst': 'TODO\n====',
    'draft.mdx': 'Title\n---\n{/* draft */}\nWIP',
    'separators.markdown': '# Heading\n\n---\n***\n___',
    'spaced.md': '* * *\n- - -\n_ _ _\nTBD',
    'short.md': 'UI\n--\nTBD',
    'short-after-break.md': '- - -\nUI\n--\nTBD',
    'single-after-break.md': '---\nX\n-\nTBD',
    'single.md': 'X\n=\nTBD',
    'ascii.rst': 'Title\n!!!!!\n\n^^^^^\nGuide\n^^^^^',
    'break.md': '---',
  };
  const { findings } = await run(context(files));
  assert.deepEqual(findings.map(f => f.path), Object.keys(files));
});

test('keeps multiline tags and expressions separate from Setext headings', async () => {
  assert.deepEqual(await run(context({
    'component.mdx': '<InstallGuide\n  version="2.0"\n/>\n---',
    'image.md': '<img\n  src="arch.png"\n/>\n---',
    'expression.mdx': '{renderBanner(\n  "Welcome"\n)}\n---',
    'nested.mdx': 'Introduction\n<InstallGuide\n  version="2.0"\n/>\n---',
  })), pass);
});

test('keeps MDX fragments before thematic breaks visible', async () => {
  assert.deepEqual(await run(context({
    'fragment.mdx': '<>See the deployment guide.</>\n---',
    'nested.mdx': 'Introduction\n<>See the guide.</>\n---',
  })), pass);
});

test('wrapped and angle markers may have Setext underlines, unlike list items', async () => {
  for (const underline of ['===', '--']) {
    const { findings } = await run(context({
      'wrapped.md': `[TBD]\n${underline}`, 'angle.md': `<to be filled>\n${underline}`,
      'list.md': `- TBD\n${underline}`,
    }));
    assert.deepEqual(findings.map(f => f.path), ['wrapped.md', 'angle.md']);
  }
});

test('standalone HTML, MDX and images before a break remain substantive', async () => {
  assert.deepEqual(await run(context({
    'block.md': '<div>See the deployment guide.</div>\n---',
    'component.mdx': '<InstallGuide />\n---',
    'expression.mdx': '{renderBanner()}\n---',
    'image.markdown': '![Diagram](arch.png)\n---',
    'reference.md': '![Diagram][arch]\n---',
  })), pass);
});

test('respects native markup and the length of reStructuredText title adornments', async () => {
  assert.deepEqual(await run(context({
    'comment.rst': '---\n# echo hello\n---', 'comment.adoc': '---\n# echo hello\n---',
    'key.rst': '---\ntitle: Guide\n---', 'key.adoc': '---\ntitle: Guide\n---\n<!-- draft -->\n',
    'atx.rst': '# echo hello', 'atx.adoc': '# echo hello',
    'listing.adoc': '= Example\n\n----\n# echo hello\n----',
    'example.adoc': '= Example\n\n====\nTBD\n====',
    'literal.adoc': '= Example\n\n----\nTBD\n----',
    'bare.adoc': '===', 'ellipsis.rst': 'Real sentence.\n...\n', 'short.rst': 'Real sentence.\n===',
    'dots.rst': 'UI\n...', 'over.rst': '---\nReal sentence.\n---',
    'non-ascii.rst': 'UI\n———',
  })), pass);
});

test('keeps directives, lists, links, code and ordinary body text substantive', async () => {
  assert.deepEqual(await run(context({
    'toc.rst': 'Title\n=====\n\n.. toctree::\n',
    'include.rst': '.. include:: guide.rst\n----------------------',
    'body.rst': '=====\nTitle\n=====\n\nReal paragraph.',
    'body.adoc': '= Title\nActual text.',
    'list.md': '- item\n---', 'ordered.md': '1. item\n---', 'link.md': '[Guide](guide.md)\n---',
    'code.md': '`TBD`\n---', 'anchor.md': 'TODO(#42) add examples\n---',
    'adoc.md': '= normal text', 'body.md': 'Title\n===\n\nReal text.\n\n---',
  })), pass);
});

test('Git scopes use the selected snapshot for regular files, symlinks and both deployment modes', async t => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'placeholder-repo-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const home = fs.mkdtempSync(path.join(os.homedir(), '.placeholder-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, OFIDD_HOME: home, XDG_CONFIG_HOME: undefined };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  const git = (...args) => execFileSync('git', [
    '-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', ...args,
  ], { encoding: 'utf8', stdio: 'pipe', env }).trim();
  const helpers = git('--exec-path');
  if (path.isAbsolute(helpers) && fs.existsSync(path.join(helpers, 'git'))) env.PATH = helpers + path.delimiter + env.PATH;
  const write = (file, body) => fs.writeFileSync(path.join(repo, file), body);
  const link = file => fs.symlinkSync('upstream.md', path.join(repo, file));
  const commit = message => {
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  const check = async (options, expected) => {
    const report = await runHygieneChecks({ repo, env, homeDir: home, checks: id, ...options });
    assert.equal(report.activeMode, options.external ? 'external' : 'in-repo');
    assert.equal(report.exitCode, 1, JSON.stringify(report.results));
    assert.deepEqual(report.results.map(result => result.id), [id]);
    assert.deepEqual(report.results[0].findings.map(f => f.path), expected);
  };

  git('init', '-q');
  git('remote', 'add', 'origin', 'https://example.com/team/project.git');
  write('upstream.md', 'TBD');
  write('modified.md', '# Guide\nReal content.\n');
  write('removed.md', 'TODO');
  write('to-link.md', 'Active document.');
  link('to-file.md');
  link('unchanged-link.md');
  const base = commit('base');
  fs.unlinkSync(path.join(repo, 'removed.md'));
  fs.unlinkSync(path.join(repo, 'to-link.md'));
  link('to-link.md');
  fs.unlinkSync(path.join(repo, 'to-file.md'));
  write('to-file.md', '');
  write('modified.md', '# Guide\n');
  write('staged.md', '**WIP**');
  git('add', 'staged.md');
  write('new.md', 'TODO');
  for (const external of [false, true]) {
    await check({ scope: 'diff', external }, ['modified.md', 'new.md', 'staged.md', 'to-file.md']);
    await check({ scope: 'repo', external }, ['modified.md', 'staged.md', 'to-file.md', 'upstream.md']);
  }

  const head = commit('stubs');
  for (const file of ['modified.md', 'new.md', 'staged.md', 'to-file.md']) write(file, 'Now complete.');
  fs.unlinkSync(path.join(repo, 'to-link.md'));
  write('to-link.md', 'TBD');
  await check({ scope: 'diff', base, head }, ['modified.md', 'new.md', 'staged.md', 'to-file.md']);
});

test('invalid MDX syntax reports a block finding with exact line number', async () => {
  const files = {
    'unclosed-img.mdx': '# Guide\n\n<img src="arch.png">',
    'bad-expr.mdx': "Pass {user's id}",
    'html-comment.mdx': '# Draft\n<!-- illegal in MDX -->',
    'unclosed-tag.mdx': '<Link href="a.md"',
  };
  const { status, findings } = await run(context(files));
  assert.equal(status, 'fail');
  assert.deepEqual(findings.map(f => [f.path, f.line]), [
    ['unclosed-img.mdx', 3], ['bad-expr.mdx', 1], ['html-comment.mdx', 2], ['unclosed-tag.mdx', 1],
  ]);
  for (const f of findings) {
    assert.equal(f.severity, 'block');
    assert.match(f.message, /^Invalid MDX syntax:/);
    assert.match(f.fix, /MDX syntax/i);
  }
});

test('MDX ESM, JSX elements, and non-comment expressions are substantive while comment-only stubs fail', async () => {
  assert.deepEqual(await run(context({
    'esm.mdx': 'export const title = "Guide";',
    'jsx.mdx': '<Banner />',
    'inline-jsx.mdx': 'TODO <Badge />',
    'expr.mdx': '{renderContent()}',
    'inline-expr.mdx': 'TODO {getStatus()}',
  })), pass);
  const { findings } = await run(context({
    'only-comment.mdx': '{/* draft comment */}',
    'heading-comment.mdx': '# Guide\n{/* notes */}\nTODO',
  }));
  assert.deepEqual(findings.map(f => [f.path, f.line, f.message]), [
    ['only-comment.mdx', 1, 'Document is empty or contains only placeholder content.'],
    ['heading-comment.mdx', 3, 'Document is empty or contains only placeholder content.'],
  ]);
});

test('Git hygiene config applies ignore and check-scoped exemptions in worktree and commit snapshots', async t => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'placeholder-hygiene-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const home = fs.mkdtempSync(path.join(os.homedir(), '.placeholder-hygiene-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, OFIDD_HOME: home, XDG_CONFIG_HOME: undefined };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  const git = (...args) => execFileSync('git', [
    '-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', ...args,
  ], { encoding: 'utf8', stdio: 'pipe', env }).trim();
  const write = (file, body) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), body);
  };
  const commit = message => { git('add', '-A'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };

  git('init', '-q');
  write('AGENTS.md', 'Follow OFIDD\n');
  write('.ofidd/.gitignore', '*.local.*\nprep/\nruntime/\n');
  write('docs/managed.md', 'Initial managed template.\n');
  write('.ofidd/config.json', JSON.stringify({
    version: 1, ref: 'v1', host: 'github', templates: { 'docs/managed.md': 'sha256:' + 'b'.repeat(64) },
    hygiene: {
      ignore: ['vendor/**'],
      checks: { 'empty-placeholders': { exempt: ['testdata/**'] }, 'doc-headers': { exempt: ['docs/stub.md'] } },
    },
  }));
  const base = commit('base');
  write('docs/managed.md', '');
  write('vendor/a.md', 'TBD');
  write('testdata/b.md', 'TODO');
  write('docs/stub.md', 'TBD');
  const worktreeDiff = await runHygieneChecks({ repo, env, homeDir: home, checks: id, scope: 'diff' });
  assert.equal(worktreeDiff.exitCode, 1);
  assert.deepEqual(worktreeDiff.results[0].findings.map(f => f.path), ['docs/stub.md']);
  const head = commit('add stubs');
  const worktreeRepo = await runHygieneChecks({ repo, env, homeDir: home, checks: id, scope: 'repo' });
  assert.equal(worktreeRepo.exitCode, 1);
  assert.deepEqual(worktreeRepo.results[0].findings.map(f => f.path), ['docs/stub.md']);
  git('checkout', '-q', '--detach', base);
  const snapshot = await runHygieneChecks({ repo, env, homeDir: home, checks: id, scope: 'diff', base, head });
  assert.equal(snapshot.exitCode, 1);
  assert.deepEqual(snapshot.results[0].findings.map(f => f.path), ['docs/stub.md']);

  // Dropping hygiene/template exemptions in diff mode catches untouched newly un-exempted stubs without reopening legacy stubs.
  git('checkout', '-q', '--detach', head);
  write('docs/stub.md', 'Now substantive.\n');
  write('legacy/old-stub.md', 'TBD\n');
  const seeded = commit('seed legacy stub');
  write('.ofidd/config.json', JSON.stringify({
    version: 1, ref: 'v1', host: 'github', templates: { 'docs/managed.md': null },
  }));
  const droppedWorktree = await runHygieneChecks({ repo, env, homeDir: home, checks: id, scope: 'diff' });
  assert.equal(droppedWorktree.exitCode, 1);
  assert.deepEqual(droppedWorktree.results[0].findings.map(f => f.path), ['docs/managed.md', 'testdata/b.md', 'vendor/a.md']);
  const droppedHead = commit('drop exemptions');
  git('checkout', '-q', '--detach', seeded);
  const droppedCommit = await runHygieneChecks({ repo, env, homeDir: home, checks: id, scope: 'diff', base: seeded, head: droppedHead });
  assert.equal(droppedCommit.exitCode, 1);
  assert.deepEqual(droppedCommit.results[0].findings.map(f => f.path), ['docs/managed.md', 'testdata/b.md', 'vendor/a.md']);
});
