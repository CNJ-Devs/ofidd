import { readFileSync } from 'node:fs';
import { validateAgainstSchema } from '../../skills/ofidd/scripts/utils/schema.mjs';

const text = { type: 'string', pattern: '\\S', not: { pattern: '\\u0000' } };
const gate = {
  type: 'object', additionalProperties: false, required: ['id', 'command'],
  properties: {
    id: text, command: text, budgetMs: { type: 'integer', minimum: 1 }, allowSkipped: { type: 'boolean' },
  },
};
const number = /(?:0|[1-9]\d*)/.source;
const identifier = `(?:${number}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const release = `(?:refs/tags/)?v?${number}\\.${number}\\.${number}`;
const semver = `${release}(?:-${identifier}(?:\\.${identifier})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?`;
const unsafe = /[\u0000-\u001f\u007f\u0085\u2028\u2029]|^\s|\s$/.source;
const schema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object', additionalProperties: false, required: ['version', 'ref', 'gates'],
  properties: {
    $schema: { type: 'string', minLength: 1, not: { pattern: /[\u0000-\u0020\u007f\u0085\u2028\u2029]/.source } },
    version: { const: 2 },
    ref: { type: 'string', pattern: `^(?:[0-9a-f]{40}(?:[0-9a-f]{24})?|${semver})$`, not: { pattern: /\.lock$/.source } },
    receiptPath: {
      type: ['string', 'null'], minLength: 1,
      not: { type: 'string', pattern: unsafe + '|' + /^~$|[\\/]$|(?:^|[\\/])\.{1,2}$/.source },
    },
    rulesFile: {
      type: 'string', pattern: /[^/]\.[Mm](?:[Dd]|[Aa][Rr][Kk][Dd][Oo][Ww][Nn])$/.source,
      not: { pattern: unsafe + '|' + /\\|^\/|^[A-Za-z]:|\/\/|(?:^|\/)(?:\.\.?|\.[Gg][Ii][Tt]\.*)(?:\/|$)/.source },
    },
    gates: { type: 'array', minItems: 1, items: gate },
  },
};

const config = JSON.parse(readFileSync(0, 'utf8'));
const { errors } = validateAgainstSchema(config, schema, schema, '.trust-gates/config.json');
if (errors.length) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
}
