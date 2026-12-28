import ts from 'typescript';
import type { CompileOptions, CompileResult } from '../types/northscript.js';

const BUILTIN_CALLS = new Set([
  'text', 'button', 'counter', 'image', 'box', 'grid', 'stage', 'sprite',
  'setText', 'setVisible', 'setEnabled', 'setCell', 'clear', 'cell', 'line', 'full',
  'move', 'setPosition', 'finish', 'key', 'pressed', 'hit', 'x', 'y', 'random', 'min', 'max', 'abs', 'len', 'array',
  'color',
]);

const RESERVED = new Set(['let','const','if','else','for','in','return','true','false','cell','line','full']);

export function compileTypeScript(input: string, options: CompileOptions = {}): CompileResult {
  const sourceFile = ts.createSourceFile('input.ts', input, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const diagnostics: string[] = [];
  const ctx: Ctx = { sf: sourceFile, diagnostics, options, indent: 0 };
  const out: string[] = [];

  for (const stmt of sourceFile.statements) {
    const emitted = emitTopLevel(stmt, ctx);
    if (emitted != null) out.push(emitted);
  }

  // trim trailing blank lines
  let source = out.join('\n').trimEnd() + '\n';
  return { source, diagnostics };
}

interface Ctx {
  sf: ts.SourceFile;
  diagnostics: string[];
  options: CompileOptions;
  indent: number;
}

function ind(ctx: Ctx): string {
  return '  '.repeat(ctx.indent);
}

function lineOf(ctx: Ctx, node: ts.Node): number {
  return ctx.sf.getLineAndCharacterOfPosition(node.getStart(ctx.sf)).line + 1;
}

function fail(ctx: Ctx, node: ts.Node, message: string): never {
  throw new Error(`${lineOf(ctx, node)}: ${message}`);
}

function warn(ctx: Ctx, node: ts.Node, message: string) {
  ctx.diagnostics.push(`${lineOf(ctx, node)}: ${message}`);
}

function emitTopLevel(node: ts.Statement, ctx: Ctx): string | null {
  // ignore type-only declarations
  if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEmptyStatement(node)) return null;
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    warn(ctx, node, 'import/export is ignored in NorthScript output');
    return null;
  }
  if (ts.isExportAssignment(node)) {
    warn(ctx, node, 'export assignment is ignored');
    return null;
  }
  // function declaration -> fn (or event handlers via special names)
  if (ts.isFunctionDeclaration(node)) {
    return emitFunctionDecl(node, ctx);
  }
  // handle onStart/onTap/onEvery/onFrame/onEvery as expression statements
  if (ts.isExpressionStatement(node)) {
    const ev = emitEventCall(node.expression, ctx);
    if (ev) return ev;
    // could be a plain call like setText(...)
    const expr = emitExpr(node.expression, ctx, false);
    return ind(ctx) + expr;
  }
  if (ts.isVariableStatement(node)) {
    return emitVarStatement(node, ctx, true);
  }
  if (ts.isIfStatement(node)) return emitIf(node, ctx);
  if (ts.isForOfStatement(node)) return emitForOf(node, ctx);
  if (ts.isForStatement(node)) return emitFor(node, ctx);
  if (ts.isReturnStatement(node)) return ind(ctx) + 'return';
  if (ts.isBlock(node)) return emitBlock(node, ctx);
  // allow 'debugger;'? no.
  warn(ctx, node, `Unsupported top-level statement: ${ts.SyntaxKind[node.kind]}`);
  return null;
}

function emitStatement(node: ts.Statement, ctx: Ctx): string | null {
  if (ts.isEmptyStatement(node)) return null;
  if (ts.isExpressionStatement(node)) {
    const ev = emitEventCall(node.expression, ctx);
    if (ev) return ev;
    const named = tryEmitNamedElementAssignment(node.expression, ctx);
    if (named) return ind(ctx) + named;
    return ind(ctx) + emitExpr(node.expression, ctx, false);
  }
  if (ts.isVariableStatement(node)) return emitVarStatement(node, ctx, false);
  if (ts.isIfStatement(node)) return emitIf(node, ctx);
  if (ts.isForOfStatement(node)) return emitForOf(node, ctx);
  if (ts.isForStatement(node)) return emitFor(node, ctx);
  if (ts.isReturnStatement(node)) return ind(ctx) + 'return';
  if (ts.isBlock(node)) return emitBlock(node, ctx);
  warn(ctx, node, `Unsupported statement: ${ts.SyntaxKind[node.kind]}`);
  return null;
}

