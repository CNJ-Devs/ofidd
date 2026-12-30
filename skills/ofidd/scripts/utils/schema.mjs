import Ajv2020 from './vendor/ajv.mjs';

// Setup inspection reloads schemas from disk. Cache by content, including the
// definitions used by standalone property validators, without retaining callers.
const validators = new Map();
let ajv;

function createCompiler(allErrors) {
  const compiler = new Ajv2020({
    strict: true, allErrors, ownProperties: true, addUsedSchema: false,
    // Standalone constraints need not declare a type or define required keys locally.
    strictTypes: false, strictRequired: false,
  });
  // Ajv 8 checks keyword membership by lookup, including inherited names.
  Object.setPrototypeOf(compiler.RULES.keywords, null);

  // Use Ajv's own branch evaluation and discard branch diagnostics at their
  // source. After $ref resolution they can be identical to sibling failures.
  const anyOf = compiler.getKeyword('anyOf');
  compiler.removeKeyword('anyOf').addKeyword({
    ...anyOf,
    code(context) {
      const report = context.error.bind(context);
      context.error = (...args) => {
        context.reset();
        report(...args);
      };
      anyOf.code(context);
    },
  });
  // Let maxItems guard the rest of this array's rules while still collecting
  // errors on sibling fields. Otherwise Ajv visits every oversized item.
  const limit = compiler.getKeyword('maxItems');
  compiler.removeKeyword('maxItems').addKeyword({
    ...limit, keyword: 'maxItems', before: 'minItems',
    code(context) {
      limit.code(context);
      if (context.allErrors) context.gen.if(Ajv2020._`${context.data}.length <= ${context.schemaCode}`);
    },
  });
  return compiler;
}

// Adapt only schema positions on our private copy. Literal values in const,
// enum and defaults may themselves contain keys such as "properties".
function prepareSchema(schema, root = schema) {
  if (!schema || typeof schema !== 'object') return;
  if (typeof schema.$id === 'string') root = schema;
  if (typeof schema.$ref === 'string' && schema.$ref.startsWith('#/')) {
    let target = root;
    for (const part of schema.$ref.slice(2).split('/')) {
      const key = decodeURIComponent(part).replaceAll('~1', '/').replaceAll('~0', '~');
      if (!target || typeof target !== 'object' || !Object.hasOwn(target, key)) {
        throw new Error(`Cannot resolve reference ${schema.$ref}`);
      }
      target = target[key];
    }
  }
  for (const map of [schema.$defs, schema.definitions, schema.properties, schema.patternProperties, schema.dependentSchemas]) {
    for (const child of Object.values(map ?? {})) prepareSchema(child, root);
  }
  for (const list of [schema.allOf, schema.oneOf, schema.anyOf, schema.prefixItems]) {
    if (Array.isArray(list)) for (const child of list) prepareSchema(child, root);
  }
  for (const child of [schema.not, schema.if, schema.then, schema.else, schema.items, schema.additionalProperties,
    schema.contains, schema.propertyNames, schema.unevaluatedProperties, schema.unevaluatedItems]) {
    prepareSchema(child, root);
  }
  if (schema.properties && Object.hasOwn(schema.properties, '__proto__')) {
    // Ajv deliberately skips this name in properties. An exact pattern also
    // keeps it covered when additionalProperties is false.
    if (schema.patternProperties === undefined) schema.patternProperties = {};
    if (!schema.patternProperties || typeof schema.patternProperties !== 'object') return;
    const previous = schema.patternProperties['^__proto__$'];
    const property = schema.properties.__proto__;
    schema.patternProperties['^__proto__$'] = previous === undefined ? property : { allOf: [previous, property] };
    // Keep the original pointer target without enumerating it twice.
    Object.defineProperty(schema.properties, '__proto__', { enumerable: false });
  }
}

function jsonValue(key, value) {
  if (this[key] !== value || ['undefined', 'function', 'symbol', 'bigint'].includes(typeof value) ||
      (typeof value === 'number' && !Number.isFinite(value)) ||
      (value && typeof value === 'object' && !Array.isArray(value) &&
       ![null, Object.prototype].includes(Object.getPrototypeOf(value)))) {
    throw new Error(`Non-JSON schema value at "${key}"`);
  }
  return value;
}

function compile(schema, rootSchema, jsonPath) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error(`Schema at ${jsonPath} must be an object`);
  }
  const input = schema !== rootSchema && Object.hasOwn(rootSchema ?? {}, '$defs')
    ? { ...schema, $defs: rootSchema.$defs } : schema;
  const key = JSON.stringify(input, jsonValue);
  if (validators.has(key)) return validators.get(key);
  // Rotate Ajv too, since it maintains its own schema and generated-code caches.
  if (!ajv || validators.size >= 64) {
    validators.clear();
    ajv = createCompiler(true);
  }
  try {
    const copy = JSON.parse(key);
    prepareSchema(copy);
    const validate = ajv.compile(copy);
    if (validate.$async) throw new Error(`Unsupported JSON Schema keyword "$async" at ${jsonPath}`);
    validators.set(key, validate);
    return validate;
  } catch (error) {
    const unknown = /unknown keyword: "(.+)"/.exec(error.message);
    if (unknown) throw new Error(`Unsupported JSON Schema keyword "${unknown[1]}" at ${jsonPath}`);
    throw error;
  }
}

