import assert from 'node:assert/strict';
import test from 'node:test';
import { run as headers } from '../../skills/ofidd/scripts/hygiene-checks/doc-headers.mjs';
import { run as placeholders } from '../../skills/ofidd/scripts/hygiene-checks/empty-placeholders.mjs';
import {
  decodeEntities, headingSlugs, inspectRecoverySection, linkTree, markdownBody, maskJsx, nodes, parseMarkdown, span, yamlMapping,
} from '../../skills/ofidd/scripts/utils/markdown.mjs';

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

test('only YAML mappings hide frontmatter, including a document end marker', () => {
  for (const close of ['---', '...']) {
    const tree = parseMarkdown('---\r\nname: Example\r\ntags: [a, b]\r\n' + close + '\r\n# Title');
    assert.deepEqual(tree.children.map(n => n.type), ['yaml', 'heading']);
    assert.equal(span(tree.children[1]).startLine, 5);
  }
  for (const body of ['Real prose', '- list', '[a, b]', 'key: [unclosed', '{render()}', '[link](doc.md)']) {
    assert.equal(parseMarkdown('---\n' + body + '\n---').children[0].type, 'thematicBreak', body);
  }
});

test('GitHub slugs use visible labels and allocate colliding suffixes per document', () => {
  const source = '# A\n# A\n# A-1\n# A\n# [\\_Caf&eacute;\\_](doc) ![alt](image)\nTitle\nwords\n===';
  const expected = ['a', 'a-1', 'a-1-1', 'a-2', '_café_', 'title-words'];
  assert.deepEqual([...headingSlugs(parseMarkdown(source))], expected);
  assert.deepEqual([...headingSlugs(parseMarkdown('# A'))], ['a']);
});

test('HTML and Markdown decode references once, preserving source spelling', () => {
  assert.equal(decodeEntities('&copy; &NotEqualTilde; &#x1F408; &#233; &badName; &#0;'), '© ≂̸ 🐈 é &badName; �');
  const { tree } = linkTree('[![icon](logo)](R&amp;amp;D\\_.md)');
  const links = [...nodes(tree)].filter(node => node.url);
  assert.deepEqual(links.map(n => n.url), ['R&amp;D_.md', 'logo']);
  assert.equal(links[0].raw, 'R&amp;amp;D\\_.md');
});

test('JSX masking preserves multiline attributes and following source positions', () => {
  for (const newline of ['\n', '\r', '\r\n']) {
    const source = ['<Link href={', ' "target.md"', '} data={dynamic} />', '[next](missing)'].join(newline);
    const { tree, tags } = linkTree(source, true);
    assert.deepEqual(tags, [{ tag: 'link', key: 'href', raw: 'target.md', line: 1, endLine: 3 }]);
    const link = [...nodes(tree)].find(n => n.type === 'link');
    assert.equal(span(link).start, source.indexOf('[next]'));
    assert.equal(span(link).startLine, 4);
  }
});

test('recovery requires a note in the first real section, outside example fences', () => {
  const heading = '## Rollback / Recovery (optional)\r\n';
  const scaffold = '### Steps\n<!-- fill -->\n- [ ]\n> ~~~\n> example\n> ~~~\n';
  assert.deepEqual(inspectRecoverySection('- ```md\n' + heading + 'fake\n```'), { hasHeading: false, hasNote: false });
  assert.deepEqual(inspectRecoverySection(heading + scaffold + '## Other\nBody'), { hasHeading: true, hasNote: false });
  assert.deepEqual(inspectRecoverySection(heading + scaffold + '> Restore the snapshot.\n---'), { hasHeading: true, hasNote: true });
});

test('lost definitions identify dangling uses without seeding the new heading slug', () => {
  const { tree, unresolved } = linkTree('# [Text][ref]', false, new Map([['ref', {}]]));
  assert.deepEqual([...headingSlugs(tree)], ['textref']);
  assert.deepEqual(unresolved.map(n => n.identifier), ['ref']);
});

test('a plain YAML comparison is metadata while a Markdown quote stays visible', () => {
  assert.equal(parseMarkdown('---\ntitle: Why A > B matters\n---\nTODO').children[0].type, 'yaml');
  assert.equal(parseMarkdown('---\nNote: Read on\n  > Important\n---').children[0].type, 'thematicBreak');
});

test('recovery ignores comments spanning a subheading and accepts indented notes', () => {
  const heading = '## Rollback / Recovery\n';
  assert.equal(inspectRecoverySection(heading + '### Heading <!--\nbody hidden\n-->').hasNote, false);
  assert.equal(inspectRecoverySection(heading + '    Restore backup.').hasNote, true);
  for (const indent of ['  ', '    ', '\t']) {
    for (const line of ['<!-- hidden -->', '- [ ]', '---', '> - [x]', '### Steps']) {
      assert.equal(inspectRecoverySection(heading + indent + line).hasNote, false, indent + line);
    }
  }
});

test('comment-like title text cannot hide links and commented raw HTML cannot emit them', () => {
  const { tree, tags } = linkTree('[ok](ok.md "<!--") [real](missing.md)\n<!--\n\n<script src="hidden"></script>\n\n-->');
  assert.deepEqual([...nodes(tree)].filter(n => n.url).map(n => n.url), ['ok.md', 'missing.md']);
  assert.deepEqual(tags, []);
});

test('JSX tag context survives arrows, quoted angle brackets, dotted names and multiline closers', () => {
  for (const attr of ['onClick={() => go()}', 'title="a > b"']) {
    const { tags } = linkTree('<My.Link ' + attr + ' href={"ok.md"} /><Link ' + attr + ' href={route} />', true);
    assert.deepEqual(tags.filter(t => t.key === 'href').map(t => t.raw), ['ok.md']);
  }
  const { tree } = linkTree('[doc](<my.file path.md>)', true);
  assert.equal(tree.children[0].children[0].url, 'my.file path.md');
  const { tags } = linkTree('<Link\n  href="missing.md"\n>hello</Link>', true);
  assert.deepEqual(tags.map(t => [t.line, t.raw]), [[2, 'missing.md']]);
  for (const title of ['a > b', 'a < b']) {
    const link = linkTree('<Link\n  title="' + title + '"\n  href="missing.md"\n>hello</Link>', true);
    assert.deepEqual(link.tags.filter(t => t.key === 'href').map(t => [t.line, t.raw]), [[3, 'missing.md']]);
  }
});

function documentContext(source, external = false) {
  return {
    activeMode: external ? 'external' : 'in-repo', scope: external ? 'diff' : 'repo',
    allTrackedFiles: ['guide.md'], inspectFile: path => ({ kind: path === 'guide.md' ? 'file' : 'missing' }),
    readFile: () => source, entrypoint: 'AGENTS.md', rulesFile: '.ofidd/rules.md',
    changes: external ? [{ path: 'guide.md', status: 'added' }] : null,
  };
}

function urls(tree) {
  return [...nodes(tree)].filter(n => n.type === 'link' || n.type === 'image').map(n => n.url);
}

test('header and link checks skip metadata independently of placeholder heuristics', async () => {
  const header = '# Guide\nOwns: Guide\nExcludes: none\nRecheck when: release';
  for (const body of ['', '# comment\n', 'title: [text](url)\n', 'title: See ![img](logo)\n',
    'title: Use {fn()}\n', '__key: foo\n_key_: bar\n', 'name: &n Build\ntags: [*n]\n']) {
    const source = '---\n' + body + '---\n' + header;
    assert.equal((await headers(documentContext(source))).status, 'pass', body);
    assert.match((await headers(documentContext(source, true))).findings[0].message, /leaked/);
    const { tree } = linkTree(source + '\n[real](real.md)');
    assert.equal(tree.children[0].type, 'yaml');
    assert.deepEqual(urls(tree), ['real.md']);
  }
});

test('placeholder detection accepts resolved aliases and keeps folded Markdown lists visible', async () => {
  const source = '---\nname: &n Build\ntags: [*n]\n---\nTODO';
  assert.equal((await placeholders(documentContext(source))).findings[0].line, 5);
  for (const body of ['tags: [*n]', 'tags: [*n]\nname: &n Build']) {
    assert.equal((await placeholders(documentContext('---\n' + body + '\n---'))).status, 'pass', body);
  }
  for (const marker of ['-', '+', '*', '1.', '1)']) {
    const body = 'Note: Install these packages\n  ' + marker + ' alpha\n  ' + marker.replace('1', '2') + ' beta';
    assert.equal((await placeholders(documentContext('---\n' + body + '\n---'))).status, 'pass', marker);
  }
  for (const sep of ['\u2028', '\u2029']) {
    const tree = linkTree('---\rtitle: abc' + sep + '...' + sep + 'def\r---\r[real](m)').tree;
    assert.equal(tree.children[0].type, 'yaml');
    assert.equal(span(tree.children[0]).endLine, 3);
  }
});