function emitBlock(node: ts.Block, ctx: Ctx): string {
  const inner = { ...ctx, indent: ctx.indent + 1 };
  const lines: string[] = [];
  for (const s of node.statements) {
    const e = emitStatement(s, inner);
    if (e != null) lines.push(e);
  }
  if (lines.length === 0) return ind(ctx) + '{\n' + ind(ctx) + '}';
  return ind(ctx) + '{\n' + lines.join('\n') + '\n' + ind(ctx) + '}';
}

function emitFunctionDecl(node: ts.FunctionDeclaration, ctx: Ctx): string {
  const name = node.name ? node.name.text : fail(ctx, node, 'Function must have a name');
  if (RESERVED.has(name)) fail(ctx, node, `Function name '${name}' is reserved`);
  const params = (node.parameters || []).map(p => emitParam(p, ctx));
  const inner = { ...ctx, indent: ctx.indent + 1 };
  const bodyLines: string[] = [];
  if (node.body) {
    for (const s of node.body.statements) {
      const e = emitStatement(s, inner);
      if (e != null) bodyLines.push(e);
    }
  }
  const paramStr = params.length ? params.join(', ') : '';
  const header = ind(ctx) + `fn ${name}(${paramStr}) {`;
  if (bodyLines.length === 0) return header + '\n' + ind(ctx) + '}';
  return header + '\n' + bodyLines.join('\n') + '\n' + ind(ctx) + '}';
}

function emitParam(p: ts.ParameterDeclaration, ctx: Ctx): string {
  if (!ts.isIdentifier(p.name)) fail(ctx, p, 'Only simple identifier parameters are supported');
  const name = p.name.text;
  const t = typeFromAnnotation(p.type, ctx, p);
  return `${name}: ${t}`;
}

function typeFromAnnotation(type: ts.TypeNode | undefined, ctx: Ctx, node: ts.Node): 'number' | 'string' | 'boolean' {
  if (!type) fail(ctx, node, 'Parameter type annotation is required (number, string, or boolean)');
  if (type.kind === ts.SyntaxKind.NumberKeyword) return 'number';
  if (type.kind === ts.SyntaxKind.StringKeyword) return 'string';
  if (type.kind === ts.SyntaxKind.BooleanKeyword) return 'boolean';
  fail(ctx, node, 'Only number, string, boolean parameter types are supported');
}

function emitVarStatement(node: ts.VariableStatement, ctx: Ctx, topLevel: boolean): string | null {
  // Ignore ambient declarations: `declare const x: Handle;`
  const isDeclare = node.modifiers?.some(m => m.kind === ts.SyntaxKind.DeclareKeyword) ?? false;
  if (isDeclare) return null;

  const isConst = (node.declarationList.flags & ts.NodeFlags.Const) !== 0;
  const lines: string[] = [];
  for (const decl of node.declarationList.declarations) {
    if (!ts.isIdentifier(decl.name)) fail(ctx, decl, 'Only simple identifier bindings are supported');
    const name = decl.name.text;
    if (RESERVED.has(name)) fail(ctx, decl, `Variable name '${name}' is reserved`);
    if (!decl.initializer) {
      // Allow type-only placeholders like: let reset!: Handle;
      if (decl.type) {
        warn(ctx, decl, `Ignored uninitialized declaration '${name}' (type-only placeholder)`);
        continue;
      }
      fail(ctx, decl, 'Variable must have an initializer');
    }

    // Special case: const name = text(...) / button(...) / grid(...) / stage(...) / sprite(...) / counter(...) / image(...)
    // => emit the call with "as name" (NorthScript named element)
    const asElement = tryEmitNamedElement(name, decl.initializer, ctx, topLevel);
    if (asElement != null) {
      lines.push(ind(ctx) + asElement);
      continue;
    }

    // array() helper
    if (ts.isCallExpression(decl.initializer) && ts.isIdentifier(decl.initializer.expression) && decl.initializer.expression.text === 'array') {
      const args = decl.initializer.arguments;
      if (args.length !== 2) fail(ctx, decl.initializer, 'array(length, initialValue) expects 2 arguments');
      const len = emitExpr(args[0]!, ctx, false);
      const init = emitExpr(args[1]!, ctx, false);
      lines.push(ind(ctx) + `${isConst ? 'const' : 'let'} ${name} = array(${len}, ${init})`);
      continue;
    }

    // array literal
    if (ts.isArrayLiteralExpression(decl.initializer)) {
      const items = decl.initializer.elements.map(e => {
        if (ts.isSpreadElement(e)) fail(ctx, e, 'Spread in array literal is not supported');
        return emitExpr(e as ts.Expression, ctx, false);
      });
      lines.push(ind(ctx) + `${isConst ? 'const' : 'let'} ${name} = [${items.join(', ')}]`);
      continue;
    }

    const init = emitExpr(decl.initializer, ctx, false);
    lines.push(ind(ctx) + `${isConst ? 'const' : 'let'} ${name} = ${init}`);
  }
  return lines.join('\n');
}

