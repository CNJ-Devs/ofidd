import assert from 'node:assert/strict';
import test from 'node:test';
import { run as headers } from '../../skills/ofidd/scripts/hygiene-checks/doc-headers.mjs';
import { run as placeholders } from '../../skills/ofidd/scripts/hygiene-checks/empty-placeholders.mjs';
import {
  decodeEntities, headingSlugs, inspectRecoverySection, linkTree, markdownBody, nodes, parseMarkdown, span, yamlMapping,
} from '../../skills/ofidd/scripts/utils/markdown.mjs';

function documentContext(source, { file = 'guide.md', external = false } = {}) {
  return {
    activeMode: external ? 'external' : 'in-repo', scope: external ? 'diff' : 'repo',
    allTrackedFiles: [file], inspectFile: path => ({ kind: path === file ? 'file' : 'missing' }),
    readFile: () => source, entrypoint: 'AGENTS.md', rulesFile: '.ofidd/rules.md',
    changes: external ? [{ path: file, status: 'added' }] : null,
  };
}

function urls(tree) {
  return [...nodes(tree)].filter(n => n.type === 'link' || n.type === 'image').map(n => n.url);
}

test('physical line and UTF-16 offsets survive BOM, Unicode, CR, LF and CRLF', () => {
  for (const newline of ['\n', '\r', '\r\n']) {
    const prefix = '\uFEFF# 🐈' + newline + newline;
    const label = '[line' + newline + 'two](<a b>)';
    const tree = parseMarkdown(prefix + label + '\rnext');
    const link = [...nodes(tree)].find(node => node.type === 'link');
    assert.deepEqual(span(link), { startLine: 3, endLine: 4, start: prefix.length, end: prefix.length + label.length });
    assert.equal(span(tree.children[0]).start, 1);
    assert.equal(span(tree).endLine, 5);
  }
});

test('only YAML mappings hide frontmatter, including document end markers and aliases', async () => {
  for (const close of ['---', '...']) {
    const tree = parseMarkdown('---\r\nname: Example\r\ntags: [a, b]\r\n' + close + '\r\n# Title');
    assert.deepEqual(tree.children.map(n => n.type), ['yaml', 'heading']);
    assert.equal(span(tree.children[1]).startLine, 5);
  }
  for (const body of ['Real prose', '- list', '[a, b]', 'key: [unclosed', '{render()}', '[link](doc.md)',
    'Note: Read on\n  > Important', 'tags: [*n]', 'tags: [*n]\nname: &n Build']) {
    assert.equal(parseMarkdown('---\n' + body + '\n---').children[0].type, 'thematicBreak', body);
  }
  assert.equal(parseMarkdown('---\ntitle: Why A > B matters\n---\nTODO').children[0].type, 'yaml');
  assert.equal((await placeholders(documentContext('---\nname: &n Build\ntags: [*n]\n---\nTODO'))).findings[0].line, 5);
  for (const marker of ['+', '1.', '1)']) assert.equal(yamlMapping('Steps:\n  ' + marker + ' alpha'), false);
  for (const sep of ['\u2028', '\u2029']) assert.equal(yamlMapping('note: alpha' + sep + '\tbeta'), true);
  assert.equal(yamlMapping('note: alpha\n\tbeta'), false);
  assert.equal(yamlMapping('Steps:\n  - 1. alpha'), true);
  assert.equal(yamlMapping('Steps: 1. alpha'), true);
});

test('header and link checks skip metadata independently of placeholder heuristics', async () => {
  const header = '# Guide\nOwns: Guide\nExcludes: none\nRecheck when: release';
  for (const body of ['', '# comment\n', 'title: [text](url)\n', 'title: See ![img](logo)\n',
    'title: Use {fn()}\n', '__key: foo\n_key_: bar\n', 'name: &n Build\ntags: [*n]\n']) {
    const source = '---\n' + body + '---\n' + header;
    assert.equal((await headers(documentContext(source))).status, 'pass', body);
    assert.match((await headers(documentContext(source, { external: true }))).findings[0].message, /leaked/);
    const { tree } = linkTree(source + '\n[real](real.md)');
    assert.equal(tree.children[0].type, 'yaml');
    assert.deepEqual(urls(tree), ['real.md']);
  }
  for (const sep of ['\u2028', '\u2029']) {
    const tree = linkTree('---\rtitle: abc' + sep + '...' + sep + 'def\r---\r[real](m)').tree;
    assert.equal(tree.children[0].type, 'yaml');
    assert.equal(span(tree.children[0]).endLine, 3);
  }
});