test('indented and list-prefixed delimiters inside recovery examples cannot close the outer fence', () => {
  for (const closing of ['', '\n  > ~~~']) {
    const quoted = '- > ~~~\n  > example' + closing;
    assert.equal(inspectRecoverySection(quoted + '\n## Rollback / Recovery\nRestore.').hasNote, true);
  }
  for (const [fence, inner] of [['```', 'Example:\n    ```'], ['~~~', '- ~~~']]) {
    const example = fence + 'md\n' + inner + '\n## Rollback / Recovery\nFake note\n' + fence;
    assert.deepEqual(inspectRecoverySection(example), { hasHeading: false, hasNote: false });
    assert.deepEqual(inspectRecoverySection(example + '\n## Rollback / Recovery\nRestore.'), { hasHeading: true, hasNote: true });
  }
});

test('comment delimiters in destinations and titles stay local in every body consumer', async () => {
  for (const link of ['[Guide](a.md "<!--")', '![Guide](a.md "<!--")', '[Guide](a<!--b)']) {
    assert.equal(inspectRecoverySection('# ' + link + '\n## Rollback / Recovery\nRestore.').hasNote, true);
    assert.equal((await placeholders(documentContext('# ' + link + '\nTODO'))).status, 'fail');
    const source = 'Owns: ' + link + '\nExcludes: none\nRecheck when: release';
    assert.equal((await headers(documentContext(source))).status, 'pass');
  }
});

test('multiline tag values and definition labels cannot swallow subsequent links', () => {
  for (const [tag, jsx] of [['<a\n  title="<!--"\n  href="m1.md">x</a>', false],
    ['<Link\n title="<!--" href={"m1.md"} />', true]]) {
    const { tree, tags } = linkTree(tag + '\n[r](m2.md)', jsx);
    assert.deepEqual(urls(tree), ['m2.md']);
    assert.equal(tags.find(t => t.key === 'href').raw, 'm1.md');
  }
  assert.deepEqual(urls(linkTree('[<!--]: a.md\n[r](m.md)').tree), ['m.md']);
});

test('the first raw block or comment owns its contents through its own closer', () => {
  for (const tag of ['pre', 'script', 'style']) {
    const source = '<' + tag + '>\n<!--\n</' + tag + '>\n<!--\n\n[h](m.md)\n\n-->\n[r](real)';
    assert.deepEqual(urls(linkTree(source).tree), ['real']);
    assert.deepEqual(urls(linkTree('<!--\n\n<' + tag + '>\n\n-->\n[r](real)').tree), ['real']);
  }
});

test('JSX expression values cannot inject attributes or move physical newlines', () => {
  for (const newline of ['\r', '\n', '\r\n']) {
    const source = '<Link href={`a\\`\\`' + newline + 'c`} />' + newline + '[next](m.md)';
    const { tree, tags } = linkTree(source, true);
    const link = [...nodes(tree)].find(n => n.type === 'link');
    assert.equal(span(link).startLine, 3);
    assert.equal(span(link).start, source.indexOf('[next]'));
    assert.equal(tags[0].raw, 'a``' + newline + 'c');
  }
  for (const title of ['He said "don\'t"', 'foo\' href="fake.md" data-x=\'bar']) {
    const { tags } = linkTree('<Link title={`' + title + '`} href={"missing.md"} />', true);
    assert.deepEqual(tags.filter(t => t.key === 'href').map(t => t.raw), ['missing.md']);
  }
});

test('JSX comments, spaced spreads, escaped tags and CR-only blocks keep their boundaries', () => {
  for (const source of ['<Link { ...p } href="m.md" />', '<Link {/* c */} href="m.md" />',
    '\\\\<Link href={"m.md"} />', 'text\r{/*\r[hidden](bad)\r*/}\r<Link href={"m.md"} />']) {
    const { tree, tags } = linkTree(source, true);
    assert.deepEqual(tags.map(t => t.raw), ['m.md'], source);
    assert.deepEqual(urls(tree), []);
  }
  assert.deepEqual(urls(linkTree('{/* unclosed\n[h](m.md)', true).tree), []);
});

test('header HTML boundaries apply in quotes and after literal comment text', async () => {
  for (const source of ['> Owns: A\n> Excludes: B\n> Recheck when:\n> <div>Body</div>',
    '# T\n\n> Owns:\n> <div>body</div>\n> Excludes: none\n> Recheck when: rel\n',
    '# T\n\nOwns: `<!--`\nExcludes:\n<div>body</div>\nRecheck when: rel\n']) {
    assert.equal((await headers(documentContext(source))).status, 'fail', source);
  }
  const source = '# T\n<!-- c -->\nOwns: `a\n<!-- b` c\nExcludes: none\nRecheck when: rel\n';
  assert.equal((await headers(documentContext(source))).status, 'pass');
});

test('link repair invalidates whole openers and indented lazy quote examples', () => {
  assert.deepEqual(urls(linkTree('``a\n<pre>\nb`` [r](m.md) `x`').tree), []);
  assert.deepEqual(urls(linkTree('![alt](ok.md (a ( [r](m.md) )))').tree), ['m.md']);
  for (const indent of ['    ', '\t', '  \t']) {
    for (const example of ['[r](bad)', '![img](bad)', '<a href="bad">x</a>']) {
      const { tree, tags } = linkTree('> quote\n' + indent + example + '\n\n[r](real)');
      assert.deepEqual(urls(tree), ['real']);
      assert.deepEqual(tags, []);
    }
  }
});

test('incomplete call markers in YAML stay within a linear CPU budget', () => {
  // Use process CPU time so a scheduled-out worker does not spend its budget.
  // Allow ample headroom for the YAML parser, even on slow test runners.
  for (const count of [500, 1000, 2000]) {
    const input = 'a: x' + '{('.repeat(count);
    const before = process.cpuUsage();
    assert.equal(yamlMapping(input), true);
    const { user, system } = process.cpuUsage(before);
    assert.ok(user + system < count * 500, 'excessive CPU time at ' + count + ' incomplete calls');
    assert.equal(yamlMapping(input + ')}'), false);
  }
});

test('JSX masking reads a linear number of characters across repeated attributes and nested braces', () => {
  // Count indexed reads and sliced characters independently of machine speed.
  // Native RegExp scans coerce the input back to its original string.
  for (const n of [500, 1000, 2000, 4000, 8000, 10000]) {
    const inputs = ['<Link href={"doc.md"} />\n'.repeat(n), '{'.repeat(n), '{'.repeat(n) + '}'.repeat(n)];
    if (n <= 4000) inputs.push('export a;'.repeat(n), 'export {\n'.repeat(n) + '/*', 'export \\`\n'.repeat(n), '{\\`\n'.repeat(n), '{\\"'.repeat(n));
    if (n <= 4000) inputs.push('export default\n'.repeat(n) + '/*', 'export a =\n'.repeat(n) + '`',
      '{\\"'.repeat(n) + '"', '{\\`'.repeat(n) + '`');
    if (n <= 4000) {
      for (const quote of ['"', "'", '`']) inputs.push(('{\\' + quote).repeat(n) + quote + 'x'.repeat(n));
      inputs.push('{(\\"'.repeat(n) + '"' + 'x'.repeat(n),
        'export \\`\n'.repeat(n) + '`' + ' + \n'.repeat(n) + '/*',
        'export default\u2028'.repeat(n) + '/*', 'export default\u2029'.repeat(n) + '/*');
    }
    for (const source of inputs) {
      let reads = 0;
      const input = new Proxy({
        [Symbol.toPrimitive]: () => source,
        slice(start, end) {
          const part = source.slice(start, end);
          reads += part.length;
          return part;
        },
      }, {
        get(target, key) {
          if (Object.hasOwn(target, key)) return target[key];
          if (typeof source[key] === 'function') return source[key].bind(source);
          if (key !== 'length' && ++reads > source.length * 10) assert.fail('repeated scans in ' + source.slice(0, 16));
          return source[key];
        },
      });
      const masked = maskJsx(input, { type: 'root', children: [] });
      assert.equal(masked.length, source.length);
      assert.ok(reads < source.length * 10, reads + ' characters read for ' + source.length + ' input');
    }
  }
});