function errorPath({ instancePath, propertyName }, value, path) {
  for (const part of instancePath.split('/').slice(1)) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    path += Array.isArray(value) ? `[${key}]` : `.${key}`;
    value = value[key];
  }
  return propertyName === undefined ? path : `${path}<key:${JSON.stringify(propertyName)}>`;
}

function message({ keyword, params, message }) {
  switch (keyword) {
    case 'type': return `expected type ${Array.isArray(params.type) ? params.type.join('|') : params.type}`;
    case 'const': return `must equal ${JSON.stringify(params.allowedValue)}`;
    case 'enum': return `must be one of ${JSON.stringify(params.allowedValues)}`;
    case 'minLength': return `string length must be >= ${params.limit}`;
    case 'maxLength': return `string length must be <= ${params.limit}`;
    case 'pattern': return `must match pattern ${params.pattern}`;
    case 'minProperties': return `must have at least ${params.limit} properties`;
    case 'required': return `missing required property "${params.missingProperty}"`;
    case 'minItems': return `must have at least ${params.limit} items`;
    case 'maxItems': return `must have at most ${params.limit} items`;
    case 'uniqueItems': return 'items must be unique';
    case 'anyOf': return 'must match at least one branch of anyOf';
    case 'not': return 'must not match forbidden schema';
    default: return message;
  }
}

function formatError(error, value, jsonPath) {
  const path = errorPath(error, value, jsonPath);
  return error.keyword === 'additionalProperties'
    ? `${path}.${error.params.additionalProperty}: unexpected property`
    : `${path}: ${message(error)}`;
}

export function validateAgainstSchema(value, schema, rootSchema = schema, jsonPath = '$') {
  let validate = compile(schema, rootSchema, jsonPath);
  try {
    if (validate(value)) return { valid: true, errors: [] };
  } catch (error) {
    // For indirect item types Ajv can attempt recursive uniqueItems comparisons
    // even after an item failed. Retry fail-fast to report that earlier failure.
    if (!(error instanceof RangeError)) throw error;
    validate = createCompiler(false).compile(validate.schema);
    if (validate(value)) return { valid: true, errors: [] };
  }

  const failures = validate.errors ?? [];
  const details = failures.filter(error => error.keyword !== 'propertyNames');
  const wrongTypes = new Set(details.filter(e => e.keyword === 'type' && e.propertyName === undefined).map(e => e.instancePath));
  const oversized = details.filter(e => e.keyword === 'maxItems' && !wrongTypes.has(e.instancePath)).map(e => e.instancePath);
  const visible = details.filter(({ keyword, instancePath }) =>
    (keyword === 'type' || !wrongTypes.has(instancePath)) &&
    !oversized.some(p => instancePath.startsWith(p + '/') || (instancePath === p && keyword !== 'maxItems')));
  const errors = [];
  const summaries = [];
  for (const error of visible) {
    const { instancePath, keyword } = error;
    if (keyword === 'uniqueItems' && visible.some(e => e.instancePath.startsWith(instancePath + '/'))) continue;
    // Ajv evaluates anyOf before required and properties. Report it last
    // within the corresponding object, as setup inspection always has.
    while (summaries.length && instancePath !== summaries.at(-1).path &&
           !instancePath.startsWith(summaries.at(-1).path + '/')) errors.push(summaries.pop().text);
    const text = formatError(error, value, jsonPath);
    if (keyword === 'anyOf') summaries.push({ path: instancePath, text });
    else errors.push(text);
  }
  while (summaries.length) errors.push(summaries.pop().text);
  if (!errors.length) {
    errors.push(failures.length ? formatError(failures[0], value, jsonPath) : `${jsonPath}: schema validation failed`);
  }
  return { valid: false, errors };
}

const text = { type: 'string', pattern: '\\S' };
const issueTemplate = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object', additionalProperties: false,
  required: ['id', 'name', 'description', 'titlePrefix', 'labels', 'fields'],
  properties: {
    id: { type: 'string', pattern: '^[a-z][a-z0-9-]*$' },
    name: text, description: text, titlePrefix: text,
    labels: {
      type: 'array', minItems: 2, maxItems: 2, uniqueItems: true,
      items: { type: 'string', pattern: '^(type|status):[a-z]+$' },
    },
    fields: {
      type: 'array', minItems: 1,
      items: {
        type: 'object', additionalProperties: false,
        required: ['id', 'type', 'label', 'description', 'required'],
        properties: {
          id: { type: 'string', pattern: '^[a-z][a-z0-9_-]*$' },
          type: { enum: ['input', 'textarea'] },
          label: text, description: text, placeholder: text, required: { type: 'boolean' },
        },
      },
    },
  },
};

export function validateIssueTemplateStructure(value, sourcePath = '$') {
  return validateAgainstSchema(value, issueTemplate, issueTemplate, sourcePath);
}