function tryEmitNamedElement(name: string, init: ts.Expression, ctx: Ctx, _topLevel: boolean): string | null {
  // handle: const board = grid(3,3)  OR  const el = text("hi", {bold:true})
  // Also handle box which contains children as block - we handle box specially
  if (ts.isCallExpression(init) && ts.isIdentifier(init.expression)) {
    const callee = init.expression.text;
    if (callee === 'grid') {
      const args = init.arguments.map(a => emitExpr(a, ctx, false));
      return `grid(${args.join(', ')}) as ${name}`;
    }
    if (callee === 'text') {
      return emitTextCall(init, ctx, name);
    }
    if (callee === 'button') {
      const args = init.arguments.map(a => emitExpr(a, ctx, false));
      // NorthScript: button("OK") as ok  OR button("OK", "ok") - we normalize to 'as name'
      if (args.length === 1) return `button(${args[0]}) as ${name}`;
      // if second arg is a string literal name, prefer our binding name
      return `button(${args[0]}) as ${name}`;
    }
    if (callee === 'sprite') {
      const args = init.arguments.map(a => emitExpr(a, ctx, false));
      return `sprite(${args.join(', ')}) as ${name}`;
    }
    // box as named? uncommon but handle
    if (callee === 'box') {
      // box("vertical") as name { ... } not standard; just ignore naming
      return null;
    }
  }
  return null;
}

function tryEmitNamedElementAssignment(expr: ts.Expression, ctx: Ctx): string | null {
  // Support: score = text("...")  (assignment used as named element declaration inside box callback)
  if (!ts.isBinaryExpression(expr) || expr.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return null;
  if (!ts.isIdentifier(expr.left)) return null;
  const name = expr.left.text;
  if (RESERVED.has(name)) return null;
  return tryEmitNamedElement(name, expr.right, ctx, false);
}

function emitTextCall(call: ts.CallExpression, ctx: Ctx, asName?: string): string {
  const args = call.arguments;
  if (args.length === 0) fail(ctx, call, 'text() requires at least 1 argument');
  const textArg = emitExpr(args[0]!, ctx, false);
  let opts = '';
  if (args.length >= 2) {
    const opt = args[1]!;
    if (ts.isObjectLiteralExpression(opt)) {
      const parts: string[] = [];
      for (const prop of opt.properties) {
        if (!ts.isPropertyAssignment(prop) || (!ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name))) {
          warn(ctx, prop, 'Unsupported text option');
          continue;
        }
        const key = ts.isIdentifier(prop.name) ? prop.name.text : prop.name.text;
        if (key === 'bold') {
          parts.push(`bold: ${emitExpr(prop.initializer, ctx, false)}`);
        } else if (key === 'color') {
          parts.push(`color: ${emitColorExpr(prop.initializer, ctx)}`);
        } else {
          warn(ctx, prop, `Unknown text option '${key}'`);
        }
      }
      if (parts.length) opts = `, { ${parts.join(', ')} }`;
    } else {
      // maybe color string as 2nd arg? not in spec, ignore
      warn(ctx, opt, 'text() second argument should be an options object');
    }
  }
  const suffix = asName ? ` as ${asName}` : '';
  return `text(${textArg}${opts})${suffix}`;
}

function emitColorExpr(node: ts.Expression, ctx: Ctx): string {
  // color("#fff...") or just "#xxxxxx" string
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'color') {
    const a = node.arguments[0];
    if (!a) fail(ctx, node, 'color() requires an argument');
    return `color(${emitExpr(a, ctx, false)})`;
  }
  return `color(${emitExpr(node, ctx, false)})`;
}

