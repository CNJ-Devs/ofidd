import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ofidd-ci-'));
after(() => fs.rmSync(temp, { recursive: true, force: true }));
const seed = path.join(temp, 'seed');
const core = 'skills/ofidd';
const templates = core + '/assets/templates';
const refDoc = core + '/references/ref.md';
const harness = core + '/harness/setup.md';
const rules = '.ofidd/rules.md';
const header = 'Owns: scope\nExcludes: other\nRecheck when: changes\n';
const skill = (name, description = 'Example') => `---\nname: ${name}\ndescription: ${description}\n---\n`;
const labels = ['type:bug', 'status:open'].map(name => ({ name, color: 'ac12FF', description: 'Test' }));
const issue = { name: 'Bug', description: 'Report', labels: labels.map(l => l.name) };
const canonical = { ...issue, id: 'bug', titlePrefix: 'Bug', fields: [{}] };
const rendered = { ...issue, body: [{}] };
const jsonFile = templates + '/issue-templates/bug.json';
const yamlFile = '.github/ISSUE_TEMPLATE/bug.yml';
const labelFile = templates + '/labels.yml';
const workflowFile = '.github/workflows/verify.yml';
const configFile = '.trust-gates/config.json';
const ref = 'a'.repeat(40);
const gate = { id: 'L0:test', command: 'true', budgetMs: 10, allowSkipped: false };
const config = {
  $schema: `https://raw.githubusercontent.com/CNJ-Devs/trust-gates/${ref}/skills/trust-gates/assets/templates/trust-gates.schema.json`,
  version: 2, ref, receiptPath: 'out/receipt.json', rulesFile: rules, gates: [gate],
};
const url = `https://github.com/CNJ-Devs/trust-gates/archive/${ref}.tar.gz`;
const pinned = `npx --yes --package=${url} -- trust-gates-run --repo .`;
const workflow = run => ({ jobs: { verify: { steps: [{ run }] } } });

function write(dir, files) {
  for (const [name, value] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (value === null) fs.rmSync(file, { recursive: true });
    else fs.writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  }
}

write(seed, {
  'assets/icon.svg': '<svg/>', 'README.md': '[icon](assets/icon.svg?x#y)\n',
  [rules]: '[read](../README.md)', [templates + '/doc-header.md']: header,
  [refDoc]: header + '[template](../assets/templates/doc-header.md)',
  [harness]: header + '[ref](../references/ref.md)',
  [core + '/playbooks/write.md']: '[setup](../harness/setup.md)',
  [core + '/SKILL.md']: skill('ofidd'), 'skills/ofidd-extra/SKILL.md': skill('ofidd-extra'),
  [labelFile]: labels, [jsonFile]: canonical, [yamlFile]: rendered,
  '.trust-gates/.gitignore': '# managed\n*.local.*\nruntime/\n', [configFile]: config,
  [workflowFile]: workflow(pinned),
});
execFileSync('git', ['init', '-q'], { cwd: seed });
execFileSync('git', ['add', '-f', '.'], { cwd: seed });
for (const name of ['scripts/verify-svg-and-markdown.py', 'scripts/verify-yaml-and-skills.rb', 'scripts/lib']) {
  fs.cpSync(path.join(root, name), path.join(seed, name), { recursive: true });
}
fs.mkdirSync(path.join(seed, core, 'scripts'));
fs.symlinkSync(path.join(root, core, 'scripts/utils'), path.join(seed, core, 'scripts/utils'), 'dir');

function check(command, script, summary) {
  return (name, changes, failure, setup) => test(name, async () => {
    const cwd = fs.mkdtempSync(path.join(temp, 'repo-'));
    fs.cpSync(seed, cwd, { recursive: true });
    write(cwd, changes);
    setup?.(cwd);
    const result = run(command, [script], { cwd });
    if (!failure) assert.match((await result).stdout, summary);
    else await assert.rejects(result, error => {
      assert.equal(error.code, 1, error.message);
      assert.match(error.stdout + error.stderr, failure);
      return true;
    });
  });
}