test('explicit blockquote continuations under list markers retain links', () => {
  for (const [prefix, indent] of [['10. ', '    '], ['- - ', '    '], ['  - ', '    '], ['-\t', '\t']]) {
    const source = prefix + '> quote\n' + indent + '> [broken](missing.md)';
    assert.deepEqual(urls(linkTree(source).tree), ['missing.md'], prefix);
  }
});

test('standalone JSX spreads and comments keep multiline tags open without shifting links', () => {
  for (const expr of ['{ ...p }', '{/* c */}', '{\n ...p\n}', '{/*\n comment\n*/}']) {
    for (const newline of ['\n', '\r', '\r\n']) {
      const source = ('<Link\n  title="<!--"\n  ' + expr + '\n  href="missing.md"\n/>\n[real](real.md)').replaceAll('\n', newline);
      const { tree, tags } = linkTree(source, true);
      assert.deepEqual(tags.filter(t => t.key === 'href').map(t => t.raw), ['missing.md']);
      assert.deepEqual(urls(tree), ['real.md']);
      const next = [...nodes(tree)].find(n => n.type === 'link');
      assert.equal(span(next).start, source.indexOf('[real]'));
      assert.equal(span(next).startLine, source.split(newline).length);
    }
  }
});

test('quoted angle brackets on continuation lines do not end a JSX tag', () => {
  for (const quote of ['"', "'"]) {
    for (const text of ['a > b', '> b', '  > b']) {
      const title = 'line1\n' + text;
      const source = '<Link\n  title=' + quote + title + quote + '\n  href={"https://example.com"}\n/>';
      const { tags } = linkTree(source, true);
      assert.equal(tags.find(t => t.key === 'title')?.raw, title);
      assert.deepEqual(tags.find(t => t.key === 'href'),
        { tag: 'link', key: 'href', raw: 'https://example.com', line: 4, endLine: 4 });
    }
  }
});

test('recovery checks respect opaque HTML before repairing list examples and use tab stops', () => {
  const heading = '\n## Rollback / Recovery\nRestore the snapshot.';
  for (const prefix of ['Note <!--\n- ```md\n-->', '-\t```md\n\texample\n\t```', '-\t~~~md\nexample\n\t~~~',
    ...['pre', 'script', 'style'].flatMap(tag => ['<!--', '- ```md'].map(body => '<' + tag + '>\n' + body + '\n</' + tag + '>'))]) {
    assert.deepEqual(inspectRecoverySection(prefix + heading), { hasHeading: true, hasNote: true }, prefix);
  }
  for (const inside of ['<!--', '<pre>']) {
    assert.equal(inspectRecoverySection('- ~~~md\n' + inside + '\n~~~' + heading).hasNote, true);
  }
  const example = '1) ~~~md' + heading + '\n   ~~~\n## Rollback / Recovery\n<!-- empty -->';
  assert.deepEqual(inspectRecoverySection(example), { hasHeading: true, hasNote: false });
  assert.equal(inspectRecoverySection('-\t~~~md\nexample\n\t\t~~~' + heading).hasHeading, false);
});

test('single indented Markdown list markers stay visible and only physical lines introduce YAML tabs', () => {
  for (const marker of ['+', '1.', '1)']) assert.equal(yamlMapping('Steps:\n  ' + marker + ' alpha'), false);
  for (const sep of ['\u2028', '\u2029']) assert.equal(yamlMapping('note: alpha' + sep + '\tbeta'), true);
  assert.equal(yamlMapping('note: alpha\n\tbeta'), false);
  assert.equal(yamlMapping('Steps:\n  - 1. alpha'), true);
  assert.equal(yamlMapping('Steps: 1. alpha'), true);
});

test('GFM URL literals adjacent to comment-like text do not hide the next link', () => {
  for (const url of ['https://ex.com/', 'http://ex.com/', 'www.example.com/']) {
    assert.equal(urls(linkTree(url + '<!-- [r](m.md)').tree).at(-1), 'm.md');
    assert.ok(!urls(linkTree(url + ' <!-- [r](hidden)').tree).includes('hidden'));
  }
});

test('parenthesized image titles count backslash parity', () => {
  for (const count of [1, 2, 3, 4]) {
    const source = '![alt](ok.md (a ' + '\\'.repeat(count) + '( b))';
    assert.deepEqual(urls(linkTree(source).tree), count % 2 ? ['ok.md'] : [], source);
  }
});

test('backticks inside comments spanning blank lines cannot pair with visible code', async () => {
  const source = '# T\n<!--\n\n` -->\nOwns: `a\n<!-- b` c\nExcludes: none\nRecheck when: rel\n';
  assert.equal((await headers(documentContext(source))).status, 'pass');
  const links = '<!--\n\n` -->\nx <!--\n`\n\n[hidden](missing.md)\n\n-->\n[real](real.md)';
  assert.deepEqual(urls(linkTree(links).tree), ['real.md']);
});

// Count actual array moves, prefix copies and comment searches in synchronous
// parser calls. Restore every instrumented primitive before assertions run.
function scanCost(run) {
  const { from } = Array;
  const { splice } = Array.prototype;
  const { slice, indexOf, lastIndexOf, split, matchAll, startsWith } = String.prototype;
  const { test } = RegExp.prototype;
  let cost = 0, lookupChars = 0, shifted = 0;
  try {
    Array.from = function (items) {
      if (Array.isArray(items)) cost += items.length;
      return from.apply(this, arguments);
    };
    Array.prototype.splice = function (start, removed, ...items) {
      if (items.length !== removed && start >= 0 && removed >= 0) {
        const moves = Math.max(0, this.length - start - removed);
        shifted += moves;
        cost += moves;
      }
      return splice.apply(this, arguments);
    };
    String.prototype.slice = function (start, end) {
      const part = slice.call(this, start, end);
      if (start === 0) cost += part.length;
      return part;
    };
    String.prototype.matchAll = function (pattern) {
      // Native regex backtracking is invisible to the operation counters.
      // Probe tag matchers on a terminated sample of the same broken input.
      // A match spanning the next opener retries that suffix at every "<".
      if (pattern?.source?.includes('pre') && this.startsWith('<pre <pre ')) {
        const probe = new RegExp(pattern.source, pattern.flags).exec('<pre <pre >');
        assert.ok(!probe?.[0].includes('<', 1), 'raw tag matcher crosses another opener');
      }
      return matchAll.call(this, pattern);
    };
    String.prototype.split = function () {
      cost += this.length;
      return split.apply(this, arguments);
    };
    String.prototype.lastIndexOf = function (needle) {
      // Include the full length of every comment lookup window.
      if (needle === '-->') lookupChars += this.length;
      return lastIndexOf.apply(this, arguments);
    };
    String.prototype.indexOf = function (needle, start = 0) {
      const at = indexOf.call(this, needle, start);
      if (needle === '*/') cost += (at === -1 ? this.length : at) - start;
      return at;
    };
    RegExp.prototype.test = function (input) {
      const from = this.lastIndex;
      const found = test.call(this, input);
      if (this.source === '\\*\\/' && this.global) cost += (found ? this.lastIndex : input.length) - from;
      if (this.source === '(?:^|[\\r\\n])[ \\t]*$') cost += input.length;
      return found;
    };
    String.prototype.startsWith = function (needle) {
      if (needle === '/*') cost++;
      return startsWith.apply(this, arguments);
    };
    return { result: run(), cost, lookupChars, shifted };
  } finally {
    Array.from = from;
    Array.prototype.splice = splice;
    String.prototype.startsWith = startsWith;
    String.prototype.slice = slice;
    String.prototype.matchAll = matchAll;
    String.prototype.split = split;
    String.prototype.indexOf = indexOf;
    String.prototype.lastIndexOf = lastIndexOf;
    RegExp.prototype.test = test;
  }
}