function emitIf(node: ts.IfStatement, ctx: Ctx): string {
  const cond = emitExpr(node.expression, ctx, false);
  const thenPart = emitThenElseBody(node.thenStatement, ctx);
  let out = ind(ctx) + `if ${cond} ${thenPart}`;
  if (node.elseStatement) {
    if (ts.isIfStatement(node.elseStatement)) {
      // else if
      const nested = emitIf(node.elseStatement, { ...ctx, indent: 0 }); // build without outer indent
      out += ' else ' + nested.trimStart();
    } else {
      out += ' else ' + emitThenElseBody(node.elseStatement, ctx);
    }
  }
  return out;
}

function emitThenElseBody(node: ts.Statement, ctx: Ctx): string {
  if (ts.isBlock(node)) {
    const inner = { ...ctx, indent: ctx.indent + 1 };
    const lines: string[] = [];
    for (const s of node.statements) {
      const e = emitStatement(s, inner);
      if (e != null) lines.push(e);
    }
    if (lines.length === 0) return '{\n' + ind(ctx) + '}';
    return '{\n' + lines.join('\n') + '\n' + ind(ctx) + '}';
  }
  // single statement
  const inner = { ...ctx, indent: ctx.indent + 1 };
  const e = emitStatement(node, inner);
  if (e == null) return '{\n' + ind(ctx) + '}';
  return '{\n' + e + '\n' + ind(ctx) + '}';
}

function emitForOf(node: ts.ForOfStatement, ctx: Ctx): string {
  // for (const i of range(1, 9)) { ... }  OR for (const i of range(1, len(arr)))
  let name: string;
  if (ts.isVariableDeclarationList(node.initializer)) {
    const decl = node.initializer.declarations[0];
    if (!decl || !ts.isIdentifier(decl.name)) fail(ctx, node, 'for-of loop variable must be a simple identifier');
    name = decl.name.text;
  } else if (ts.isIdentifier(node.initializer)) {
    name = node.initializer.text;
  } else {
    fail(ctx, node, 'Unsupported for-of initializer');
  }

  const { start, end } = parseRangeExpr(node.expression, ctx);
  const inner = { ...ctx, indent: ctx.indent + 1 };
  const body = emitLoopBody(node.statement, inner, ctx);
  return ind(ctx) + `for ${name} in ${start}..${end} ${body}`;
}

function parseRangeExpr(expr: ts.Expression, ctx: Ctx): { start: string; end: string } {
  // range(start, end)
  if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && (expr.expression.text === 'range' || expr.expression.text === '$range')) {
    const a = expr.arguments;
    if (a.length !== 2) fail(ctx, expr, 'range(start, end) expects 2 arguments');
    return { start: emitExpr(a[0]!, ctx, false), end: emitExpr(a[1]!, ctx, false) };
  }
  fail(ctx, expr, "for-of must use range(start, end), e.g. for (const i of range(1, 9)) { ... }");
}

function emitFor(node: ts.ForStatement, ctx: Ctx): string {
  // support: for (let i = <start>; i <= <end>; i++)  (ascending inclusive)
  const init = node.initializer;
  const cond = node.condition;
  const incr = node.incrementor;
  if (!init || !cond || !incr) fail(ctx, node, 'Only simple numeric for loops are supported');
  if (!ts.isVariableDeclarationList(init) || init.declarations.length !== 1) fail(ctx, node, 'for loop must declare a single variable');
  const decl = init.declarations[0]!;
  if (!ts.isIdentifier(decl.name) || !decl.initializer) fail(ctx, node, 'for loop must be: for (let i = <start>; i <= <end>; i++)');
  const name = decl.name.text;
  const start = emitExpr(decl.initializer, ctx, false);

  // condition: i <= end
  if (!ts.isBinaryExpression(cond) || cond.operatorToken.kind !== ts.SyntaxKind.LessThanEqualsToken) {
    fail(ctx, cond, 'for loop condition must be <= (inclusive ascending range)');
  }
  if (!ts.isIdentifier(cond.left) || cond.left.text !== name) fail(ctx, cond, 'for loop condition must compare the loop variable');
  const end = emitExpr(cond.right, ctx, false);

  // increment: i++ or i += 1
  let ok = false;
  if (ts.isPostfixUnaryExpression(incr) && incr.operator === ts.SyntaxKind.PlusPlusToken && ts.isIdentifier(incr.operand) && incr.operand.text === name) ok = true;
  if (ts.isPrefixUnaryExpression(incr) && incr.operator === ts.SyntaxKind.PlusPlusToken && ts.isIdentifier(incr.operand) && incr.operand.text === name) ok = true;
  if (ts.isBinaryExpression(incr) && incr.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken && ts.isIdentifier(incr.left) && incr.left.text === name && ts.isNumericLiteral(incr.right) && incr.right.text === '1') ok = true;
  if (!ok) fail(ctx, incr, 'for loop increment must be i++ or i += 1');

  const inner = { ...ctx, indent: ctx.indent + 1 };
  const body = emitLoopBody(node.statement, inner, ctx);
  return ind(ctx) + `for ${name} in ${start}..${end} ${body}`;
}