test('incomplete call markers in YAML stay within a linear CPU budget', () => {
  for (const count of [500, 1000, 2000]) {
    const input = 'a: x' + '{('.repeat(count);
    const before = process.cpuUsage();
    assert.equal(yamlMapping(input), true);
    const { user, system } = process.cpuUsage(before);
    assert.ok(user + system < count * 500, 'excessive CPU time at ' + count + ' incomplete calls');
    assert.equal(yamlMapping(input + ')}'), false);
  }
});

test('GitHub slugs use visible labels and allocate colliding suffixes per document', () => {
  const source = '# A\n# A\n# A-1\n# A\n# [\\_Caf&eacute;\\_](doc) ![alt](image)\nTitle\nwords\n===';
  assert.deepEqual([...headingSlugs(parseMarkdown(source))], ['a', 'a-1', 'a-1-1', 'a-2', '_café_', 'title-words']);
  assert.deepEqual([...headingSlugs(parseMarkdown('# A'))], ['a']);
});

test('HTML and Markdown decode references once, preserving source spelling', () => {
  assert.equal(decodeEntities('&copy; &NotEqualTilde; &#x1F408; &#233; &badName; &#0;'), '© ≂̸ 🐈 é &badName; \uFFFD');
  const { tree } = linkTree('[![icon](logo)](R&amp;amp;D\\_.md)');
  const links = [...nodes(tree)].filter(node => node.url);
  assert.deepEqual(links.map(n => n.url), ['R&amp;D_.md', 'logo']);
  assert.equal(links[0].raw, 'R&amp;amp;D\\_.md');
});

test('MDX extracts static JSX attributes across multiline tags, expressions, ESM and line endings', () => {
  for (const newline of ['\n', '\r', '\r\n']) {
    const source = ['<Link href={', '  "target.md"', '} data={dynamic} />', '[next](missing)'].join(newline);
    const { tree, tags } = linkTree(source, true);
    assert.deepEqual(tags, [{ tag: 'link', key: 'href', raw: 'target.md', line: 1, endLine: 3, decoded: true }]);
    const link = [...nodes(tree)].find(n => n.type === 'link');
    assert.equal(span(link).start, source.indexOf('[next]'));
    assert.equal(span(link).startLine, 4);
  }
  const nested = [
    'export function Nav() {',
    '  return <My.Link onClick={() => go()} title="a > b" href={`guide.md`} />;',
    '}',
    '',
    '{show && <a href="three.md" id="sec">Go</a>}',
    '',
    '<Card icon={<img src="icon.png" />} {...props} href="card.md" />',
    '<Link href={route} src={`docs/${page}.png`} />',
  ].join('\n');
  const { tags } = linkTree(nested, true);
  assert.deepEqual(tags.map(t => [t.tag, t.key, t.raw, t.line]), [
    ['my.link', 'href', 'guide.md', 2],
    ['a', 'href', 'three.md', 5],
    ['a', 'id', 'sec', 5],
    ['img', 'src', 'icon.png', 7],
    ['card', 'href', 'card.md', 7],
  ]);
});

test('MDX preserves JSX escapes, entity decoding, module-like props, comments and GFM autolinks', () => {
  for (const prop of ['export', 'import', 'import="foo"', 'title="C:\\"', '{...p}']) {
    const page = '<Link\n  ' + prop + '\n  href={"real.md"}\n/>';
    assert.deepEqual(linkTree(page, true).tags.map(t => [t.raw, t.line]), [['real.md', 3]], prop);
  }
  assert.equal(linkTree('<Link\n  {/* c */}\n  href={"real.md"}\n/>', true).parseError?.line, 2);
  const entityDoc = '<a href="R&amp;amp;D.md" id="x&amp;y" />\n<Link href={"R&amp;D.md"} />';
  assert.deepEqual(linkTree(entityDoc, true).tags.map(t => [t.key, t.raw, t.decoded]), [
    ['href', 'R&amp;D.md', true], ['id', 'x&y', true], ['href', 'R&amp;D.md', true],
  ]);
  const template = '<Link href={`a\\`\\`\nc`} />\n[next](m.md)';
  const parsed = linkTree(template, true);
  assert.equal(parsed.tags[0].raw, 'a``\nc');
  assert.equal(span([...nodes(parsed.tree)].find(n => n.type === 'link')).startLine, 3);
  for (const [source, url] of [['x@example.org', 'mailto:x@example.org'],
    ['www.example.org', 'http://www.example.org'], ['https://example.org', 'https://example.org']]) {
    assert.deepEqual(urls(markdownBody(source + ' {/* c */}', { jsx: true }).tree), [url]);
  }
  assert.equal(markdownBody('`{/*`', { jsx: true }).tree.children[0].children[0].value, '{/*');
});