test('end-to-end MDX, quote repair, attribute line counts and unfinished comments have linear scan budgets', () => {
  const root = { type: 'root', children: [] };
  for (const n of [256, 1024]) {
    const cases = [
      ['JSX tags', '<Link href={"doc.md"} />\n'.repeat(n), text => linkTree(text, true).tags.length, n],
      ['nested quotes', '<' + 'a'.repeat(n * 5) + '\n' + '>'.repeat(n), text => linkTree(text).tags.length, 0],
      ['attribute lines', '<a\n' + 'data="a"\n'.repeat(n) + 'href="m">', text => linkTree(text).tags.at(-1).line, n + 2],
      ['JSX comments', '{/* '.repeat(n) + '*/ a', text => markdownBody(text, { jsx: true }).source, undefined],
      ['open expressions', '{a/*'.repeat(n), text => maskJsx(text, root), undefined],
      ['shared closer', '{a/*'.repeat(n) + '*/\n{a/*', text => maskJsx(text, root), undefined],
      ['module comments', 'export /*\n'.repeat(n), text => maskJsx(text, root), undefined],
    ];
    for (const [name, input, run, expected] of cases) {
      const { result, cost } = scanCost(() => run(input));
      assert.equal(result, expected ?? input, name);
      assert.ok(cost < input.length * 32, name + ' used ' + cost + ' operations for ' + input.length + ' characters');
    }
  }
});

test('every dedented list example stays outside the recovery note', () => {
  for (const marker of ['```', '~~~']) {
    const first = '- ' + marker + 'md\nexample\n' + marker + '\n';
    const fake = '- ' + marker + 'md\n## Rollback / Recovery\nFake.\n' + marker;
    const heading = '## Rollback / Recovery\n';
    assert.deepEqual(inspectRecoverySection(first + first + heading + 'Restore.'), { hasHeading: true, hasNote: true });
    assert.deepEqual(inspectRecoverySection(first + fake), { hasHeading: false, hasNote: false });
    assert.deepEqual(inspectRecoverySection(first + heading + first), { hasHeading: true, hasNote: false });
    assert.deepEqual(inspectRecoverySection(first.repeat(12) + fake), { hasHeading: false, hasNote: false });
  }
});

test('ordinary empty nested quote lines preserve fences and top-level indents remain examples', () => {
  for (const prefix of ['>>', '>>>', '> >', '> > >']) {
    const source = [prefix + ' ~~~', prefix, prefix + ' [hidden](missing.md)', prefix + ' ~~~', '[real](real.md)'].join('\n');
    assert.deepEqual(urls(linkTree(source).tree), ['real.md'], prefix);
  }
  for (const indent of ['    ', '\t']) {
    assert.deepEqual(urls(linkTree('> q\n' + indent + '> [x](m.md)').tree), []);
  }
});

test('empty JSX lines stay inside the tag while diagnostics retain original physical positions', () => {
  for (const middle of ['{/*\n\n c */}', '{ ...\n\np }', 'data="a\n\nb"', 'data={`a\n\nb`}']) {
    for (const eol of ['\n', '\r', '\r\n']) {
      for (const close of ['/>', '>go</Link>']) {
        const source = ('<Link\n  title="<!--"\n  ' + middle + '\n  href="missing.md"\n' + close + '\n[real](real.md)\n<Link href={"next.md"} />').replaceAll('\n', eol);
        const { tree, tags } = linkTree(source, true);
        const link = [...nodes(tree)].find(n => n.type === 'link');
        assert.deepEqual(tags.filter(t => t.key === 'href').map(t => [t.raw, t.line]), [['missing.md', 6], ['next.md', 9]], middle);
        assert.equal(link.url, 'real.md');
        assert.equal(span(link).startLine, 8);
        assert.equal(span(link).start, source.indexOf('[real]'));
        assert.equal(link.destinationStart, source.indexOf('real.md'));
        assert.equal(span(tree).end, source.length);
      }
    }
  }
});

test('a trailing backslash in a JSX attribute does not escape the closing quote', () => {
  for (const quote of ['"', "'"]) {
    const tag = '<Link title=' + quote + 'C:\\' + quote + ' href={"missing.md"} />';
    for (const source of [tag, '{x && ' + tag + '}', 'export const x = ' + tag + ';']) {
      assert.equal(linkTree(source, true).tags.find(t => t.key === 'href')?.raw, 'missing.md', source);
    }
  }
});

test('comparison operators cannot extend an MDX module into quoted prose', () => {
  for (const comparison of ['a<b', 'a <b', 'a < b']) {
    for (const end of [';', '']) {
      const source = 'export const small = ' + comparison + ' && c' + end + '\n\nSee "[link](missing.md)" below.';
      assert.deepEqual(urls(linkTree(source, true).tree), ['missing.md'], source);
    }
  }
});

test('a closed multiline HTML comment next to a GFM URL still hides links', () => {
  const source = 'https://ex.com/<!--\n\n[x](bad)\n\n-->\n[r](real.md)';
  assert.deepEqual(urls(linkTree(source).tree), ['https://ex.com/', 'real.md']);
  assert.deepEqual(urls(linkTree('https://ex.com/<!-- [r](m.md)').tree), ['https://ex.com/', 'm.md']);
});

test('chained blank-line comments cannot steal backticks from later visible code', async () => {
  const chain = '<!--\n\n` -->\n<!-- `\n\n` -->\n';
  const source = '# T\n' + chain + 'Owns: `a\n<!-- b` c\nExcludes: none\nRecheck when: rel\n';
  assert.equal((await headers(documentContext(source))).status, 'pass');
  assert.deepEqual(urls(linkTree(chain + 'x <!--\n`\n\n[hidden](missing.md)\n\n-->\n[real](real.md)').tree), ['real.md']);
});

test('empty quote chains and repeated closed comments have linear parse costs', () => {
  for (const n of [500, 1000, 2000]) {
    for (const marker of ['>', '> ']) {
      const input = '<' + 'a'.repeat(n * 5) + '\n' + marker.repeat(n);
      const { cost } = scanCost(() => linkTree(input));
      assert.ok(cost < 32 * input.length, marker + ' copied ' + cost + ' elements at depth ' + n);
    }
    for (const comment of ['{/* c */}', '<!-- c -->']) {
      const input = ('x ' + comment + '\n').repeat(n);
      const { result, cost } = scanCost(() => markdownBody(input, { jsx: true }));
      assert.equal(result.source, 'x \n'.repeat(n));
      assert.ok(cost < 32 * input.length, comment + ' cost ' + cost + ' at ' + n);
    }
  }
});

test('malformed MDX prose cannot suppress independent JSX or erase a closed comment through EOF', () => {
  const source = "Pass {user's id} {/* note */}\n\n[broken](missing.md)\n<Link href={\"also.md\"} />\n";
  const { tree, tags } = linkTree(source, true);
  assert.deepEqual(urls(tree), ['missing.md']);
  assert.deepEqual(tags.map(t => [t.raw, t.line]), [['also.md', 4]]);
  for (const prefix of ["Note: {user's name} ", 'Use {`foo}\n\n', 'Use {"foo}\n\n']) {
    const page = linkTree(prefix + '<Link href={"missing.md"} />', true);
    assert.deepEqual(page.tags.map(t => t.raw), ['missing.md'], prefix);
  }
  assert.deepEqual(urls(linkTree('{/* note */\n[real](real.md)', true).tree), ['real.md']);
});

test('a comment ending after a block interrupt cannot donate its backtick to the next paragraph', async () => {
  const comment = '<!--\n# h\n` -->\n';
  const header = '# T\n' + comment + 'Owns: `a\n<!-- b` c\nExcludes: none\nRecheck when: rel\n';
  assert.equal((await headers(documentContext(header))).status, 'pass');
  const page = comment + 'x <!--\n`\n\n[hidden](missing.md)\n\n-->\n[real](real.md)';
  for (const prefix of ['', '`code`\n', '~~~\nexample\n~~~\n', '# Title: heading\n']) {
    assert.deepEqual(urls(linkTree(prefix + page).tree), ['real.md'], prefix);
  }
});

test('MDX comments preserve code values and GFM autolinks', () => {
  const body = markdownBody('`{/*`', { jsx: true });
  assert.equal(body.tree.children[0].children[0].value, '{/*');
  const page = markdownBody('# T\n\nhttps://ex.com/<!--\n{/* c */}\n', { jsx: true });
  assert.ok(urls(page.tree).some(url => url.startsWith('https://ex.com/')));
});