function emitLoopBody(stmt: ts.Statement, inner: Ctx, outer: Ctx): string {
  if (ts.isBlock(stmt)) {
    const lines: string[] = [];
    for (const s of stmt.statements) {
      const e = emitStatement(s, inner);
      if (e != null) lines.push(e);
    }
    if (lines.length === 0) return '{\n' + ind(outer) + '}';
    return '{\n' + lines.join('\n') + '\n' + ind(outer) + '}';
  }
  const e = emitStatement(stmt, inner);
  if (e == null) return '{\n' + ind(outer) + '}';
  return '{\n' + e + '\n' + ind(outer) + '}';
}

function emitEventCall(expr: ts.Expression, ctx: Ctx): string | null {
  if (!ts.isCallExpression(expr)) return null;
  if (!ts.isIdentifier(expr.expression)) return null;
  const name = expr.expression.text;
  const args = expr.arguments;
  if (name === 'onStart') {
    if (args.length !== 1) fail(ctx, expr, 'onStart(handler) expects 1 argument');
    const body = emitHandlerBody(args[0]!, ctx);
    return ind(ctx) + `when start ${body}`;
  }
  if (name === 'onTap') {
    if (args.length < 2) fail(ctx, expr, 'onTap(target, handler) expects 2 arguments');
    const target = emitExpr(args[0]!, ctx, false);
    const handler = args[1]!;
    // handler may be (i) => {} for grid tap
    const { params, body } = emitHandlerWithParams(handler, ctx);
    if (params.length === 0) return ind(ctx) + `when tap(${target}) ${body}`;
    if (params.length === 1) return ind(ctx) + `when tap(${target}, ${params[0]}) ${body}`;
    fail(ctx, handler, 'tap handler takes at most 1 parameter (the cell index)');
  }
  if (name === 'onEvery') {
    if (args.length !== 2) fail(ctx, expr, 'onEvery(seconds, handler) expects 2 arguments');
    const sec = emitExpr(args[0]!, ctx, false);
    const body = emitHandlerBody(args[1]!, ctx);
    return ind(ctx) + `when every(${sec}) ${body}`;
  }
  if (name === 'onFrame') {
    if (args.length !== 2) fail(ctx, expr, 'onFrame(fps, handler) expects 2 arguments');
    const fps = emitExpr(args[0]!, ctx, false);
    const body = emitHandlerBody(args[1]!, ctx);
    return ind(ctx) + `when frame(${fps}) ${body}`;
  }
  return null;
}

function emitHandlerBody(node: ts.Expression, ctx: Ctx): string {
  const { params, body } = emitHandlerWithParams(node, ctx);
  if (params.length !== 0) fail(ctx, node, 'This handler does not take parameters');
  return body;
}

function emitHandlerWithParams(node: ts.Expression, ctx: Ctx): { params: string[]; body: string } {
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const params = node.parameters.map(p => {
      if (!ts.isIdentifier(p.name)) fail(ctx, p, 'Only simple handler parameters are supported');
      return p.name.text;
    });
    const inner = { ...ctx, indent: ctx.indent + 1 };
    if (ts.isBlock(node.body)) {
      const lines: string[] = [];
      for (const s of node.body.statements) {
        const e = emitStatement(s, inner);
        if (e != null) lines.push(e);
      }
      const body = lines.length === 0 ? '{\n' + ind(ctx) + '}' : '{\n' + lines.join('\n') + '\n' + ind(ctx) + '}';
      return { params, body };
    }
    // expression body
    const expr = emitExpr(node.body as ts.Expression, ctx, false);
    const body = '{\n' + ind(inner) + expr + '\n' + ind(ctx) + '}';
    return { params, body };
  }
  fail(ctx, node, 'Event handler must be an arrow function or function expression');
}