test('MDX returns structured parseError on invalid syntax without falling back to GFM', () => {
  const cases = [
    ['unclosed img', '\n<img src="missing.png">', 2],
    ['unescaped apostrophe in expression', "Pass {user's id}", 1],
    ['HTML comment in MDX', '# Title\n<!-- not allowed in MDX -->', 2],
    ['unclosed JSX tag', '<Link href="a.md"', 1],
    ['mismatched closing tag', '<div>\nhello\n</span>', 3],
    ['unclosed JSX comment', '{/* unclosed\n[h](m.md)', 2],
  ];
  for (const [name, source, expectedLine] of cases) {
    const lt = linkTree(source, true);
    assert.equal(lt.tree, null, name);
    assert.deepEqual(lt.tags, [], name);
    assert.equal(lt.parseError?.line, expectedLine, name + ': ' + JSON.stringify(lt.parseError));
    assert.ok(lt.parseError.column >= 1, name);
    assert.match(lt.parseError.message, /\S/, name);

    const mb = markdownBody(source, { jsx: true });
    assert.equal(mb.parseError?.line, expectedLine, name);
  }
  const withBom = linkTree("\uFEFFPass {user's id}", true);
  assert.equal(withBom.parseError.line, 1);
  assert.equal(withBom.parseError.column, linkTree("Pass {user's id}", true).parseError.column + 1);
});

test('lost definitions identify dangling uses in Markdown and MDX without seeding new slugs', () => {
  for (const jsx of [false, true]) {
    const { tree, unresolved } = linkTree('# [Text][ref]', jsx, new Map([['ref', {}]]));
    assert.deepEqual([...headingSlugs(tree)], ['textref']);
    assert.deepEqual(unresolved.map(n => n.identifier), ['ref']);
  }
  const prev = new Map([['logo', { line: 5, endLine: 5, raw: 'logo.png', url: 'logo.png' }]]);
  for (const src of ['![logo]\n\nSee [other](other.md)\n', '![logo][]\n\nSee [other](other.md)\n',
    '![alt][logo]\n', '![alt\nmore][logo]\n']) {
    const [{ type, identifier, position }] = linkTree(src, false, prev).unresolved;
    assert.equal(type, 'imageReference', src);
    assert.equal(identifier, 'logo', src);
    assert.equal(position.start.line, 1, src);
    assert.equal(position.start.column, 1, src);
  }
});

test('HTML comments and raw blocks respect literals, fences, titles and closing-line suffixes', async () => {
  for (const link of ['[Guide](a.md "<!--")', '![Guide](a.md "<!--")', '[Guide](a<!--b)']) {
    assert.equal(inspectRecoverySection('# ' + link + '\n## Rollback / Recovery\nRestore.').hasNote, true);
    assert.equal((await placeholders(documentContext('# ' + link + '\nTODO'))).status, 'fail');
    assert.equal((await headers(documentContext('Owns: ' + link + '\nExcludes: none\nRecheck when: release'))).status, 'pass');
  }
  for (const tag of ['pre', 'script', 'style']) {
    const source = '<' + tag + '>\n<!--\n</' + tag + '>\n<!--\n\n[h](m.md)\n\n-->\n[r](real)';
    assert.deepEqual(urls(linkTree(source).tree), ['real']);
    assert.deepEqual(urls(linkTree('<!--\n\n<' + tag + '>\n\n-->\n[r](real)').tree), ['real']);
  }
  for (const comment of ['<!-- ok -->', '<!-->', '<!--->', '<!--\n~~~\n-->', '<!--\n# h\n` -->']) {
    for (const literal of ['`<!--`', '[guide](a.md "<!--")', '<a title="<!--">Text</a>']) {
      const prefix = comment + ' ' + literal + '\n';
      const expected = literal.startsWith('[') ? ['a.md', 'm.md'] : ['m.md'];
      assert.deepEqual(urls(linkTree(prefix + '[x](m.md)\n<!-- end -->').tree), expected, prefix);
      assert.deepEqual(inspectRecoverySection(prefix + '## Rollback / Recovery\nRestore.\n<!-- end -->'),
        { hasHeading: true, hasNote: true }, prefix);
    }
  }
  assert.deepEqual(urls(linkTree('Prefix <!--\n# h\n` -->\nA `<!--`\n[x](m.md)\n<!-- end -->').tree), ['m.md']);
  assert.deepEqual(urls(linkTree('https://ex.com/<!--\n\n[x](bad)\n\n-->\n[r](real.md)').tree), ['https://ex.com/', 'real.md']);
  assert.deepEqual(urls(linkTree('https://ex.com/<!-- [r](m.md)').tree), ['https://ex.com/', 'm.md']);
  assert.deepEqual(urls(linkTree('[a](b.md "foo&#10;&#10;bar")').tree), ['b.md']);
  assert.equal(markdownBody('---\nA title\n---\n<!-- ok --> [link](a "<!--")\nOriginal text.\n\n<!-- end -->').source,
    '---\nA title\n---\n[link](a "<!--")\nOriginal text.\n\n');
});