test('recovery fence state follows actual closers and list content columns', () => {
  const p = '- ~~~md\nexample\n~~~\n~~~\n- ~~~md\n~~~\n';
  const h = '## Rollback / Recovery\n';
  assert.deepEqual(inspectRecoverySection(p + '~~~\n' + h + 'Fake.\n~~~'), { hasHeading: false, hasNote: false });
  assert.deepEqual(inspectRecoverySection(p + h + 'Restore.'), { hasHeading: true, hasNote: true });
  for (const prefix of ['`<!--`', '[guide](a.md "<!--")']) {
    assert.deepEqual(inspectRecoverySection(prefix + '\n' + p + h + 'Restore.'), { hasHeading: true, hasNote: true });
  }
  assert.deepEqual(inspectRecoverySection('- item\n     ```md\n        ```\n' + h + 'Fake!\n```'), { hasHeading: false, hasNote: false });
});

test('lazy blockquote continuation indentation is relative to the enclosing list item', () => {
  for (const [prefix, visible] of [[' > q\n    > ', false], ['10. > q\n    > ', true],
    ['10. > q\n    ', true], ['- > q\n      > ', false], ['- first\n  > q\n      ', false]]) {
    assert.deepEqual(urls(linkTree(prefix + '[x](m.md)').tree), visible ? ['m.md'] : [], prefix);
  }
});

test('comment chains, JSX delimiters and dedented recovery examples have linear scan budgets', () => {
  function check(source, run, expected) {
    const { result, cost } = scanCost(() => run(source));
    assert.deepEqual(result, expected);
    assert.ok(cost < source.length * 32, cost + ' operations for ' + source.length + ' characters');
  }
  for (const n of [200, 400, 800]) {
    const chain = '<!--\n\n` -->\n' + '<!-- `\n\n` -->\n'.repeat(n);
    check(chain + '[r](real.md)', s => urls(linkTree(s).tree), ['real.md']);
  }
  for (const n of [128, 256, 512]) {
    const examples = '- ~~~md\n<!--\n~~~\n'.repeat(n);
    check(examples + '## Rollback / Recovery\nRestore.', inspectRecoverySection, { hasHeading: true, hasNote: true });
  }
  for (const n of [500, 1000, 2000]) {
    for (const prefix of ['', '# T: hi\n']) {
      check(prefix + 'x {/* c */}\n'.repeat(n) + '[r](real.md)', s => urls(linkTree(s, true).tree), ['real.md']);
      check(prefix + 'x {/** c **/}\n'.repeat(n), s => markdownBody(s, { jsx: true }).source, prefix + 'x \n'.repeat(n));
    }
  }
});

test('recovery keeps mixed comment ranges in source order', () => {
  const heading = '## Rollback / Recovery\n';
  const prefix = '# Title: hi\n';
  const one = '<!-- only -->\n';
  const two = '<!--\n` -->\n';
  assert.deepEqual(inspectRecoverySection(prefix + heading + one + two), { hasHeading: true, hasNote: false });
  assert.deepEqual(inspectRecoverySection(prefix + one + heading + two + '\nRestore.'), { hasHeading: true, hasNote: true });
});

test('literal markup inside quoted fences and inline code cannot disable later list fences', () => {
  for (const markup of ['<!--', '<pre>', '<script>', '<style>']) {
    for (const prefix of ['> ~~~\n> ' + markup + '\n> ~~~\n', '`code\n' + markup + '`\n']) {
      const fake = prefix + '- ~~~md\n## Rollback / Recovery\nFake.\n~~~';
      for (const marker of ['~~~', '```']) {
        const prior = '- ' + marker + 'md\nexample\n' + marker + '\n';
        assert.deepEqual(inspectRecoverySection(prior + fake), { hasHeading: false, hasNote: false }, prior + fake);
      }
      assert.deepEqual(inspectRecoverySection(fake), { hasHeading: false, hasNote: false }, prefix);
      assert.deepEqual(inspectRecoverySection(fake + '\n## Rollback / Recovery\nRestore.'), { hasHeading: true, hasNote: true }, prefix);
    }
  }
});

test('unmatched prose quotes never conceal subsequent attributes using the same delimiter', () => {
  for (const source of ["Note: {user's name} <Link href={'missing.md'} />",
    'Note: {a "b} <Link href={"missing.md"} />']) {
    assert.deepEqual(linkTree(source, true).tags.map(t => t.raw), ['missing.md'], source);
  }
  const source = 'Use {`foo}\n\n<Link href={`a.md`} />\n\n<Link href={`b.md`} />\n';
  assert.deepEqual(linkTree(source, true).tags.map(t => t.raw), ['a.md', 'b.md']);
});

test('a failed prose brace does not disable later MDX module statements', () => {
  for (const statement of ['export const s = "[fake](bad.md)";', 'import x from "[fake](bad.md)";']) {
    const source = 'Pass {a\n\n' + statement + '\n';
    assert.deepEqual(urls(linkTree(source, true).tree), [], statement);
    assert.deepEqual(urls(linkTree(source + '\n[real](real.md)', true).tree), ['real.md']);
  }
});

test('fences inside comments cannot protect later comments or steal visible code delimiters', async () => {
  for (const marker of ['~~~', '```']) {
    const first = '<!--\n' + marker + '\n-->\n';
    const page = first + '<!--\n\n[hidden](missing.md)\n\n-->\n[real](real.md)';
    assert.deepEqual(urls(linkTree(page).tree), ['real.md'], marker);
    const header = '# T\n' + first + '<!--\n# h\n` -->\nOwns: `a\n<!-- b` c\nExcludes: none\nRecheck when: rel\n';
    assert.equal((await headers(documentContext(header))).status, 'pass', marker);
    const empty = first + '<!--\n\nSome real note\n\n-->\nTODO\n';
    assert.equal((await placeholders(documentContext(empty))).status, 'fail', marker);
  }
  const visible = '<!--\n# h\n` -->\nA `<!--`\n[x](m.md)\n<!-- new -->';
  assert.deepEqual(urls(linkTree(visible).tree), ['m.md']);
});

test('HTML attributes and compact comments cannot change the next recovery fence', () => {
  const heading = '## Rollback / Recovery\n';
  for (const prefix of ['<a title="<!--">Text</a>', '<!-->', '<!--->']) {
    const example = prefix + '\n- ~~~md\n';
    assert.deepEqual(inspectRecoverySection(example + heading + 'Fake.\n~~~'), { hasHeading: false, hasNote: false }, prefix);
    assert.deepEqual(inspectRecoverySection(example + 'example\n~~~\n' + heading + 'Restore.'),
      { hasHeading: true, hasNote: true }, prefix);
  }
});

test('literal HTML openers before JSX comments have linear scan costs', () => {
  for (const n of [500, 1000, 2000]) {
    for (const comment of ['{/* c */}', '{/** c **/}']) {
      const input = '`<!--`\n' + ('x ' + comment + '\n').repeat(n);
      const { result, cost } = scanCost(() => markdownBody(input, { jsx: true }));
      assert.equal(result.source, '`<!--`\n' + 'x \n'.repeat(n));
      assert.ok(cost < input.length * 32, comment + ' used ' + cost + ' operations at ' + n);
    }
  }
});

test('incomplete raw tags stop at the next opener and stay within a linear scan budget', () => {
  for (const n of [500, 1000, 2000]) {
    const raw = '<pre '.repeat(n) + '\n- ~~~md\n## Rollback / Recovery\nFake.\n~~~';
    const { result, cost } = scanCost(() => inspectRecoverySection(raw));
    assert.deepEqual(result, { hasHeading: false, hasNote: false });
    assert.ok(cost < raw.length * 32, 'raw tags used ' + cost + ' operations at ' + n);
  }
});

test('closing markup inside raw tag attributes cannot expose a fenced example', () => {
  for (const tag of ['pre', 'script', 'style']) {
    const close = '</' + tag + '>';
    for (const separator of [' ', '\n  ']) {
      const prefix = '<' + tag + separator + 'title="' + close + '">\n~~~\n' + close;
      const source = prefix + '\n## Rollback / Recovery\nRestore.';
      assert.deepEqual(inspectRecoverySection(source), { hasHeading: true, hasNote: true }, prefix);
    }
  }
});

test('block, inline and quoted comments cannot hide later literal spans', () => {
  const footer = '\n[x](m.md)\n<!-- new -->';
  for (const lead of ['', 'Prefix ', '> ']) {
    for (const body of ['~~~', '```', '# h\n` ', '\n` ']) {
      const prefix = lead + '<!--\n' + body + '\n-->\n';
      for (const literal of ['A `a\nb <!--`', 'A `<!--\nb`', '```html\n<!--\n```',
        '~~~html\n<!--\n~~~', '<a title="<!--\n`">', '    <!--\n    `']) {
        const page = prefix + literal + footer;
        assert.deepEqual(urls(linkTree(page).tree), ['m.md'], page);
      }
      const title = prefix + '[guide](a.md "<!--\ntitle\n")' + footer;
      assert.deepEqual(urls(linkTree(title).tree), ['a.md', 'm.md'], title);
    }
  }
  const code = '<!--\n# h\n` -->\nA `<!--\nb`' + footer;
  assert.deepEqual(urls(linkTree(code).tree), ['m.md']);
});