describe('SVG and Markdown', { concurrency: 3 }, () => {
  const md = check('python3', 'scripts/verify-svg-and-markdown.py',
    /^svgs=1 md_files=\d+ broken_refs=0 unbalanced_fences=0 ref_files=1 harness_files=1 bad_headers=0 dag_violations=0\n$/);
  md('baseline', {});
  md('malformed SVG', { 'assets/icon.svg': '<svg>' }, /ParseError/);
  md('missing SVGs', { 'assets/icon.svg': null, 'README.md': '' }, /svgs=0/);
  md('invalid UTF-8 Markdown', { 'new.md': Buffer.from([0xff]) }, /ERR_ENCODING_INVALID_ENCODED_DATA/);
  md('external and protocol-relative URI schemes', {
    'new.md': '[site](HTTPS://example.com/docs) <tel:123> <a href="HTTPS&#58;//example.com">x</a> [proto](//example.com/docs)',
  });
  md('encoded and root-relative local destinations match doc-links normalization', {
    'new.md': '[pct](README%2Emd) <a href="README&#46;md">ent</a> [root](/README.md) [pct-root](%2FREADME.md)',
  });
  md('percent-encoded OS-absolute path cannot escape to host root', {}, /BROKEN:/, cwd => {
    fs.writeFileSync(path.join(cwd, 'new.md'), `[abs](${encodeURIComponent(path.join(cwd, 'README.md'))})\n`);
  });
  md('decoded HTML non-breaking space is preserved instead of trimmed', {
    'new.md': '<a href="&nbsp;README.md">x</a>',
  }, /BROKEN:.*&nbsp;README\.md/);
  md('trailing space or trailing slash on regular file reports broken', {
    'new.md': '[sp](<README.md >) [dir](README.md/)',
  }, /broken_refs=2 /);
  md('percent-encoded null byte reports broken instead of crashing', {
    'new.md': '[bad](README%00.md)',
  }, /BROKEN:.*README%00\.md/);
  md('single-letter drive stays local', { 'new.md': '[x](C:/missing.md)' }, /BROKEN:.*C:/);
  md('incomplete Markdown batch', { 'scripts/lib/verify-markdown.mjs':
    'console.log(JSON.stringify({ documents: [], badHeaders: [] }));' }, /Markdown batch size mismatch/);
  md('untracked Markdown with nested destination', { 'new.md': '[x](missing(a).md)' }, /BROKEN:.*missing\(a\)/);
  md('tracked Markdown with image, definition and HTML attributes', {
    'README.md': '![x](bad.png)\n\n> [d]: <bad.md>\n\n<a href="missing"><img src=absent>',
  }, /broken_refs=4 /);
  md('thematic breaks do not hide links', { 'new.md': '---\n\n[x](missing.md)\n\n---\n' }, /BROKEN:.*missing.md/);
  md('thematic breaks do not hide fences', { 'new.md': '---\n~~~\nfoo\n---\n' }, /UNBALANCED: new.md/);
  md('thematic breaks with valid content', { 'new.md': '---\n\n[x](README.md)\n\n---\n' });
  md('existing path outside repository', { 'new.md': '[x](../)' }, /BROKEN:/);
  md('rules target exists but is untracked', { [rules]: '[new](../new.md)', 'new.md': '' }, /BROKEN:.*new.md/);
  md('untracked rules entrypoint', {}, /safe tracked Markdown/, cwd =>
    execFileSync('git', ['rm', '--cached', rules], { cwd }));
  md('symlink rules entrypoint', { [rules]: null }, /unsafe repository rules/, cwd =>
    fs.symlinkSync('../README.md', path.join(cwd, rules)));
  md('leaving a blockquote ends its example', { 'new.md': '> ~~~\n> [bad](no)\nprose' });
  md('leaving just the nested quote ends its example', { 'new.md': '> > ~~~\n> > code\n> prose' });
  md('closed quoted list fence before prose', { 'new.md': '> - Note\n>   ~~~\n>   body\n>   ~~~\n> prose\n' });
  md('links after quoted examples remain visible', { 'new.md': '> ~~~\n> code\n[x](no)' }, /BROKEN:/);
  md('symlink escape', { 'new.md': '[x](out)' }, /BROKEN:/, cwd =>
    fs.symlinkSync('..', path.join(cwd, 'out')));
  md('symlink Markdown excluded', { 'example.txt': '[x](no)' }, undefined, cwd =>
    fs.symlinkSync('example.txt', path.join(cwd, 'linked.md')));
  md('quoted and longer fences, invalid info string, inline literals and external links', {
    'new.md': ['> > ~~~js', '> > [bad](no)', '> > ~~~~', '', '````', '```', '<img src="no">', '````',
      '```bad`info', '', '`[bad](no)`', '[a](#top) [b](?q) [c](https://example.org) [d](mailto:a@b.co) [e](data:,x)'].join('\n'),
  });
  for (const [name, text] of Object.entries({
    bare: '```', short: '~~~~\n~~~', wrong: '~~~\n```', quote: '> > ~~~\n> > code\n',
    deeper: '> ~~~\n> > ~~~', indented: '~~~\n    ~~~', trailing: '```\n```text\n',
    emptyQuote: '> ~~~\n> body\n> ', emptyNestedQuote: '> > ~~~\n> > code\n> >',
    quotedList: '> - Note\n>   ~~~\n>   body\n> prose\n', nextItem: '> - ```\n>   code\n> - next\n',
  })) md('unclosed fence ' + name, { 'new.md': text }, /UNBALANCED: new.md/);
  md('reference to playbook', { [refDoc]: header + '[x](../playbooks/write.md)' }, /DAG_VIOLATION:/);
  md('cross-skill link', { [core + '/SKILL.md']: '[x](../ofidd-extra/SKILL.md)' }, /DAG_VIOLATION:/);
  md('outgoing template link', { [templates + '/extra.md']: '[x](doc-header.md)' }, /DAG_VIOLATION:/);
  md('harness to playbook', { [harness]: header + '[x](../playbooks/write.md)' }, /DAG_VIOLATION:/);
  md('playbook to skill entrypoint', { [core + '/playbooks/write.md']: '[x](../SKILL.md)' }, /DAG_VIOLATION:/);
  md('exact header prefix in both layers', { [refDoc]: '<!--x-->' + header, [harness]: header.replace(': ', ':') }, /bad_headers=2 /);
});