test('header HTML boundaries apply in quotes and preserve multiline inline code', async () => {
  for (const source of [
    '> Owns: A\n> Excludes: B\n> Recheck when:\n> <div>Body</div>',
    '# T\n\n> Owns:\n> <div>body</div>\n> Excludes: none\n> Recheck when: rel\n',
    '# T\n\nOwns: `<!--`\nExcludes:\n<div>body</div>\nRecheck when: rel\n',
  ]) assert.equal((await headers(documentContext(source))).status, 'fail', source);
  for (const comment of ['<!-- c -->', '<!--\n# h\n` -->', '<!--\n~~~\n-->']) {
    const page = '# T\n' + comment + '\nOwns: `a\n<!-- b` c\nExcludes: none\nRecheck when: rel\n<!-- footer -->\n';
    assert.equal((await headers(documentContext(page))).status, 'pass', comment);
  }
  assert.equal((await headers(documentContext('> Owns: a <b\n> Excludes: none\n> Recheck when: rel'))).status, 'pass');
});

test('parenthesized title escapes, nested quotes and indented lazy quote examples behave per spec', () => {
  for (const count of [1, 2, 3, 4]) {
    const source = '![alt](ok.md (a ' + '\\'.repeat(count) + '( b))';
    assert.deepEqual(urls(linkTree(source).tree), count % 2 ? ['ok.md'] : [], source);
  }
  assert.deepEqual(urls(linkTree('![alt](ok.md (a ( [r](m.md) )))').tree), ['m.md']);
  for (const [prefix, visible] of [[' > q\n    > ', false], ['\uFEFF   > q\n    > ', false], ['10. > q\n    > ', true],
    ['10. > q\n    ', true], ['- > q\n      > ', false]]) {
    assert.deepEqual(urls(linkTree(prefix + '[x](m.md)').tree), visible ? ['m.md'] : [], prefix);
  }
  for (const prefix of ['>>', '>>>', '> >']) {
    const source = [prefix + ' ~~~', prefix, prefix + ' [hidden](missing.md)', prefix + ' ~~~', '[real](real.md)'].join('\n');
    assert.deepEqual(urls(linkTree(source).tree), ['real.md'], prefix);
  }
});