test('comment boundaries protect header continuations and preserve the physical placeholder line', async () => {
  for (const comment of ['<!--\n# h\n` -->', '<!--\n~~~\n-->']) {
    const page = '# T\n' + comment + '\nOwns: `a\n<!-- b`\nExcludes: none\nRecheck when: rel\n<!-- footer -->\n';
    assert.equal((await headers(documentContext(page))).status, 'pass', page);
  }
  const stub = '<!--\n~~~\n-->\n`<!--\n`\n<!-- Real prose hidden in comment -->\nTODO\n';
  assert.deepEqual((await placeholders(documentContext(stub))).findings.map(f => f.line), [7]);
});

test('earlier comment ticks cannot leak example fences into recovery', () => {
  const heading = '## Rollback / Recovery\n';
  for (const prefix of ['<a title="<!--">Text</a>', '<!-->', '<!--->']) {
    const example = '<!--\n# h\n` -->\nA `<!--`\n' + prefix + '\n- ~~~md\n';
    const fake = example + heading + 'Fake.\n~~~';
    assert.deepEqual(inspectRecoverySection(fake), { hasHeading: false, hasNote: false });
    assert.deepEqual(inspectRecoverySection(fake + '\n' + heading + 'Restore.'), { hasHeading: true, hasNote: true });
    assert.deepEqual(inspectRecoverySection(example + 'example\n~~~\n' + heading + 'Restore.'), { hasHeading: true, hasNote: true });
  }
  const raw = '<!--\n\n` -->\n<pre> `ok`\n- ~~~md\n</pre>\n' + heading + 'Restore.';
  assert.deepEqual(inspectRecoverySection(raw), { hasHeading: true, hasNote: true });
});

test('a multiline tag ending at column one protects comment-like attribute text', async () => {
  const tag = '<a\n  title="<!--"\n>Text</a>';
  assert.equal(markdownBody(tag + '\nTODO').source, tag + '\nTODO');
  assert.equal((await headers(documentContext('Owns: ' + tag + '\nExcludes: none\nRecheck when: rel'))).status, 'pass');
  assert.equal((await placeholders(documentContext(tag + '\nTODO'))).status, 'pass');
  for (const example of ['', '- ~~~md\nexample\n~~~\n']) {
    assert.deepEqual(inspectRecoverySection(tag + '\n' + example + '## Rollback / Recovery\nRestore.'),
      { hasHeading: true, hasNote: true });
  }
});

test('a JSX comment opener inside a string cannot consume later code ticks', () => {
  for (const prefix of ['<Link title="{/*" />', 'Note: {"{/*"}']) {
    const page = prefix + ' `{` [real](real.md) `}` {/* c */}';
    assert.deepEqual(urls(linkTree(page, true).tree), ['real.md'], page);
  }
});

test('repeated comment fences have linear scan budgets across container boundaries', () => {
  for (const n of [200, 400, 800]) {
    for (const prefix of ['', 'a ', '> ']) {
      const input = (prefix + '<!--\n~~~x\n-->\n').repeat(n) + '[real](real.md)';
      const { result, cost, lookupChars } = scanCost(() => urls(linkTree(input).tree));
      assert.deepEqual(result, ['real.md']);
      // The shortest repeated inline example spans 16 characters, so a
      // 256-character window overlaps at most 16 prior-sized examples.
      assert.ok(lookupChars < input.length * 24, prefix + ' scanned ' + lookupChars + ' characters at ' + n);
      assert.ok(cost < input.length * 128, prefix + ' cost ' + cost + ' at ' + n);
    }
  }
});

test('native comment flow respects physical lines, indentation and compact closers', () => {
  for (const eol of ['\n', '\r\n', '\r']) {
    for (const comment of ['<!-->', '<!--->', '<!--' + eol + '~~~' + eol + '-->']) {
      for (const indent of ['', '   ']) {
        const source = indent + comment + eol + '[real](real.md)';
        const tree = parseMarkdown(source, { links: true });
        assert.deepEqual(tree.children.map(n => n.type), ['html', 'paragraph']);
        assert.equal(span(tree.children[0]).end, indent.length + comment.length);
        assert.deepEqual(urls(tree), ['real.md']);
      }
    }
    assert.equal(parseMarkdown('    <!--' + eol + '    -->', { links: true }).children[0].type, 'code');
    assert.equal(parseMarkdown('<!--' + eol + '~~~' + eol + 'text', { links: true }).children.length, 1);
  }
});

test('recovery of comment boundaries grows past incomplete literals without shifting offsets', () => {
  const lead = 'Prefix <!--\n~~~x\n-->\n';
  for (const n of [240, 256, 512, 1024]) {
    const padding = 'a'.repeat(n);
    for (const literal of ['```html\n<!--\n' + padding + '\n```', '`<!--\n' + padding + '`',
      '<pre>\n<!--\n' + padding + '\n</pre>', '<a title="<!--\n' + padding + '">']) {
      const source = lead + literal + '\nPrefix <!--\n~~~x\n-->\n[real](real.md)\n<!-- end -->';
      const { tree } = linkTree(source);
      assert.deepEqual(urls(tree), ['real.md']);
      assert.equal(span([...nodes(tree)].find(node => node.url)).start, source.indexOf('[real]'));
    }
  }
});

test('JavaScript line separators terminate line comments without changing Markdown offsets', () => {
  for (const sep of ['\u2028', '\u2029']) {
    const source = 'export const s = 1 // note' + sep + 'export const t = "[hidden](bad)";\n[real](real.md)';
    const { tree } = linkTree(source, true);
    assert.deepEqual(urls(tree), ['real.md']);
    const real = [...nodes(tree)].find(node => node.url);
    assert.equal(span(real).startLine, 2);
    assert.equal(span(real).start, source.indexOf('[real]'));
  }
});

test('literals after a same-line comment closer cannot hide links or recovery notes', () => {
  for (const comment of ['<!-- ok -->', '<!-->', '<!--->', '<!--\n~~~\n-->', '<!--\n# h\n` -->']) {
    for (const literal of ['`<!--`', '[guide](a.md "<!--")', '<a title="<!--">Text</a>']) {
      const prefix = comment + ' ' + literal + '\n';
      const expected = literal.startsWith('[') ? ['a.md', 'm.md'] : ['m.md'];
      assert.deepEqual(urls(linkTree(prefix + '[x](m.md)\n<!-- end -->').tree), expected, prefix);
      const recovery = prefix + '## Rollback / Recovery\nRestore.\n<!-- end -->';
      assert.deepEqual(inspectRecoverySection(recovery), { hasHeading: true, hasNote: true }, prefix);
    }
  }
});

test('Unicode separators inside JavaScript strings remain part of their literal', () => {
  for (const sep of ['\u2028', '\u2029']) {
    for (const quote of ['"', "'"]) {
      const value = quote + 'x' + sep + '[hidden](hidden.md)' + quote;
      for (const code of ['export const s = ' + value + ';', 'Note: {' + value + '}']) {
        const source = code + '\n[real](real.md)';
        assert.deepEqual(urls(linkTree(source, true).tree), ['real.md'], code);
      }
    }
  }
});

test('discarding tentative frontmatter resets the comment closer search', () => {
  const prefix = '---\nA title\n---\n';
  const body = '[link](a "<!--")\nOriginal text.\n\n';
  assert.equal(markdownBody(prefix + '<!-- ok --> ' + body + '<!-- end -->').source, prefix + body);
});

test('link titles cannot interrupt real fenced blocks', () => {
  const page = '~~~md\n[a](b.md "\n~~~\nParagraph text\n~~~md\n[fake](broken.md)\n~~~\n")\n`<!--`';
  assert.deepEqual(urls(linkTree(page).tree), []);
});