function emitExpr(node: ts.Expression, ctx: Ctx, inParens: boolean): string {
  if (ts.isParenthesizedExpression(node)) return '(' + emitExpr(node.expression, ctx, true) + ')';
  if (ts.isNumericLiteral(node)) return node.text;
  if (ts.isStringLiteral(node)) return JSON.stringify(node.text);
  if (ts.isNoSubstitutionTemplateLiteral(node)) return JSON.stringify(node.text);
  if (ts.isTemplateExpression(node)) {
    // convert template to string concatenation
    return emitTemplate(node, ctx);
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return 'true';
  if (node.kind === ts.SyntaxKind.FalseKeyword) return 'false';
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPrefixUnaryExpression(node)) {
    if (node.operator === ts.SyntaxKind.MinusToken) return '-' + emitUnaryOperand(node.operand, ctx);
    if (node.operator === ts.SyntaxKind.ExclamationToken) return '!' + emitUnaryOperand(node.operand, ctx);
    fail(ctx, node, `Unsupported unary operator`);
  }
  if (ts.isBinaryExpression(node)) return emitBinary(node, ctx);
  if (ts.isCallExpression(node)) return emitCall(node, ctx);
  if (ts.isPropertyAccessExpression(node)) {
    // allow Math.random()? no - not in spec. But allow something.prop? no.
    fail(ctx, node, `Property access is not supported in NorthScript: ${node.getText(ctx.sf)}`);
  }
  if (ts.isElementAccessExpression(node)) {
    const obj = emitExpr(node.expression, ctx, false);
    if (!node.argumentExpression) fail(ctx, node, 'Missing index');
    const index = emitExpr(node.argumentExpression, ctx, false);
    return `${obj}[${index}]`;
  }
  if (ts.isArrayLiteralExpression(node)) {
    const items = node.elements.map(e => {
      if (ts.isSpreadElement(e)) fail(ctx, e, 'Spread not supported');
      return emitExpr(e as ts.Expression, ctx, false);
    });
    return `[${items.join(', ')}]`;
  }
  if (ts.isObjectLiteralExpression(node)) {
    // only used for text options, handled elsewhere; generic object not supported
    fail(ctx, node, 'Object literals are only supported as text() options');
  }
  if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
    return emitExpr(node.expression, ctx, inParens);
  }
  fail(ctx, node, `Unsupported expression: ${ts.SyntaxKind[node.kind]} (${node.getText(ctx.sf).slice(0, 40)})`);
}

function emitUnaryOperand(node: ts.Expression, ctx: Ctx): string {
  if (ts.isNumericLiteral(node) || ts.isIdentifier(node) || ts.isParenthesizedExpression(node) || ts.isCallExpression(node) || ts.isElementAccessExpression(node)) {
    return emitExpr(node, ctx, false);
  }
  return '(' + emitExpr(node, ctx, false) + ')';
}

function emitTemplate(node: ts.TemplateExpression, ctx: Ctx): string {
  // turn into concatenation: "a" + x + "b"
  const parts: string[] = [];
  if (node.head.text.length > 0) parts.push(JSON.stringify(node.head.text));
  for (const span of node.templateSpans) {
    parts.push('(' + emitExpr(span.expression, ctx, false) + ')');
    if (span.literal.text.length > 0) parts.push(JSON.stringify(span.literal.text));
  }
  if (parts.length === 0) return '""';
  return parts.join(' + ');
}