test('recovery requires substantive content in the first real section outside examples and scaffolding', () => {
  const heading = '## Rollback / Recovery (optional)\r\n';
  const scaffold = '### Steps\n<!-- fill -->\n- [ ]\n> ~~~\n> example\n> ~~~\n';
  assert.deepEqual(inspectRecoverySection('- ```md\n  ' + heading + '  fake\n  ```'), { hasHeading: false, hasNote: false });
  assert.deepEqual(inspectRecoverySection(heading + scaffold + '## Other\nBody'), { hasHeading: true, hasNote: false });
  assert.deepEqual(inspectRecoverySection(heading + scaffold + '> Restore the snapshot.\n---'), { hasHeading: true, hasNote: true });
  assert.equal(inspectRecoverySection('## Rollback / Recovery\n### Heading <!--\nbody hidden\n-->').hasNote, false);
  assert.equal(inspectRecoverySection('## Rollback / Recovery\n    Restore backup.').hasNote, true);
  for (const empty of [
    '## Rollback / Recovery\n- [ ]\n  - <!-- describe recovery -->\n',
    '## Rollback / Recovery\n- [ ]\n  - [x]\n  1. \n  > \n',
    '## Rollback / Recovery\n- [ ]\n  ### Subheading only\n',
    '## Rollback / Recovery\n    <!-- hidden -->\n',
    '## Rollback / Recovery\n\t- [ ]\n',
  ]) assert.deepEqual(inspectRecoverySection(empty), { hasHeading: true, hasNote: false }, empty);
  for (const real of [
    '## Rollback / Recovery\n- [ ]\n  - Revert migration\n',
    '## Rollback / Recovery\n- -1 exit code triggers rollback\n',
    '## Rollback / Recovery\n\\### Restore the snapshot.\n',
    '- > ~~~\n  > example\n  > ~~~\n## Rollback / Recovery\nRestore.',
    '<pre>\n- ```md\n</pre>\n## Rollback / Recovery\nRestore.',
    '> <pre\n>\n## Rollback / Recovery\nRestore.',
    '-     ```md\n## Rollback / Recovery\nRestore.',
    '<pre\n  title="</pre>">\n- ~~~md\n</pre>\n## Rollback / Recovery\nRestore.',
    '<a\n  title="<!--"\n>Text</a>\n- ~~~md\n  example\n  ~~~\n## Rollback / Recovery\nRestore.',
    '> <pre\n> - ~~~md\n## Rollback / Recovery\nRestore.',
    ...['<!--', '<pre>', '<script>', '<style>'].map(m => `- ~~~md\n  ${m}\n  ~~~\n## Rollback / Recovery\nRestore.`),
  ]) assert.deepEqual(inspectRecoverySection(real), { hasHeading: true, hasNote: true }, real);
  assert.deepEqual(inspectRecoverySection('\uFEFF- ~~~md\n  ## Rollback / Recovery\n  Fake.\n  ~~~'), { hasHeading: false, hasNote: false });
  assert.deepEqual(inspectRecoverySection('\uFEFF## Rollback / Recovery\nRestore.'), { hasHeading: true, hasNote: true });
});

test('blockquoted and column-one multiline HTML tags protect comment attributes across all consumers', async () => {
  for (const quoted of [
    '> <a\n> title="<!--"\n> href="missing.md">Link</a>\n\n[real](real.md)',
    '100. > <a\n     > title="<!--"\n     > href="missing.md">Link</a>\n\n[real](real.md)',
    '100. item\n\n     > <a\n     > title="<!--"\n     > href="missing.md">Link</a>\n\n[real](real.md)',
  ]) {
    const qRes = linkTree(quoted);
    assert.deepEqual(urls(qRes.tree), ['real.md'], quoted);
    assert.deepEqual(qRes.tags.filter(t => t.key === 'href').map(t => t.raw), ['missing.md'], quoted);
  }
  assert.deepEqual(urls(linkTree('> <pre\n>\n[real](real.md)').tree), ['real.md']);

  const colOne = '<a\n  title="<!--"\n>Text</a>';
  assert.equal(markdownBody(colOne + '\nTODO').source, colOne + '\nTODO');
  assert.equal((await placeholders(documentContext(colOne + '\nTODO'))).status, 'pass');
  assert.equal((await headers(documentContext('Owns: ' + colOne + '\nExcludes: none\nRecheck when: rel'))).status, 'pass');
  assert.deepEqual(inspectRecoverySection(colOne + '\n## Rollback / Recovery\nRestore.'), { hasHeading: true, hasNote: true });
  assert.deepEqual(urls(linkTree(colOne + '\n[real](real.md)\n<!-- end -->').tree), ['real.md']);
  assert.deepEqual(urls(linkTree('<a\n  title="<!--"\n >Text</a>\n[real](real.md)\n<!-- end -->').tree), ['real.md']);
  assert.deepEqual(urls(linkTree('<a\n  title="foo"\n>bar<a\n  title="<!--"\n>baz</a>\n[real](real.md)\n<!-- end -->').tree), ['real.md']);
  assert.deepEqual(urls(linkTree('a <!--\n~~~x\n-->\nbefore `\n<pre>\n</pre>\n[real](real.md)\n`').tree), ['real.md']);
});