test('recovery literal lookup never exposes comments inside earlier examples', () => {
  for (const n of [1, 64, 128, 256]) {
    const lead = '~~~\n<!--\n~~~\n`<!--`\n'.repeat(n);
    const fake = lead + '- ~~~md\n## Rollback / Recovery\nFake.\n~~~';
    const { result, lookupChars } = scanCost(() => inspectRecoverySection(fake));
    assert.deepEqual(result, { hasHeading: false, hasNote: false });
    assert.ok(lookupChars < fake.length * 8);
    assert.deepEqual(inspectRecoverySection(fake + '\n## Rollback / Recovery\nRestore.'), { hasHeading: true, hasNote: true });
  }
});

test('comment projection protects later titles and attributes without fences or ticks', () => {
  for (const [body, expected] of [
    ['<a title="\n-->\n[c](d.md "> <!--")\n[real](real.md)', ['d.md', 'real.md']],
    ['[a](b.md "\n-->\n[c](d.md ") <!--")\n[real](real.md)', ['d.md', 'real.md']],
    ['<a title="\n-->\n[guide](b (<!--))\n">\n[real](m.md)', ['b', 'm.md']],
  ]) {
    const page = 'Prefix <!--\n\n' + body + '\n<!-- end -->';
    assert.deepEqual(urls(linkTree(page).tree), expected, page);
    const note = page.replace('[real]', '## Rollback / Recovery\n[real]');
    assert.deepEqual(inspectRecoverySection(note), { hasHeading: true, hasNote: true }, page);
  }
});

test('multiline tag lookup uses projected text and handles consecutive column-one closers', () => {
  for (const prefix of ['> <!--\n~~~\n-->', 'a <!--\n~~~\n--> foo', '<a\n  title="foo"\n>bar']) {
    const page = prefix + (prefix.endsWith('bar') ? '' : '\n') +
      '<a\n  title="<!--"\n>baz</a>\n## Rollback / Recovery\n[real](real.md)\n<!-- end -->';
    assert.deepEqual(urls(linkTree(page).tree), ['real.md'], page);
    assert.deepEqual(inspectRecoverySection(page), { hasHeading: true, hasNote: true }, page);
  }
  const tags = '<a\n  title="foo"\n>bar<a\n  title="<!--"\n>baz</a>\n[real](real.md)\n<!-- end -->';
  assert.deepEqual(urls(linkTree(tags).tree), ['real.md']);
});

test('restarting comment lookup preserves lists and complete multiline code spans', () => {
  const list = '10. a <!--\n    ~~~\n    -->\n\n    b <!--\n    ~~~\n    -->\n    A `<!--`\n    [real](real.md)\n    <!-- end -->';
  assert.deepEqual(urls(linkTree(list).tree), ['real.md']);
  for (const n of [220, 480, 990]) {
    const page = 'Prefix <!--\n~~~\n-->\n``\n' + 'a'.repeat(n) +
      '\n<!--\n~~~\n--> x\n[fake](broken.md)\n' + 'a'.repeat(50) + '\n``';
    assert.deepEqual(urls(linkTree(page).tree), [], n);
    assert.deepEqual(inspectRecoverySection(page), { hasHeading: false, hasNote: false });
  }
});

test('JSX comments can contain code ticks but cannot start inside a quoted attribute', async () => {
  const ctx = documentContext('# {/* ` */} `<!--`\nReal substantive content!\n<!-- end -->\nTODO');
  ctx.allTrackedFiles = ['guide.mdx'];
  ctx.inspectFile = () => ({ kind: 'file' });
  assert.equal((await placeholders(ctx)).status, 'pass');
  const page = '<Link title="{/*" /> [ok](ok.md "{ /*") [real](real.md) {/* c */}';
  assert.deepEqual(urls(linkTree(page, true).tree), ['ok.md', 'real.md']);
  for (const n of [200, 400, 800]) {
    const text = 'x {/* *a* `c` */}\n'.repeat(n);
    const { result, shifted } = scanCost(() => markdownBody(text, { jsx: true }));
    assert.equal(result.source, 'x \n'.repeat(n));
    assert.ok(shifted <= 32, 'splice cost ' + shifted + ' at ' + n);
  }
});

test('failed module scans cannot propagate a delimiter underflow to a deeper statement', () => {
  const alone = 'export (\\`\n` <A ) title="x\\" \' " > + `[fake](bad.md)`;\n[real](real.md)';
  const prior = 'export \\`\n';
  const withPrior = prior + alone;
  const root = { type: 'root', children: [] };
  assert.equal(maskJsx(withPrior, root).slice(prior.length), maskJsx(alone, root));
  for (const source of [alone, withPrior]) assert.deepEqual(urls(linkTree(source, true).tree), ['real.md']);
});

test('comment jumps and decreasing expression depths share failed JavaScript tails', () => {
  function check(source) {
    const { result, cost } = scanCost(() => maskJsx(source, { type: 'root', children: [] }));
    assert.equal(result.length, source.length);
    assert.ok(cost < source.length * 4, source.slice(0, 12) + ' cost ' + cost + ' for ' + source.length);
  }
  for (const n of [1000, 2000, 4000]) {
    check('{//'.repeat(n) + '\n' + 'x'.repeat(n));
    check('export \\/*\n'.repeat(n) + '*/' + ' + \n'.repeat(n) + '/*');
    check('{\\/*'.repeat(n) + '*/');
  }
  for (const m of [100, 200, 400]) {
    const chain = item => Array.from({ length: m }, (_, i) => item(i)).join('');
    const tail = '"' + 'x'.repeat(m * m);
    check(chain(i => '{' + '('.repeat(m - i) + '\\"') + tail);
    check(chain(i => 'export ' + '('.repeat(m - i) + '\\`\n') + '`' + ' + \n'.repeat(m * m) + '/*');
    check(chain(i => '{' + '<A '.repeat(i + 1) + '\\"') + tail);
  }
});

test('a failed JavaScript quote cannot rule out a JSX attribute at the same offset', () => {
  const prior = 'export [ \\`\n';
  const alone = 'export const x = <A flag={\\`\n`} title="x\\" /> + \'[fake](bad.md)\';\n[real](real.md)';
  const root = { type: 'root', children: [] };
  assert.equal(maskJsx(prior + alone, root).slice(prior.length), maskJsx(alone, root));
  for (const source of [alone, prior + alone]) assert.deepEqual(urls(linkTree(source, true).tree), ['real.md']);
});

test('triple-backtick inline literals do not split a recovery prose segment', () => {
  for (const prefix of ['', 'a < b\n', '- ']) {
    const fake = prefix + '```<!--```\n- ~~~md\n## Rollback / Recovery\nFake.\n~~~';
    assert.deepEqual(inspectRecoverySection(fake), { hasHeading: false, hasNote: false });
    assert.deepEqual(inspectRecoverySection(fake + '\n## Rollback / Recovery\nRestore.'), { hasHeading: true, hasNote: true });
  }
});

test('recovery keeps inline literals after opaque regions and across indented fence text', () => {
  for (const lead of ['<!--\n\n--> `<!--`', '<pre>\n\n</pre> `<!--`', '`<!--\n    ~~~`',
    '<a title="<!--\n    ~~~">x</a>', '`<!--\n\t~~~`']) {
    const fake = lead + '\n- ~~~md\n## Rollback / Recovery\nFake.\n~~~';
    assert.deepEqual(inspectRecoverySection(fake), { hasHeading: false, hasNote: false }, lead);
  }
  const real = '<!--\n\n--> <pre>\n- ~~~md\n</pre>\n## Rollback / Recovery\nRestore.';
  assert.deepEqual(inspectRecoverySection(real), { hasHeading: true, hasNote: true });
});

test('complete literals and comparisons bound comment lookahead', () => {
  for (const [prefix, n] of [['`a`', 400], ['<x>', 200], ['[a](b)', 200], ['a < b', 256]]) {
    const source = (prefix + ' <!--\n' + (prefix === 'a < b' ? '~~~x' : '~~~') + '\n-->\n').repeat(n) + '[real](real.md)';
    const { result, lookupChars } = scanCost(() => urls(linkTree(source).tree));
    assert.equal(result.at(-1), 'real.md');
    assert.equal(result.length, prefix === '[a](b)' ? n + 1 : 1);
    assert.ok(lookupChars < source.length * 24, prefix + ' looked up ' + lookupChars + ' characters');
  }
});

