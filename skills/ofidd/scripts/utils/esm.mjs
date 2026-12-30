import { Parser, tokContexts, tokTypes } from './vendor/acorn.mjs';

class ModuleParser extends Parser {
  // Node 20 also accepts the legacy assertion keyword without a preceding line break.
  parseWithClause() {
    if (this.isContextual('assert') && !this.canInsertSemicolon()) this.type = tokTypes._with;
    return super.parseWithClause();
  }

  // Acorn 8 can tokenize a ternary alternate as a declaration after the colon,
  // swallowing a following division as a regexp. Here the grammar requires an expression.
  parseExprAtom(...args) {
    if (this.type === tokTypes._function || this.type === tokTypes._class) this.overrideContext(tokContexts.f_expr);
    return super.parseExprAtom(...args);
  }
}

function dynamicSpecifier(source) {
  if (source.type === 'Literal' && typeof source.value === 'string') return source.value;
  if (source.type === 'TemplateLiteral' && source.expressions.length === 0) return source.quasis[0].value.cooked;
  throw new Error('Non-literal dynamic import in rollback dependency graph');
}

export function relativeImports(source) {
  const ast = ModuleParser.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
  const imports = [];
  function visit(node) {
    if (!node?.type) return;
    let specifier;
    switch (node.type) {
      case 'ImportDeclaration':
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
        specifier = node.source?.value;
        break;
      case 'ImportExpression':
        specifier = dynamicSpecifier(node.source);
        break;
    }
    if (specifier && /^\.\.?\//.test(specifier)) imports.push(specifier);
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(visit);
      else if (child?.type) visit(child);
    }
  }
  visit(ast);
  return imports;
}