test('hyphenated custom tags stay inside inline code spans, MDX repairs invalid titles, and MDX body offsets stay aligned', () => {
  for (const tag of ['<pre-foo>', '<script-x>', '<style-sheet>']) {
    assert.deepEqual(urls(linkTree('`a\n' + tag + ' [hidden](bad)` [real](real.md)').tree), ['real.md'], tag);
  }
  assert.deepEqual(urls(linkTree('![alt](ok.md (a ( [r](m.md) )))', true).tree), ['m.md']);
  const body = markdownBody('# Title\n{/* comment */}\n[next](a.md)', { jsx: true });
  const link = [...nodes(body.tree)].find(n => n.type === 'link');
  assert.equal(body.source.slice(span(link).start, span(link).end), '[next](a.md)');
});

test('cascading comment leaks, long link/definition titles, and pathological openers stay accurate and linear', () => {
  const cascade = 'a <!--\n# h\n`\n-->\nb <!--\n~~~x\n-->\n`\nc <!--\n\n[hidden](bad.md)\n\n-->\n[real](real.md)';
  assert.deepEqual(urls(linkTree(cascade).tree), ['real.md']);
  assert.ok(!markdownBody(cascade).source.includes('bad.md'));
  assert.deepEqual(urls(linkTree('a <!--\n~~~x\n-->\n'.repeat(50) + '[real](real.md)').tree), ['real.md']);
  assert.deepEqual(urls(linkTree('a <!--\n~~~x\n-->\n[link](doc.md "<!--\n~~~\n-->\n' + 'x'.repeat(300) + ' <!--")\n[real](real.md)').tree), ['doc.md', 'real.md']);
  assert.deepEqual(urls(linkTree('a <!--\n~~~x\n-->\n[link](doc.md "<!-- ` -->\n` ' + 'x'.repeat(300) + ' <!--")\n[real](real.md)').tree), ['doc.md', 'real.md']);
  assert.deepEqual(urls(linkTree('a <!--\n~~~x\n-->\n[ref]: doc.md "<!--\n~~~\n-->\n' + 'x'.repeat(300) + ' <!--"\n[real](real.md)').tree), ['real.md']);
  assert.deepEqual(urls(linkTree('a <!--\n~~~x\n-->\n[ref]: doc.md\n"<!--\n~~~\n-->\n' + 'x'.repeat(300) + ' <!--"\n[real](real.md)').tree), ['real.md']);
  assert.deepEqual(urls(linkTree('a <!--\n~~~x\n-->\n[ref]: doc.md \'<!--\n~~~\n-->\n' + 'x'.repeat(300) + ' <!--\'\nplain text').tree), []);
  const measure = fn => { const t0 = process.cpuUsage(); fn(); const { user, system } = process.cpuUsage(t0); return user + system; };
  const c200 = measure(() => assert.deepEqual(urls(linkTree('a <!--\n~~~x\n-->\n'.repeat(200) + '[real](real.md)').tree), ['real.md']));
  const c800 = measure(() => assert.deepEqual(urls(linkTree('a <!--\n~~~x\n-->\n'.repeat(800) + '[real](real.md)').tree), ['real.md']));
  assert.ok(c800 < Math.max(c200 * 10, 1_500_000), `comment fence scaling degraded: 200=${c200}us, 800=${c800}us`);
  for (const [label, make] of [
    ['backtick', n => 'a ` <!--\n~~~x\n-->\n'.repeat(n) + '[real](real.md)`'],
    ['paren', n => 'a ]( <!--\n~~~x\n-->\n'.repeat(n) + '[real](real.md))'],
    ['tag', n => 'a <a title="<!--\n~~~x\n-->\n'.repeat(n) + '[real](real.md)">'],
    ['inline-link-quote', n => 'a [x](y "<!--\n` --> `\n'.repeat(n) + '")'],
    ['inline-tag-quote', n => 'a <a title="<!--\n` --> `\n'.repeat(n) + '">'],
  ]) {
    const t100 = measure(() => linkTree(make(100)));
    const t400 = measure(() => linkTree(make(400)));
    assert.ok(t400 < Math.max(t100 * 9, 1_200_000), `${label} scaling degraded: 100=${t100}us, 400=${t400}us`);
  }

  const r400 = measure(() => assert.deepEqual(
    inspectRecoverySection('- ```md\n  example\n  ```\n'.repeat(400) + '## Rollback / Recovery\nRestore.'),
    { hasHeading: true, hasNote: true },
  ));
  assert.ok(r400 < 1_000_000, `list fence recovery took ${r400}us for n=400`);

  const raw = linkTree('<pre id="a">x</pre>\n'.repeat(500), false);
  assert.equal(raw.tags.length, 500);
  assert.equal(raw.tags.at(-1).line, 500);
});