test('raw tag lookalikes in quoted code never consume subsequent prose', () => {
  for (const tag of ['pre', 'script', 'style']) {
    for (const lead of ['> ~~~\n> <' + tag + '\n>\n> ~~~', '>     <' + tag + '\n>', '> `<' + tag + '\n>`']) {
      assert.deepEqual(urls(linkTree(lead + '\n[real](real.md)').tree), ['real.md'], lead);
      assert.deepEqual(inspectRecoverySection(lead + '\n## Rollback / Recovery\nRestore.'),
        { hasHeading: true, hasNote: true }, lead);
    }
  }
});

test('cached JavaScript suffixes do not invalidate closed inner expressions', () => {
  const page = '{ (" { <Link title={ \\" " + ">" } href={"missing.md"} />';
  assert.equal(linkTree(page, true).tags.find(tag => tag.key === 'href')?.raw, 'missing.md');
  assert.deepEqual(urls(linkTree('{ (" { { \\" " + "[fake](bad.md)" }', true).tree), []);
});

test('failed nested statements leave independent module lines visible to the JSX masker', () => {
  for (const source of ['export (\nexport const s = "[fake](bad.md)";\n/*',
    'export (\nexport const s = "[fake](bad.md)";\n"unclosed',
    'export <A +\nexport const a = title="x\\"" + "[fake](bad.md)";']) {
    assert.deepEqual(urls(linkTree(source, true).tree), [], source);
  }
});

test('tag-independent suffixes keep linear scan costs after angle brackets and attributes', () => {
  for (const m of [128, 256, 400]) {
    const chain = item => Array.from({ length: m }, (_, i) => item(i)).join('');
    const tail = 'x'.repeat(m * m);
    for (const source of [
      chain(i => '{' + '<A '.repeat(i + 1) + '//') + '\n' + tail + '>',
      chain(i => 'export ' + '('.repeat(m - i) + '\\`\n') + '`' + ' + \n'.repeat(m * m) + ' a="x" /*',
      chain(i => '{' + '<A '.repeat(i + 1) + '\\"') + '" > ' + tail,
    ]) {
      const { cost } = scanCost(() => maskJsx(source, { type: 'root', children: [] }));
      assert.ok(cost < source.length * 4, 'cost ' + cost + ' for ' + source.length);
    }
  }
});

test('unmatched prose delimiters and JSX backslashes do not hide real comments', async () => {
  for (const lead of ["'90s", '5"', '`` foo', '<Link title="C:\\" />']) {
    const ctx = documentContext('# ' + lead + ' {/* ` */} `<!--`\nReal substantive content!\n<!-- end -->\nTODO');
    ctx.allTrackedFiles = ['guide.mdx'];
    ctx.inspectFile = () => ({ kind: 'file' });
    assert.equal((await placeholders(ctx)).status, 'pass', lead);
  }
  for (const [prefix, n] of [["x '90s", 400], ['5" x', 256]]) {
    const source = (prefix + ' {/* *a* `c` */}\n').repeat(n);
    const { shifted } = scanCost(() => markdownBody(source, { jsx: true }));
    assert.ok(shifted <= 32, 'shifted ' + shifted + ' entries');
  }
});

test('decoded newlines in a link title are not physical blank lines', () => {
  assert.deepEqual(urls(linkTree('[a](b.md "foo&#10;&#10;bar")').tree), ['b.md']);
});

test('MDX prose retains GFM autolinks with and without email candidates', () => {
  for (const [source, url] of [['x@example.org', 'mailto:x@example.org'], ['www.example.org', 'http://www.example.org'],
    ['https://example.org', 'https://example.org']]) {
    assert.deepEqual(urls(markdownBody(source + ' {/* ` */}', { jsx: true }).tree), [url]);
  }
});

test('module-like JSX props preserve the enclosing tag and its following attributes', () => {
  for (const prop of ['export', 'import', 'import = "foo"', 'export title="hello"', 'export {...p}']) {
    const page = '<Link\n  ' + prop + '\n  href={"real.md"} />';
    const href = linkTree(page, true).tags.find(tag => tag.key === 'href');
    assert.equal(href?.raw, 'real.md', prop);
    assert.equal(href.line, 3);
  }
});

test('genuine quote markers never close tag-like prose', async () => {
  const page = '> Owns: a <b\n> Excludes: none\n> Recheck when: rel';
  assert.equal((await headers(documentContext(page))).status, 'pass');
  for (const prefix of ['', 'Prose\n']) {
    const lead = prefix + '> <pre\n>\n';
    assert.deepEqual(urls(linkTree(lead + '[real](real.md)').tree), ['real.md']);
    assert.deepEqual(inspectRecoverySection(lead + '## Rollback / Recovery\nRestore.'), { hasHeading: true, hasNote: true });
  }
});

test('completed blocks and brackets cannot extend comment lookahead', () => {
  const fence = '```\ncode\n```\n';
  const page = 'Prefix <!--\n~~~\n-->\n' + fence + 'a <!--\n~~~\n-->\n    [indented](fake.md)\n`x`';
  assert.deepEqual(urls(linkTree(page).tree), []);
  for (const prefix of ['- [x]', fence + 'a', '[a][b]', 'x<y', '[x]']) {
    const source = (prefix + ' <!--\n~~~\n-->\n').repeat(prefix === '[x]' ? 160 : 400) + '[real](real.md)\n\n[b]: b.md';
    const { result, lookupChars } = scanCost(() => urls(linkTree(source).tree));
    assert.equal(result.at(-1), 'real.md', prefix);
    assert.ok(lookupChars < source.length * 24, prefix + ' scanned ' + lookupChars);
  }
});

test('tagged module continuations reuse failed suffixes at depth zero', () => {
  for (const prefix of ['export a<b +\n', 'export <A =\n', 'import <A =\n']) {
    const source = prefix.repeat(2000) + '/*';
    const { cost } = scanCost(() => maskJsx(source, { type: 'root', children: [] }));
    assert.ok(cost < source.length * 4, prefix + ' cost ' + cost);
  }
});

test('prose quotes leave JSX comments visible and quoted attributes can span lines', async () => {
  for (const text of ['He said "hello {/* ` */} world"', "'90s {/* ` */} don't", '5" {/* ` */} <Link title="b" />']) {
    const ctx = documentContext('# ' + text + ' `<!--`\nReal substantive content!\n<!-- end -->\nTODO');
    ctx.allTrackedFiles = ['guide.mdx'];
    ctx.inspectFile = () => ({ kind: 'file' });
    assert.equal((await placeholders(ctx)).status, 'pass', text);
  }
  const source = 'She said "hello {/* *a* `c` */} world"\n'.repeat(400);
  assert.ok(scanCost(() => markdownBody(source, { jsx: true })).shifted <= 32);
  const page = '<Link title="a\n{/*" /> [ok](ok.md "{/*") [real](real.md) {/* c */}';
  assert.deepEqual(urls(linkTree(page, true).tree), ['ok.md', 'real.md']);
});

test('recovery section rejects empty task-list and nested marker scaffolding', () => {
  for (const empty of [
    '## Rollback / Recovery\n- [ ]\n  - <!-- describe recovery -->\n',
    '## Rollback / Recovery\n- [ ]\n  - [x]\n  1. \n  > \n',
    '## Rollback / Recovery\n- [ ]\n  ### Subheading only\n',
    '## Rollback / Recovery\n- [ ] <!-- todo -->\n  ---\n',
  ]) {
    assert.deepEqual(inspectRecoverySection(empty), { hasHeading: true, hasNote: false }, empty);
  }
  for (const real of [
    '## Rollback / Recovery\n- [ ]\n  - Revert migration\n',
    '## Rollback / Recovery\n- -1 exit code triggers rollback\n',
    '## Rollback / Recovery\n\\### Restore the snapshot.\n',
  ]) {
    assert.deepEqual(inspectRecoverySection(real), { hasHeading: true, hasNote: true }, real);
  }
});

test('deleted image-reference definitions are detected before any opening bracket', () => {
  const prev = new Map([['logo', { line: 5, endLine: 5, raw: 'logo.png', url: 'logo.png' }]]);
  for (const src of [
    '![logo]\n\nSee [other](other.md)\n',
    '![logo][]\n\nSee [other](other.md)\n',
    '![logo]\n\n[other]: other.md\n',
    '![alt][logo]\n',
    '![alt\nmore][logo]\n',
  ]) {
    const [{ type, identifier, position }] = linkTree(src, false, prev).unresolved;
    assert.equal(type, 'imageReference', src);
    assert.equal(identifier, 'logo', src);
    assert.equal(position.start.line, 1, src);
    assert.equal(position.start.column, 1, src);
  }
});