function emitBinary(node: ts.BinaryExpression, ctx: Ctx): string {
  const op = node.operatorToken.kind;
  // assignment
  const assignOps: Record<number, string> = {
    [ts.SyntaxKind.EqualsToken]: '=',
    [ts.SyntaxKind.PlusEqualsToken]: '+=',
    [ts.SyntaxKind.MinusEqualsToken]: '-=',
    [ts.SyntaxKind.AsteriskEqualsToken]: '*=',
    [ts.SyntaxKind.SlashEqualsToken]: '/=',
    [ts.SyntaxKind.PercentEqualsToken]: '%=',
  };
  if (assignOps[op]) {
    const left = emitExpr(node.left as ts.Expression, ctx, false);
    const right = emitExpr(node.right, ctx, false);
    return `${left} ${assignOps[op]} ${right}`;
  }
  const binOps: Record<number, string> = {
    [ts.SyntaxKind.PlusToken]: '+',
    [ts.SyntaxKind.MinusToken]: '-',
    [ts.SyntaxKind.AsteriskToken]: '*',
    [ts.SyntaxKind.SlashToken]: '/',
    [ts.SyntaxKind.PercentToken]: '%',
    [ts.SyntaxKind.LessThanToken]: '<',
    [ts.SyntaxKind.LessThanEqualsToken]: '<=',
    [ts.SyntaxKind.GreaterThanToken]: '>',
    [ts.SyntaxKind.GreaterThanEqualsToken]: '>=',
    [ts.SyntaxKind.EqualsEqualsEqualsToken]: '==',
    [ts.SyntaxKind.EqualsEqualsToken]: '==',
    [ts.SyntaxKind.ExclamationEqualsEqualsToken]: '!=',
    [ts.SyntaxKind.ExclamationEqualsToken]: '!=',
    [ts.SyntaxKind.AmpersandAmpersandToken]: '&&',
    [ts.SyntaxKind.BarBarToken]: '||',
  };
  const opStr = binOps[op];
  if (!opStr) fail(ctx, node, `Unsupported operator: ${ts.SyntaxKind[op]}`);
  const left = emitExpr(node.left, ctx, false);
  const right = emitExpr(node.right, ctx, false);
  return `${left} ${opStr} ${right}`;
}

function emitCall(node: ts.CallExpression, ctx: Ctx): string {
  if (ts.isIdentifier(node.expression)) {
    const name = node.expression.text;
    // Special: text() as standalone expression (not assigned to named const) -> emit text(...)
    if (name === 'text') {
      return emitTextCall(node, ctx);
    }
    if (name === 'box') {
      return emitBoxCall(node, ctx);
    }
    // Generic call / builtin
    const args = node.arguments.map(a => emitArg(a, ctx, name));
    return `${name}(${args.join(', ')})`;
  }
  if (ts.isPropertyAccessExpression(node.expression)) {
    // allow console.log? no, not supported
    fail(ctx, node, `Method calls are not supported: ${node.getText(ctx.sf).slice(0, 60)}`);
  }
  fail(ctx, node, 'Unsupported call expression');
}

function emitArg(node: ts.Expression, ctx: Ctx, callee: string): string {
  // for certain builtins, pass through
  if (callee === 'text' && ts.isObjectLiteralExpression(node)) {
    // shouldn't happen (handled in emitTextCall) but be safe
    return emitExpr(node, ctx, false);
  }
  return emitExpr(node, ctx, false);
}

function emitBoxCall(node: ts.CallExpression, ctx: Ctx): string {
  // box("vertical", [ ... ]) not nice in TS.
  // Support two forms:
  // 1. box("vertical", () => { text("a"); button("b") as b })  -- callback style
  // 2. box("vertical") { ... } not possible in TS.
  // 3. box("vertical", (ui) => { ui.text(...) }) no.
  // Best TS-friendly form:
  //   box("vertical", () => {
  //     text("Hi")
  //     const b = button("OK")
  //   })
  // OR we also support: box("vertical") as a bare statement but children? not expressible.
  // We'll support callback-as-second-arg form.
  const args = node.arguments;
  if (args.length === 0) fail(ctx, node, 'box() requires a direction argument');
  const dir = emitExpr(args[0]!, ctx, false);
  if (args.length === 1) {
    // empty box
    return `box(${dir}) {\n${ind(ctx)}}`;
  }
  const bodyArg = args[args.length - 1]!;
  if (ts.isArrowFunction(bodyArg) || ts.isFunctionExpression(bodyArg)) {
    const inner = { ...ctx, indent: ctx.indent + 1 };
    const lines: string[] = [];
    const body = bodyArg.body;
    if (ts.isBlock(body)) {
      for (const s of body.statements) {
        const e = emitStatement(s, inner);
        if (e != null) lines.push(e);
      }
    } else {
      // single expression
      lines.push(ind(inner) + emitExpr(body as ts.Expression, inner, false));
    }
    if (lines.length === 0) return `box(${dir}) {\n${ind(ctx)}}`;
    return `box(${dir}) {\n${lines.join('\n')}\n${ind(ctx)}}`;
  }
  // Could be box("vertical", text(...)) - not practical. Fall back to error.
  fail(ctx, node, 'box() second argument must be an arrow function containing children');
}
