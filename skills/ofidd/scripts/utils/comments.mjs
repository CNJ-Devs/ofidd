import { detectLanguage, extractComments, SUPPORTED_LANGUAGES } from './vendor/comment-lexer.mjs';

export { detectLanguage, extractComments, SUPPORTED_LANGUAGES };

function* rows(source, spans) {
  for (const { opener, startOffset, raw, text } of spans) {
    if (opener === '#!') continue;
    const start = startOffset + opener.length;
    const closed = raw.length > opener.length + text.length;
    let offset = start;
    for (const body of text.split(/\r\n?|\n/)) {
      yield { offset, body, opener, closed: closed && offset + body.length === start + text.length };
      offset += body.length;
      offset += source.startsWith('\r\n', offset) ? 2 : 1;
    }
  }
}

// Git counts LF only. One forward cursor tracks both coordinates.
export function* commentLines(source, filename, { extended = false } = {}) {
  const spans = extractComments(source, { filename, extended, fallback: 'mixed' });
  const breaks = /\r\n?|\n/g;
  let next = breaks.exec(source);
  let line = 1, gitLine = 1;
  for (const { offset, body, opener, closed } of rows(source, spans)) {
    while (next && next.index < offset) {
      line++;
      if (next[0] !== '\r') gitLine++;
      next = breaks.exec(source);
    }
    yield { line, gitLine, body, opener, closed };
  }
}