describe('YAML, skills and pins', { concurrency: 3 }, () => {
  const yaml = check('ruby', 'scripts/verify-yaml-and-skills.rb', /yaml_files=3 .*trust_gates=1/);
  yaml('baseline', {});
  yaml('additional malformed YAML', { '.github/workflows/bad.yml': 'bad: [' }, /SyntaxError/);
  yaml('skill directory', { 'skills/other/SKILL.md': skill('other') }, /invalid skill directory/);
  yaml('frontmatter name', { [core + '/SKILL.md']: skill('other') }, /!= dir/);
  yaml('empty description', { [core + '/SKILL.md']: skill('ofidd', '""') }, /missing description/);
  yaml('oversize description', { [core + '/SKILL.md']: skill('ofidd', 'x'.repeat(1025)) }, /exceeds 1024/);
  for (const [key, value] of Object.entries({ name: 'kind:x', color: 'abc', description: 'x'.repeat(101) })) {
    yaml('label ' + key, { [labelFile]: [{ ...labels[0], [key]: value }] }, new RegExp('Invalid label ' + key));
  }
  yaml('duplicate labels', { [labelFile]: [...labels, labels[0]] }, /Duplicate label/);
  for (const [file, doc, key] of [[jsonFile, canonical, 'fields'], [yamlFile, rendered, 'body']]) {
    yaml(file + ' unknown label', { [file]: { ...doc, labels: ['type:bug', 'status:no'] } }, /unknown label/);
    yaml(file + ' duplicate type', { [file]: { ...doc, labels: ['type:bug', 'type:bug'] } }, /exactly 1 type/);
    yaml(file + ' empty list', { [file]: { ...doc, [key]: [] } }, new RegExp('missing ' + key));
  }
  yaml('template id', { [jsonFile]: { ...canonical, id: 'other' } }, /id mismatch/);
  yaml('legacy config', { 'trust-gates.json': '{}' }, /Legacy/);
  yaml('CRLF ignore', { '.trust-gates/.gitignore': '*.local.*\r\nruntime/\r\n' }, /LF line endings/);
  yaml('extra ignore', { '.trust-gates/.gitignore': '*.local.*\nruntime/\nextra\n' }, /Unexpected/);
  const cfg = (name, updates, error, setup) => yaml(name, { [configFile]: { ...config, ...updates } }, error, setup);
  cfg('nullable receipt path', { receiptPath: null });
  cfg('version', { version: 1 }, /version: must equal 2/);
  yaml('floating-point version', { [configFile]: JSON.stringify(config).replace('"version":2', '"version":2.0') }, /version must be an integer/);
  yaml('floating-point budget', { [configFile]: JSON.stringify(config).replace('"budgetMs":10', '"budgetMs":10.0') }, /budgetMs must be an integer/);
  cfg('moving ref', { ref: 'main' }, /ref: must match/);
  cfg('invalid tag', { ref: 'v1.2.3-01' }, /ref: must match/);
  cfg('schema mismatch', { $schema: config.$schema.replace(ref, 'main') }, /\$schema ref/);
  cfg('schema query', { $schema: config.$schema + '?x' }, /canonical https/);
  cfg('receipt directory', { receiptPath: 'results/..' }, /receiptPath/);
  cfg('escaping rules', { rulesFile: '../rules.md' }, /rulesFile: must not/);
  cfg('symlink rules', { rulesFile: 'link.md' }, /non-symlink file/, cwd =>
    fs.symlinkSync(rules, path.join(cwd, 'link.md')));
  cfg('symlink directory', { rulesFile: 'dir/rules.md' }, /symlink segment/, cwd =>
    fs.symlinkSync('.ofidd', path.join(cwd, 'dir')));
  cfg('unknown key', { extra: 1 }, /extra: unexpected property/);
  cfg('empty gates', { gates: [] }, /gates: must have at least/);
  cfg('duplicate id', { gates: [gate, gate] }, /duplicate gate id/);
  for (const [key, value] of Object.entries({ extra: 1, id: ' ', command: 'bad\0cmd', budgetMs: 0, allowSkipped: 1 })) {
    cfg('gate ' + key, { gates: [{ ...gate, [key]: value }] }, new RegExp('gates\\[0\\]\\.' + key));
  }
  const wf = (name, script, error) => yaml(name, { [workflowFile]: workflow(script) }, error);
  wf('unpinned package', pinned.replace(url, 'CNJ-Devs/trust-gates'), /unpinned-or-unsupported/);
  wf('mismatched archive alongside valid command', pinned + '; echo ' + url.replace(ref, 'main'), /trust-gates ref/);
  for (const flag of ['-c', '--call', '--call=whoami']) {
    wf('reject ' + flag, pinned.replace(' -- ', ' ' + flag + ' -- '), /must run/);
  }
  wf('operator inside quoted word', 'echo "ok && ' + pinned + '"', /unpinned-or-unsupported/);
  wf('comment marker inside word', pinned + ' #x\necho x#CNJ-Devs/trust-gates', /unpinned-or-unsupported/);
  wf('echoed invocation', 'echo ' + pinned, /must run/);
  wf('comment only', '# ' + pinned, /must invoke/);
  wf('split commands', pinned.replace(' -- ', ' ; '), /must run/);
  wf('unterminated quote', pinned + "\necho 'oops", /Unterminated quote or escape/);
  wf('trailing escape', pinned + '\necho \\', /Unterminated quote or escape/);
  wf('embedded newline in package', pinned.replace(url, '"' + url + '\nmore"'), /unpinned-or-unsupported/);
  wf('quoted heredoc', "cat <<'TEXT'\nIt's ready.\nTEXT\n" + pinned);
  wf('hyphenated and escaped heredoc delimiters',
    "cat <<'END-OF-TEXT' <<-\\EOF <<E'O'F\nIt's ready.\nEND-OF-TEXT\n\t\"quote\n\tEOF\n'body\nEOF\n" + pinned);
  wf('multiple POSIX tab-stripped heredocs', 'cat<<-A <<- "B"\n\t"\n\tA\n\t\'\n\tB\n' + pinned);
  wf('heredoc text cannot supply the runner', 'cat <<TEXT\n' + pinned + '\nTEXT\n', /must invoke|must run/);
  wf('hyphenated heredoc cannot supply the runner', "cat <<'END-OF-TEXT'\n" + pinned + "\nEND-OF-TEXT\n", /must invoke|must run/);
  wf('escaped heredoc cannot supply the runner', 'cat <<\\EOF\n' + pinned + '\nEOF\n', /must invoke|must run/);
  wf('non-POSIX tilde heredoc stays literal delimiter',
    'cat <<~EOF\nhello\n~EOF\n' + pinned.replace(ref, 'main') + '\n  EOF\n' + pinned, /trust-gates ref/);
  wf('arithmetic shift is not a heredoc', 'echo $((1 << 3 ))\n(( 1 << 3 ))\necho ${x:-<<true }\n' + pinned);
  wf('arithmetic command does not swallow unpinned runner',
    '(( 1 << true ))\n' + pinned.replace(ref, 'main') + '\ntrue\n' + pinned, /trust-gates ref/);
  wf('parameter expansion does not swallow unpinned runner',
    'echo ${x:-<<true }\n' + pinned.replace(ref, 'main') + '\ntrue\n' + pinned, /trust-gates ref/);
  wf('reject multiline heredoc delimiter', "cat <<'A\nB'\nhi\nA\nB\n" + pinned, /Invalid heredoc delimiter/);
  wf('reject ANSI-C heredoc delimiter', "cat <<$'EOF'\nhi\n$EOF\n" + pinned + '\nEOF', /Unsupported ANSI-C/);
  wf('reject backslash-continued ANSI-C heredoc delimiter', "cat <<$\\\n'END'\nEND\n" + pinned.replace(ref, 'main') + '\n$END\n' + pinned, /Unsupported ANSI-C/);
  wf('reject backslash-continued locale heredoc delimiter', 'cat <<$\\\n"END"\nEND\n' + pinned.replace(ref, 'main') + '\n$END\n' + pinned, /Unsupported ANSI-C/);
  wf('reject comment as heredoc delimiter', 'cat << #EOF\n' + pinned, /Invalid heredoc delimiter/);
  wf('reject split arithmetic close', 'echo $(( 1 ) )\n' + pinned, /Unterminated arithmetic/);
  wf('unterminated arithmetic expansion', 'echo $((1 << 3 )\n' + pinned, /Unterminated arithmetic/);
  wf('empty quoted heredoc delimiter', "cat <<''\nhi\n\n" + pinned);
  wf('unterminated heredoc', pinned + '\ncat <<TEXT\nmissing delimiter', /Unterminated heredoc/);
  wf('unterminated hyphenated heredoc', pinned + "\ncat <<'END-OF-TEXT'\nmissing", /Unterminated heredoc/);
  wf('quoted heredoc marker is literal', 'echo "cat <<TEXT"\n' + pinned);
  wf('heredoc does not hide a mismatched pin', 'cat <<X\nok\nX\n' + pinned + '\necho ' + url.replace(ref, 'main'), /trust-gates ref/);
  wf('unquoted heredoc command substitution is rejected',
    'cat <<END\n$(' + pinned.replace(ref, 'main') + ')\nEND\n' + pinned, /Unsupported expansion in unquoted heredoc/);
  wf('unquoted heredoc backtick and parameter expansion are rejected',
    'cat <<END\n`echo hi`\nEND\n' + pinned, /Unsupported expansion in unquoted heredoc/);
  wf('unquoted heredoc parameter expansion is rejected',
    'cat <<END\n${x:-' + pinned.replace(ref, 'main') + '}\nEND\n' + pinned, /Unsupported expansion in unquoted heredoc/);
  wf('unquoted heredoc legacy arithmetic expansion is rejected',
    'cat <<END\n$[a[\\$(' + pinned.replace(ref, 'main') + ')]]\nEND\n' + pinned, /Unsupported expansion in unquoted heredoc/);
  wf('unquoted heredoc escaped backslash before expansion is rejected',
    'cat <<END\n\\\\$(echo hi)\nEND\n' + pinned, /Unsupported expansion in unquoted heredoc/);
  wf('unquoted heredoc backslash-continued expansion is rejected',
    'cat <<END\n$\\\n(echo hi)\nEND\n' + pinned, /Unsupported expansion in unquoted heredoc/);
  wf('unquoted heredoc backslash-continued terminator fails closed',
    'cat <<END\nE\\\nND\n# $(' + pinned.replace(ref, 'main') + ')\nEND\n' + pinned, /Unsupported backslash-continued heredoc terminator/);
  wf('tab-stripped unquoted heredoc backslash-continued terminator fails closed',
    'cat <<-END\n\\\n\tEND\n' + pinned.replace(ref, 'main') + '\n: <<END\nEND\n' + pinned, /Unsupported backslash-continued heredoc terminator/);
  wf('tab-prefixed <<- heredoc delimiter fails closed',
    "cat <<-'\tEND'\n\t\tEND\n" + pinned + '\n', /Unsupported tab-prefixed <<- heredoc delimiter/);
  wf('CRLF heredoc line does not terminate unquoted heredoc prematurely',
    'cat <<END\nEND\r\n# $(' + pinned.replace(ref, 'main') + ')\nEND\n' + pinned, /Unsupported expansion in unquoted heredoc/);
  wf('CRLF heredoc line does not terminate quoted heredoc prematurely',
    "cat <<'END'\nEND\r\n" + pinned + '\nEND\n', /must invoke|must run/);
  wf('reject CR after heredoc delimiter',
    "cat <<'END'\r\nEND\n" + pinned + '\nEND\r\n', /Invalid heredoc delimiter/);
  wf('reject CRLF backslash continuation inside or around heredoc delimiter',
    ": <<'END'\\\r\nFOO\nEND\r\n" + pinned.replace(ref, 'main') + "; : <<'ENDFOO'\nENDFOO\n" + pinned + '\n', /Invalid heredoc delimiter/);
  wf('reject CRLF backslash continuation before heredoc delimiter',
    ": <<\\\r\n'END'\n\r\n" + pinned.replace(ref, 'main') + "; : <<'END'\nEND\n" + pinned + '\n', /Invalid heredoc delimiter/);
  wf('reject CRLF backslash continuation in double-quoted heredoc delimiter',
    'cat <<"A\\\r\nB"\nAB\n' + pinned + '\n', /Invalid heredoc delimiter/);
  wf('CRLF backslash continuation does not merge later heredoc on next line',
    ": <<'A' \\\r\n<<'B'\nA\n" + pinned.replace(ref, 'main') + "; : <<'B'\nB\n" + pinned + '\n', /trust-gates ref/);
  wf('standalone CR does not start a comment before an unpinned command',
    'echo a\r#; ' + pinned.replace(ref, 'main') + '\n' + pinned + '\n', /trust-gates ref/);
  wf('quoted heredoc permits literal command-substitution text and backslashes',
    "cat <<'END'\n$(" + pinned.replace(ref, 'main') + ")\nE\\\nND\nEND\n" + pinned);
  wf('unquoted heredoc permits escaped dollar and backtick literals',
    'cat <<END\n\\$(literal) \\`literal\\` \\${literal}\nEND\n' + pinned);
  wf('quoted, chained, continued and assigned command',
    `echo 'x;y|z' && ENV=ok npx --package="${url}" \\\n -- 'trust-gates-run' # CNJ-Devs/trust-gates`);
  wf('quoted escapes, comments, separators and short package',
    'echo "a\\";\\$\\`\\\\b" | true || true & true\ntrue; npx -p "' + url + '" -- trust-\\\ngates-run');
  wf('prerelease tag', pinned.replace(ref, 'v1.2.3-rc.1+build'), /trust-gates ref/);
  const tag = 'refs/tags/v1.2.3-rc.1+build';
  yaml('matching SemVer tag', {
    [configFile]: { ...config, ref: tag, $schema: config.$schema.replace(ref, tag) },
    [workflowFile]: workflow(pinned.replace(ref, tag)),
  });
});
