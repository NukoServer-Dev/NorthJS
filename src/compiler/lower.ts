import ts from 'typescript';
import { makeDiagnostic, type Diagnostic } from './host.js';
import type { InlineFn } from './bundle.js';
import {
  binary,
  ident,
  lit,
  type NSExpr,
  type NSNode,
  type NSParam,
  type NSStmt,
} from './ir.js';
import type { CompileOptions } from '../types/northscript.js';

const RESERVED = new Set(['let', 'const', 'if', 'else', 'for', 'in', 'return', 'true', 'false', 'cell', 'line', 'full']);
const ELEMENT_CTORS = new Set(['text', 'button', 'counter', 'image', 'box', 'grid', 'stage', 'sprite']);
const EVENT_CALLS = new Set(['onStart', 'onTap', 'onEvery', 'onFrame']);

interface FnSignature {
  params: { name: string; type: 'number' | 'string' | 'boolean'; defaultExpr: ts.Expression | undefined }[];
}

export interface LowerInput {
  files: { fileName: string; sourceFile: ts.SourceFile }[];
  inlineFns: Map<string, InlineFn>;
  options: CompileOptions;
  diagnostics: Diagnostic[];
}

interface Ctx {
  sf: ts.SourceFile;
  fileName: string;
  options: CompileOptions;
  diagnostics: Diagnostic[];
  inlineFns: Map<string, InlineFn>;
  fnSignatures: Map<string, FnSignature>;
  subs: Map<string, ts.Expression>;
  inlineDepth: number;
  /** Output statements hoisted out of element/event callbacks (e.g. `when` inside `box`). */
  hoisted: NSStmt[];
  /** Active loops for break/continue lowering. */
  loops: { breakTo: string; continueTo: string; continuePre?: NSStmt[] | undefined }[];
  /** Named object literals, used to resolve `text("x", opts)` style options. */
  objectLiterals: Map<string, ts.ObjectLiteralExpression>;
  /** Flattened object fields: `<var>` -> `{ <key>: <var>_<key> }`. */
  objectFields: Map<string, Map<string, string>>;
  tempCounter: { value: number };
}

function cloneCtx(ctx: Ctx, overrides: Partial<Ctx> = {}): Ctx {
  return { ...ctx, ...overrides };
}

function warn(ctx: Ctx, node: ts.Node, message: string) {
  ctx.diagnostics.push(makeDiagnostic(ctx.sf, node, message));
}

function fail(ctx: Ctx, node: ts.Node, message: string): never {
  const d = makeDiagnostic(ctx.sf, node, message);
  throw new Error(d.formatted);
}

function textOf(ctx: Ctx, node: ts.Node): string {
  if (node.pos >= 0 && node.end >= 0) {
    try { return node.getText(ctx.sf); } catch { /* synthetic node */ }
  }
  return ts.createPrinter().printNode(ts.EmitHint.Unspecified, node, ctx.sf);
}

function tempName(ctx: Ctx, hint = 'tmp'): string {
  ctx.tempCounter.value++;
  return `__${hint}_${ctx.tempCounter.value}`;
}

function commentsOf(ctx: Ctx, node: ts.Node): string[] | undefined {
  if (!ctx.options.preserveComments || node.pos < 0) return undefined;
  const ranges = ts.getLeadingCommentRanges(ctx.sf.text, node.getFullStart()) ?? [];
  const comments: string[] = [];
  for (const r of ranges) {
    if (r.kind !== ts.SyntaxKind.SingleLineCommentTrivia) continue;
    const text = ctx.sf.text.slice(r.pos, r.end).trim();
    // Skip leading file/triple-slash directive comments attached to imports.
    if (text.startsWith('///')) continue;
    comments.push(text);
  }
  return comments.length ? comments : undefined;
}

function attach<T extends NSStmt>(node: T, ctx: Ctx, tsNode: ts.Node): T {
  const comments = commentsOf(ctx, tsNode);
  if (comments) node.comments = comments;
  return node;
}

function attachFirst(stmts: NSStmt[], ctx: Ctx, tsNode: ts.Node): NSStmt[] {
  if (stmts.length === 0) return stmts;
  const comments = commentsOf(ctx, tsNode);
  if (comments) stmts[0]!.comments = [...(stmts[0]!.comments ?? []), ...comments];
  return stmts;
}

/** Lowers all normalized modules into a single NorthScript statement stream. */
export function lowerProgram(input: LowerInput): NSStmt[] {
  const fnSignatures = new Map<string, FnSignature>();
  for (const { sourceFile } of input.files) {
    for (const stmt of sourceFile.statements) {
      if (!ts.isFunctionDeclaration(stmt) || !stmt.name) continue;
      const params = stmt.parameters.map((p, i) => {
        const name = ts.isIdentifier(p.name) ? p.name.text : `__arg_${i}`;
        return {
          name,
          type: typeFromAnnotation(p.type) ?? inferParamType(p.initializer),
          defaultExpr: p.initializer,
        };
      });
      fnSignatures.set(stmt.name.text, { params });
    }
  }

  const objectLiterals = new Map<string, ts.ObjectLiteralExpression>();
  const objectFields = new Map<string, Map<string, string>>();
  for (const { sourceFile } of input.files) {
    const collect = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
          && node.initializer && unwrapExpression(node.initializer)
          && ts.isObjectLiteralExpression(unwrapExpression(node.initializer))) {
        const name = node.name.text;
        const obj = unwrapExpression(node.initializer) as ts.ObjectLiteralExpression;
        objectLiterals.set(name, obj);
        const fields = new Map<string, string>();
        const walk = (o: ts.ObjectLiteralExpression, prefix: string) => {
          for (const p of o.properties) {
            if (!ts.isPropertyAssignment(p) || (!ts.isIdentifier(p.name) && !ts.isStringLiteral(p.name))) continue;
            const flat = `${prefix}_${p.name.text}`;
            fields.set(p.name.text, flat);
            const nested = unwrapExpression(p.initializer);
            if (nested && ts.isObjectLiteralExpression(nested)) walk(nested, flat);
          }
        };
        walk(obj, name);
        objectFields.set(name, fields);
      }
      ts.forEachChild(node, collect);
    };
    collect(sourceFile);
  }

  const out: NSStmt[] = [];
  const tempCounter = { value: 0 };
  for (const { fileName, sourceFile } of input.files) {
    const ctx: Ctx = {
      sf: sourceFile,
      fileName,
      options: input.options,
      diagnostics: input.diagnostics,
      inlineFns: input.inlineFns,
      fnSignatures,
      subs: new Map(),
      inlineDepth: 0,
      hoisted: [],
      loops: [],
      objectLiterals,
      objectFields,
      tempCounter,
    };
    for (const stmt of sourceFile.statements) {
      const emitted = lowerStatement(stmt, ctx);
      out.push(...emitted);
      if (ctx.hoisted.length) {
        out.push(...ctx.hoisted);
        ctx.hoisted = [];
      }
    }
  }
  return out;
}

/** Removes transparent type/parenthesis wrappers around an expression. */
function unwrapExpression(expr: ts.Expression): ts.Expression {
  let e = expr;
  while (true) {
    if (ts.isParenthesizedExpression(e)) { e = e.expression; continue; }
    if (ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e)
        || ts.isNonNullExpression(e)) { e = e.expression; continue; }
    return e;
  }
}

function typeFromAnnotation(type: ts.TypeNode | undefined): 'number' | 'string' | 'boolean' | undefined {
  if (!type) return undefined;
  if (type.kind === ts.SyntaxKind.NumberKeyword) return 'number';
  if (type.kind === ts.SyntaxKind.StringKeyword) return 'string';
  if (type.kind === ts.SyntaxKind.BooleanKeyword) return 'boolean';
  if (ts.isParenthesizedTypeNode(type)) return typeFromAnnotation(type.type);
  if (ts.isUnionTypeNode(type)) {
    const types = type.types.map(t => typeFromAnnotation(t));
    const defined = types.filter((t): t is 'number' | 'string' | 'boolean' => t !== undefined);
    if (defined.length > 0 && defined.every(t => t === defined[0])) return defined[0];
  }
  return undefined;
}

function inferParamType(init: ts.Expression | undefined): 'number' | 'string' | 'boolean' {
  if (init && ts.isStringLiteral(init)) return 'string';
  if (init && (init.kind === ts.SyntaxKind.TrueKeyword || init.kind === ts.SyntaxKind.FalseKeyword)) return 'boolean';
  return 'number';
}

function lowerStatements(statements: readonly ts.Statement[], ctx: Ctx): NSStmt[] {
  const out: NSStmt[] = [];
  for (const s of statements) out.push(...lowerStatement(s, ctx));
  return out;
}

function lowerStatement(node: ts.Statement, ctx: Ctx): NSStmt[] {
  // Type-only / module syntax has been erased by the normalize pass.
  if (
    ts.isEmptyStatement(node) ||
    ts.isImportDeclaration(node) ||
    ts.isExportDeclaration(node) ||
    ts.isImportEqualsDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isModuleDeclaration(node) ||
    ts.isEnumDeclaration(node)
  ) return [];

  if (ts.isBlock(node)) return lowerStatements(node.statements, ctx);

  if (ts.isVariableStatement(node)) return attachFirst(lowerVarStatement(node, ctx), ctx, node);

  if (ts.isFunctionDeclaration(node)) {
    const emitted = lowerFunctionDeclaration(node, ctx);
    return attachFirst(emitted, ctx, node);
  }

  if (ts.isExpressionStatement(node)) return attachFirst(lowerExpressionStatement(node, ctx), ctx, node);

  if (ts.isIfStatement(node)) {
    const cond = lowerExpr(node.expression, ctx);
    const then = lowerStatement(node.thenStatement, ctx);
    const elseBranch = node.elseStatement ? lowerStatement(node.elseStatement, ctx) : undefined;
    return [attach({ kind: 'if', cond, then, else: elseBranch }, ctx, node)];
  }

  if (ts.isForInStatement(node)) {
    warn(ctx, node, 'for..in is not supported in NorthScript (use for..of over an array instead)');
    return [];
  }
  if (ts.isForOfStatement(node)) return attachFirst(lowerForOf(node, ctx), ctx, node);
  if (ts.isForStatement(node)) return attachFirst(lowerFor(node, ctx), ctx, node);
  if (ts.isWhileStatement(node)) return attachFirst(lowerWhile(node, ctx), ctx, node);
  if (ts.isDoStatement(node)) return attachFirst(lowerDo(node, ctx), ctx, node);
  if (ts.isSwitchStatement(node)) return attachFirst(lowerSwitch(node, ctx), ctx, node);

  if (ts.isReturnStatement(node)) {
    if (node.expression) {
      fail(ctx, node, 'NorthScript does not support return values (only single-expression functions may return a value, and they are inlined)');
    }
    return [attach({ kind: 'return' }, ctx, node)];
  }

  if (ts.isBreakStatement(node) || ts.isContinueStatement(node)) {
    if (node.label) warn(ctx, node, 'labeled break/continue is not supported');
    const isBreak = ts.isBreakStatement(node);
    const loop = ctx.loops[ctx.loops.length - 1];
    if (!loop) {
      warn(ctx, node, `'${isBreak ? 'break' : 'continue'}' outside a loop is ignored`);
      return [];
    }
    const target = isBreak ? loop.breakTo : loop.continueTo;
    if (isBreak) return [attach({ kind: 'return' }, ctx, node)];
    return attachFirst([
      ...(loop.continuePre ?? []),
      { kind: 'expr', expr: { kind: 'call', callee: target, args: [] } },
      { kind: 'return' },
    ], ctx, node);
  }

  if (ts.isTryStatement(node)) {
    warn(ctx, node, 'try/catch/finally is not supported in NorthScript; only the try block is emitted');
    return lowerStatement(node.tryBlock, ctx);
  }

  if (ts.isThrowStatement(node)) {
    warn(ctx, node, 'throw is not supported in NorthScript');
    return [];
  }

  if (ts.isLabeledStatement(node)) {
    warn(ctx, node, 'labeled statements are not supported (label ignored)');
    return lowerStatement(node.statement, ctx);
  }

  warn(ctx, node, `Unsupported statement: ${ts.SyntaxKind[node.kind]}`);
  return [];
}

// -------------------- Declarations --------------------

function lowerFunctionDeclaration(node: ts.FunctionDeclaration, ctx: Ctx): NSStmt[] {
  if (!node.name || !node.body) return [];
  const name = node.name.text;
  if (RESERVED.has(name)) fail(ctx, node.name, `Function name '${name}' is reserved`);
  if (ctx.inlineFns.has(name)) return []; // inlined at call sites

  const params: NSParam[] = [];
  const prologue: NSStmt[] = [];
  for (let i = 0; i < node.parameters.length; i++) {
    const p = node.parameters[i]!;
    if (ts.isIdentifier(p.name)) {
      const type = typeFromAnnotation(p.type) ?? inferParamType(p.initializer);
      params.push({ name: p.name.text, type });
      if (p.initializer) warn(ctx, p, `default parameter '${p.name.text}' is only applied at call sites`);
      continue;
    }
    // Destructured parameter: introduce a positional parameter and destructure it.
    const argName = `__arg_${i}`;
    params.push({ name: argName, type: 'number' });
    prologue.push(...destructureBinding(p.name, ident(argName), ctx, node));
  }

  const body = lowerStatements(node.body.statements, ctx);
  return [{ kind: 'fn', name, params, body: [...prologue, ...body] }];
}

function tryLowerFunctionVariable(name: string, init: ts.Expression, ctx: Ctx): NSStmt[] | null {
  if (!ts.isArrowFunction(init) && !ts.isFunctionExpression(init)) return null;
  const params: string[] = [];
  for (const p of init.parameters) {
    if (!ts.isIdentifier(p.name)) {
      warn(ctx, p, 'destructured parameters in function expressions are not supported');
      return null;
    }
    params.push(p.name.text);
  }

  // Single-expression arrow or single `return <expr>` body -> inline function.
  let inlineExpr: ts.Expression | undefined;
  if (!ts.isBlock(init.body)) {
    inlineExpr = init.body;
  } else {
    const stmts = init.body.statements.filter(s => !ts.isEmptyStatement(s));
    if (stmts.length === 1 && ts.isReturnStatement(stmts[0]!) && stmts[0]!.expression) {
      inlineExpr = stmts[0]!.expression;
    }
  }
  if (inlineExpr) {
    ctx.inlineFns.set(name, { params, expr: inlineExpr });
    return [];
  }

  // Void function expression -> `fn <name>(...) { ... }`.
  if (!ts.isBlock(init.body)) return null;
  const decl = ts.factory.createFunctionDeclaration(
    undefined, undefined, ts.factory.createIdentifier(name),
    undefined, init.parameters, undefined, init.body,
  );
  ctx.fnSignatures.set(name, {
    params: init.parameters.map((p, i) => ({
      name: ts.isIdentifier(p.name) ? p.name.text : `__arg_${i}`,
      type: typeFromAnnotation(p.type) ?? inferParamType(p.initializer),
      defaultExpr: p.initializer,
    })),
  });
  return lowerFunctionDeclaration(decl, ctx);
}

function lowerVarStatement(node: ts.VariableStatement, ctx: Ctx): NSStmt[] {
  const isConst = (node.declarationList.flags & ts.NodeFlags.Const) !== 0;
  const out: NSStmt[] = [];
  for (const decl of node.declarationList.declarations) {
    if (!decl.initializer) {
      warn(ctx, decl, `uninitialized variable '${textOf(ctx, decl)}' is ignored`);
      continue;
    }
    if (ts.isIdentifier(decl.name)) {
      const name = decl.name.text;
      if (RESERVED.has(name)) fail(ctx, decl.name, `Variable name '${name}' is reserved`);
      const asFn = tryLowerFunctionVariable(name, decl.initializer, ctx);
      if (asFn) {
        out.push(...asFn);
        continue;
      }
      const pre: NSStmt[] = [];
      const hoistedInit = hoistConditionals(decl.initializer, ctx, pre);
      const named = tryNamedElement(name, hoistedInit, ctx);
      if (named) {
        out.push(...pre, ...named);
        continue;
      }
      const rawInit = unwrapExpression(hoistedInit);
      if (ts.isObjectLiteralExpression(rawInit)) {
        out.push(...pre, ...lowerObjectVariable(name, isConst, rawInit, ctx, decl));
        continue;
      }
      const { expr, pre: innerPre } = lowerExprStmts(hoistedInit, ctx);
      out.push(...pre, ...innerPre, { kind: 'var', decl: isConst ? 'const' : 'let', name, init: expr });
      continue;
    }
    const { expr, pre } = lowerExprStmts(decl.initializer, ctx);
    const rawInit = unwrapExpression(decl.initializer);
    const bindSource = ts.isIdentifier(rawInit) && ctx.objectFields.has(rawInit.text)
      ? flattenObjectRef(rawInit.text, ctx)
      : expr;
    const bindings = destructureBinding(decl.name, bindSource, ctx, decl, pre);
    out.push(...pre, ...bindings);
  }
  return out;
}

/** Object literals are lowered into flat `<var>_<key>` variables (NorthScript has no runtime objects). */
function lowerObjectVariable(
  name: string,
  isConst: boolean,
  obj: ts.ObjectLiteralExpression,
  ctx: Ctx,
  origin: ts.Node,
): NSStmt[] {
  const out: NSStmt[] = [];
  const emit = (o: ts.ObjectLiteralExpression, prefix: string) => {
    for (const p of o.properties) {
      if (!ts.isPropertyAssignment(p) || (!ts.isIdentifier(p.name) && !ts.isStringLiteral(p.name))) {
        warn(ctx, p, 'unsupported object literal member');
        continue;
      }
      const flat = `${prefix}_${p.name.text}`;
      const nested = unwrapExpression(p.initializer);
      if (ts.isObjectLiteralExpression(nested)) {
        emit(nested, flat);
        continue;
      }
      const { expr, pre } = lowerExprStmts(p.initializer, ctx);
      out.push(...pre, { kind: 'var', decl: isConst ? 'const' : 'let', name: flat, init: expr });
    }
  };
  if (obj.properties.length === 0) warn(ctx, origin, `empty object literal '${name}' is ignored`);
  emit(obj, name);
  return out;
}

/** Rebuilds a synthetic NS object expression from flattened `<var>_<key>` variables. */
function flattenObjectRef(name: string, ctx: Ctx): NSExpr {
  const fields = ctx.objectFields.get(name)!;
  const build = (prefix: string): { key: string; value: NSExpr }[] => {
    const props: { key: string; value: NSExpr }[] = [];
    const seen = new Set<string>();
    for (const [key, flat] of fields) {
      if (!flat.startsWith(`${prefix}_`)) continue;
      const tail = flat.slice(prefix.length + 1);
      const head = tail.split('_')[0]!;
      if (seen.has(head)) continue;
      seen.add(head);
      const childPrefix = `${prefix}_${head}`;
      const hasChildren = [...fields.values()].some(f => f.startsWith(`${childPrefix}_`));
      props.push({
        key: fields.has(`${prefix}_${key}`) ? key : head,
        value: hasChildren ? { kind: 'object', props: build(childPrefix) } : ident(childPrefix),
      });
    }
    return props;
  };
  return { kind: 'object', props: build(name) };
}

/** Resolves chained property access `cfg.a.b` against flattened object fields. */
function resolveObjectField(node: ts.PropertyAccessExpression, ctx: Ctx): string | undefined {
  const parts: string[] = [];
  let cur: ts.Expression = node;
  while (ts.isPropertyAccessExpression(cur)) {
    parts.unshift(cur.name.text);
    cur = cur.expression;
  }
  if (!ts.isIdentifier(cur)) return undefined;
  const base = cur.text;
  const fields = ctx.objectFields.get(base);
  if (!fields) return undefined;
  const flat = [base, ...parts].join('_');
  for (const value of fields.values()) if (value === flat) return value;
  return undefined;
}

function destructureBinding(
  pattern: ts.BindingName,
  source: NSExpr,
  ctx: Ctx,
  origin: ts.Node,
  pre: NSStmt[] = [],
): NSStmt[] {
  if (ts.isIdentifier(pattern)) {
    const name = pattern.text;
    if (RESERVED.has(name)) fail(ctx, pattern, `Variable name '${name}' is reserved`);
    return [{ kind: 'var', decl: 'let', name, init: source }];
  }

  const out: NSStmt[] = [];
  if (ts.isArrayBindingPattern(pattern)) {
    let arrSource = source;
    if (arrSource.kind === 'array') {
      const tmp = tempName(ctx, 'arr');
      pre.push({ kind: 'var', decl: 'const', name: tmp, init: arrSource });
      arrSource = ident(tmp);
    }
    for (let i = 0; i < pattern.elements.length; i++) {
      const el = pattern.elements[i]!;
      if (ts.isOmittedExpression(el)) continue;
      if (el.dotDotDotToken) {
        warn(ctx, el, 'rest elements in destructuring are not supported');
        continue;
      }
      const value: NSExpr = { kind: 'index', object: arrSource, index: lit(i + 1) };
      if (ts.isIdentifier(el.name) && el.initializer) {
        const guard = binary('<=', lit(i + 1), { kind: 'call', callee: 'len', args: [arrSource] });
        out.push({ kind: 'var', decl: 'let', name: el.name.text, init: lowerExpr(el.initializer, ctx) });
        out.push({
          kind: 'if',
          cond: guard,
          then: [{ kind: 'assign', op: '=', target: ident(el.name.text), value }],
        });
      } else {
        out.push(...destructureBinding(el.name, value, ctx, origin, pre));
      }
    }
    return out;
  }

  // Object binding pattern: resolve static object literals or flattened variables.
  if (source.kind === 'object') {
    for (const el of pattern.elements) {
      if (ts.isOmittedExpression(el) || el.dotDotDotToken) {
        warn(ctx, el, 'rest properties in destructuring are not supported');
        continue;
      }
      const key = el.propertyName && (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName))
        ? el.propertyName.text
        : ts.isIdentifier(el.name) ? el.name.text : null;
      if (key === null) continue;
      const prop = source.props.find(p => p.key === key);
      if (!prop) {
        warn(ctx, el, `property '${key}' not found in destructured object`);
        continue;
      }
      out.push(...destructureBinding(el.name, prop.value, ctx, origin, pre));
    }
    return out;
  }

  warn(ctx, origin, 'object destructuring requires a known object literal source in NorthScript');
  return out;
}

// -------------------- Statements / calls --------------------

function lowerExpressionStatement(node: ts.ExpressionStatement, ctx: Ctx): NSStmt[] {
  const expr = node.expression;

  const event = tryEventCall(expr, ctx);
  if (event) return [event];

  // Named element creation / box / stage as a standalone statement.
  if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) {
    const callee = expr.expression.text;
    const inl = ctx.inlineFns.get(callee);
    if (inl) {
      const subCtx = ctxWithSubs(ctx, inl, expr.arguments, expr);
      return lowerExpressionStatement(ts.factory.createExpressionStatement(inl.expr), subCtx);
    }
    if (callee === 'box' || callee === 'stage') {
      const element = tryElementCall(expr, ctx);
      if (element) return [element];
    }
  }

  // Prefix/postfix increment/decrement as statement.
  if (ts.isPrefixUnaryExpression(expr) || ts.isPostfixUnaryExpression(expr)) {
    const op = expr.operator;
    if (op === ts.SyntaxKind.PlusPlusToken || op === ts.SyntaxKind.MinusMinusToken) {
      const target = lowerExpr(expr.operand, ctx);
      const stmt: NSStmt = {
        kind: 'assign',
        op: op === ts.SyntaxKind.PlusPlusToken ? '+=' : '-=',
        target,
        value: lit(1),
      };
      return [stmt];
    }
  }

  // Assignment (including named element assignment inside box callbacks).
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (isAssignmentOp(op)) {
      const named = tryNamedElementAssignment(expr, ctx);
      if (named) return named;
      const { expr: value, pre } = lowerExprStmts(expr.right, ctx);
      const target = lowerExpr(expr.left, ctx);
      const opStr = ASSIGN_OPS[op]!;
      if (opStr === '&&=' || opStr === '||=') {
        warn(ctx, expr, `'${opStr}' is lowered using repeated evaluation of the left-hand side`);
        return [...pre, {
          kind: 'assign',
          op: '=',
          target,
          value: binary(opStr.slice(0, 2), target, value),
        }];
      }
      return [...pre, { kind: 'assign', op: opStr, target, value }];
    }
    if (op === ts.SyntaxKind.CommaToken) {
      return [...lowerExpressionStatement(ts.factory.createExpressionStatement(expr.left), ctx),
        ...lowerExpressionStatement(ts.factory.createExpressionStatement(expr.right), ctx)];
    }
  }

  const { expr: lowered, pre } = lowerExprStmts(expr, ctx);
  return [...pre, { kind: 'expr', expr: lowered }];
}

function isAssignmentOp(kind: ts.SyntaxKind): boolean {
  return kind in ASSIGN_OPS;
}

const ASSIGN_OPS: Partial<Record<ts.SyntaxKind, string>> = {
  [ts.SyntaxKind.EqualsToken]: '=',
  [ts.SyntaxKind.PlusEqualsToken]: '+=',
  [ts.SyntaxKind.MinusEqualsToken]: '-=',
  [ts.SyntaxKind.AsteriskEqualsToken]: '*=',
  [ts.SyntaxKind.SlashEqualsToken]: '/=',
  [ts.SyntaxKind.PercentEqualsToken]: '%=',
  [ts.SyntaxKind.AmpersandAmpersandEqualsToken]: '&&=',
  [ts.SyntaxKind.BarBarEqualsToken]: '||=',
  [ts.SyntaxKind.QuestionQuestionEqualsToken]: '||=',
};

function tryEventCall(expr: ts.Expression, ctx: Ctx): NSStmt | null {
  if (!ts.isCallExpression(expr) || !ts.isIdentifier(expr.expression)) return null;
  const name = resolveCallee(expr.expression.text, ctx);
  if (!EVENT_CALLS.has(name)) return null;
  const args = fillDefaultArgs(name, expr.arguments, ctx);

  if (name === 'onStart') {
    if (args.length < 1) fail(ctx, expr, 'onStart(handler) expects 1 argument');
    const body = lowerHandlerBody(args[0]!, [], ctx);
    return attach({ kind: 'when', event: 'start', args: [], body }, ctx, expr);
  }
  if (name === 'onTap') {
    if (args.length < 2) fail(ctx, expr, 'onTap(target, handler) expects 2 arguments');
    const target = lowerExpr(args[0]!, ctx);
    const { params, body } = lowerHandler(args[1]!, ctx);
    if (params.length > 1) fail(ctx, args[1]!, 'tap handler takes at most 1 parameter (the cell index)');
    return attach({
      kind: 'when', event: 'tap', args: [target], indexName: params[0], body,
    }, ctx, expr);
  }
  if (name === 'onEvery') {
    if (args.length < 2) fail(ctx, expr, 'onEvery(seconds, handler) expects 2 arguments');
    const sec = lowerExpr(args[0]!, ctx);
    const body = lowerHandlerBody(args[1]!, [], ctx);
    return attach({ kind: 'when', event: 'every', args: [sec], body }, ctx, expr);
  }
  if (name === 'onFrame') {
    if (args.length < 2) fail(ctx, expr, 'onFrame(fps, handler) expects 2 arguments');
    const fps = lowerExpr(args[0]!, ctx);
    const body = lowerHandlerBody(args[1]!, [], ctx);
    return attach({ kind: 'when', event: 'frame', args: [fps], body }, ctx, expr);
  }
  return null;
}

function lowerHandlerBody(node: ts.Expression, params: string[], ctx: Ctx): NSStmt[] {
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const inner = lowerHandler(node, ctx);
    if (inner.params.length > 0) fail(ctx, node, 'this event handler does not take parameters');
    return inner.body;
  }
  fail(ctx, node, 'Event handler must be an arrow function or function expression');
}

function lowerHandler(node: ts.Expression, ctx: Ctx): { params: string[]; body: NSStmt[] } {
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const params = node.parameters.map(p => {
      if (!ts.isIdentifier(p.name)) fail(ctx, p, 'Only simple handler parameters are supported');
      return p.name.text;
    });
    if (ts.isBlock(node.body)) {
      return { params, body: lowerStatements(node.body.statements, ctx) };
    }
    const { expr, pre } = lowerExprStmts(node.body, ctx);
    return { params, body: [...pre, { kind: 'expr', expr }] };
  }
  return { params: [], body: [{ kind: 'expr', expr: lowerExpr(node, ctx) }] };
}

function tryNamedElement(name: string, init: ts.Expression, ctx: Ctx): NSStmt[] | null {
  const resolved = resolveSubstituted(init, ctx);
  if (ts.isCallExpression(resolved) && ts.isIdentifier(resolved.expression)) {
    const callee = resolved.expression.text;
    const inl = ctx.inlineFns.get(callee);
    if (inl) {
      const subCtx = ctxWithSubs(ctx, inl, resolved.arguments, resolved);
      return tryNamedElement(name, inl.expr, subCtx);
    }
    const element = tryElementCall(resolved, ctx, name);
    if (element) return [element];
  }
  return null;
}

function tryNamedElementAssignment(expr: ts.BinaryExpression, ctx: Ctx): NSStmt[] | null {
  if (expr.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return null;
  if (!ts.isIdentifier(expr.left)) return null;
  const name = expr.left.text;
  if (RESERVED.has(name)) return null;
  return tryNamedElement(name, expr.right, ctx);
}

function tryElementCall(call: ts.CallExpression, ctx: Ctx, asName?: string): NSStmt | null {
  if (!ts.isIdentifier(call.expression)) return null;
  const ctor = call.expression.text;
  if (!ELEMENT_CTORS.has(ctor)) return null;

  if (ctor === 'text') {
    return { kind: 'element', ctor, args: lowerTextArgs(call.arguments, ctx), asName };
  }
  if (ctor === 'box' || ctor === 'stage') {
    const args = call.arguments.filter((a, i) => !(ctor === 'box' && i === call.arguments.length - 1 && isFunctionLike(a))
      && !(ctor === 'stage' && i === call.arguments.length - 1 && isFunctionLike(a)));
    const loweredArgs = args.map(a => lowerExpr(a, ctx));
    if (ctor === 'stage' && loweredArgs.length >= 3) loweredArgs[2] = wrapColor(loweredArgs[2]!);
    const callback = call.arguments[call.arguments.length - 1];
    const body = callback && isFunctionLike(callback) ? lowerElementBody(callback, ctx) : undefined;
    return { kind: 'element', ctor, args: loweredArgs, asName, body };
  }
  return { kind: 'element', ctor, args: call.arguments.map(a => lowerExpr(a, ctx)), asName };
}

function isFunctionLike(node: ts.Expression): boolean {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

function lowerElementBody(callback: ts.Expression, outer: Ctx): NSStmt[] {
  if (!isFunctionLike(callback)) fail(outer, callback, 'box()/stage() children must be an arrow function');
  const fn = callback as ts.ArrowFunction | ts.FunctionExpression;
  if (!ts.isBlock(fn.body)) {
    const { expr, pre } = lowerExprStmts(fn.body, outer);
    return [...pre, { kind: 'expr', expr }];
  }
  // NorthScript forbids `when` inside element blocks; hoist them to the enclosing level.
  const ctx = cloneCtx(outer, { hoisted: [] });
  const body: NSStmt[] = [];
  for (const stmt of fn.body.statements) {
    if (ts.isExpressionStatement(stmt)) {
      const ev = tryEventCall(stmt.expression, ctx);
      if (ev) {
        ctx.hoisted.push(ev);
        continue;
      }
    }
    body.push(...lowerStatement(stmt, ctx));
  }
  outer.hoisted.push(...ctx.hoisted);
  return body;
}

function lowerTextArgs(args: readonly ts.Expression[], ctx: Ctx): NSExpr[] {
  if (args.length === 0) fail(ctx, ts.factory.createCallExpression(ts.factory.createIdentifier('text'), undefined, []), 'text() requires at least 1 argument');
  const out = [lowerExpr(args[0]!, ctx)];
  if (args.length >= 2) {
    const optArg = args[1]!;
    const opt = ts.isIdentifier(optArg) && ctx.objectLiterals.has(optArg.text)
      ? ctx.objectLiterals.get(optArg.text)!
      : optArg;
    if (ts.isObjectLiteralExpression(opt)) {
      const props: { key: string; value: NSExpr }[] = [];
      for (const prop of opt.properties) {
        if (!ts.isPropertyAssignment(prop) || (!ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name))) {
          warn(ctx, prop, 'unsupported text() option');
          continue;
        }
        const key = prop.name.text;
        if (key === 'bold') props.push({ key, value: lowerExpr(prop.initializer, ctx) });
        else if (key === 'color') props.push({ key, value: wrapColor(lowerExpr(prop.initializer, ctx)) });
        else warn(ctx, prop, `unknown text() option '${key}'`);
      }
      if (props.length) out.push({ kind: 'object', props });
    } else {
      warn(ctx, opt, 'text() second argument should be an options object');
    }
  }
  return out;
}

function wrapColor(expr: NSExpr): NSExpr {
  if (expr.kind === 'call' && expr.callee === 'color') return expr;
  return { kind: 'call', callee: 'color', args: [expr] };
}

// -------------------- Loops & switch --------------------

/** True when `stmt` contains break/continue that targets the enclosing loop. */
function hasLoopControl(stmt: ts.Statement): boolean {
  let found = false;
  const walk = (node: ts.Node) => {
    if (found) return;
    if (ts.isBreakStatement(node) || ts.isContinueStatement(node)) { found = true; return; }
    // Nested loops and switches capture their own break/continue.
    if (node !== stmt && (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)
        || ts.isWhileStatement(node) || ts.isDoStatement(node) || ts.isSwitchStatement(node))) return;
    ts.forEachChild(node, walk);
  };
  walk(stmt);
  return found;
}

function lowerLoopBody(stmt: ts.Statement, ctx: Ctx): NSStmt[] {
  return lowerStatement(stmt, ctx);
}

function lowerLoopBodyWithControl(
  stmt: ts.Statement,
  ctx: Ctx,
  fnName: string,
  continuePre: NSStmt[],
): NSStmt[] {
  const loopCtx = cloneCtx(ctx, {
    loops: [...ctx.loops, { breakTo: fnName, continueTo: fnName, continuePre }],
  });
  return lowerStatement(stmt, loopCtx);
}

/** Emits a recursive helper function implementing a loop with break/continue. */
function emitRecursiveLoop(
  fnName: string,
  cond: NSExpr | null,
  body: NSStmt[],
  increment: NSStmt[],
  ctx: Ctx,
  origin: ts.Node,
  kind: string,
): NSStmt[] {
  warn(ctx, origin, `${kind} loop with break/continue is lowered via a recursive helper function`);
  const fnBody: NSStmt[] = [];
  if (cond) fnBody.push({
    kind: 'if',
    cond: { kind: 'unary', op: '!', expr: cond },
    then: [{ kind: 'return' }],
  });
  fnBody.push(...body, ...increment, { kind: 'expr', expr: { kind: 'call', callee: fnName, args: [] } });
  return [
    { kind: 'fn', name: fnName, params: [], body: fnBody },
    { kind: 'expr', expr: { kind: 'call', callee: fnName, args: [] } },
  ];
}

function forOfLoopVar(node: ts.ForOfStatement, ctx: Ctx): string {
  if (ts.isVariableDeclarationList(node.initializer)) {
    const decl = node.initializer.declarations[0];
    if (!decl || !ts.isIdentifier(decl.name)) fail(ctx, node, 'for-of loop variable must be a simple identifier');
    return decl.name.text;
  }
  if (ts.isIdentifier(node.initializer)) return node.initializer.text;
  fail(ctx, node, 'unsupported for-of initializer');
}

function lowerForOf(node: ts.ForOfStatement, ctx: Ctx): NSStmt[] {
  const name = forOfLoopVar(node, ctx);
  const iterable = resolveSubstituted(node.expression, ctx);
  const isRange = ts.isCallExpression(iterable) && ts.isIdentifier(iterable.expression)
    && (iterable.expression.text === 'range' || iterable.expression.text === '$range');
  if (isRange && iterArgs(iterable).length !== 2) fail(ctx, iterable, 'range(start, end) expects 2 arguments');

  const control = hasLoopControl(node.statement);

  if (isRange) {
    const start = lowerExpr(iterArgs(iterable)[0]!, ctx);
    const end = lowerExpr(iterArgs(iterable)[1]!, ctx);
    if (!control) return [{ kind: 'for', name, start, end, body: lowerLoopBody(node.statement, ctx) }];
    const idx = tempName(ctx, 'i');
    const fnName = tempName(ctx, 'loop');
    const inc: NSStmt[] = [{ kind: 'assign', op: '+=', target: ident(idx), value: lit(1) }];
    const body = lowerLoopBodyWithControl(node.statement, ctx, fnName, inc);
    return [
      { kind: 'var', decl: 'let', name: idx, init: start },
      ...emitRecursiveLoop(fnName, binary('<=', ident(idx), end), body, inc, ctx, node, 'for-of'),
    ];
  }

  // Array iteration: `for (const x of arr)` -> `for (__i in 1..len(arr)) { const x = arr[__i]; ... }`
  const iterableExpr = lowerExpr(node.expression, ctx);
  const idx = tempName(ctx, 'i');
  const pre: NSStmt[] = [];
  let elementSource = iterableExpr;
  if (iterableExpr.kind !== 'ident') {
    const arrVar = tempName(ctx, 'arr');
    pre.push({ kind: 'var', decl: 'const', name: arrVar, init: iterableExpr });
    elementSource = ident(arrVar);
  }
  const lenExpr: NSExpr = { kind: 'call', callee: 'len', args: [elementSource] };
  if (!control) {
    const body = lowerLoopBody(node.statement, ctx);
    return [
      ...pre,
      {
        kind: 'for',
        name: idx,
        start: lit(1),
        end: lenExpr,
        body: [
          { kind: 'var', decl: 'const', name, init: { kind: 'index', object: elementSource, index: ident(idx) } },
          ...body,
        ],
      },
    ];
  }
  const fnName = tempName(ctx, 'loop');
  const inc: NSStmt[] = [{ kind: 'assign', op: '+=', target: ident(idx), value: lit(1) }];
  const body: NSStmt[] = [
    { kind: 'var', decl: 'const', name, init: { kind: 'index', object: elementSource, index: ident(idx) } },
    ...lowerLoopBodyWithControl(node.statement, ctx, fnName, inc),
  ];
  return [
    ...pre,
    { kind: 'var', decl: 'let', name: idx, init: lit(1) },
    ...emitRecursiveLoop(fnName, binary('<=', ident(idx), lenExpr), body, inc, ctx, node, 'for-of'),
  ];
}

function iterArgs(call: ts.CallExpression): readonly ts.Expression[] {
  return call.arguments;
}

function lowerFor(node: ts.ForStatement, ctx: Ctx): NSStmt[] {
  const { initializer, condition, incrementor } = node;
  if (initializer && condition && incrementor
      && ts.isVariableDeclarationList(initializer) && initializer.declarations.length === 1) {
    const decl = initializer.declarations[0]!;
    if (ts.isIdentifier(decl.name) && decl.initializer
        && ts.isBinaryExpression(condition) && ts.isIdentifier(condition.left)
        && condition.left.text === decl.name.text) {
      const name = decl.name.text;
      const start = lowerExpr(decl.initializer, ctx);
      let end: NSExpr | undefined;
      const op = condition.operatorToken.kind;
      if (op === ts.SyntaxKind.LessThanEqualsToken) end = lowerExpr(condition.right, ctx);
      else if (op === ts.SyntaxKind.LessThanToken) end = binary('-', lowerExpr(condition.right, ctx), lit(1));
      if (end && isIncrementByOne(incrementor, name)) {
        if (!hasLoopControl(node.statement)) {
          return [{ kind: 'for', name, start, end, body: lowerLoopBody(node.statement, ctx) }];
        }
        const fnName = tempName(ctx, 'loop');
        const inc: NSStmt[] = lowerExpressionStatement(ts.factory.createExpressionStatement(incrementor), ctx);
        const body = lowerLoopBodyWithControl(node.statement, ctx, fnName, inc);
        return [
          { kind: 'var', decl: 'let', name, init: start },
          ...emitRecursiveLoop(fnName, binary('<=', ident(name), end), body, inc, ctx, node, 'for'),
        ];
      }
    }
  }
  return lowerGeneralLoop(
    initializer ? lowerForInitializer(initializer, ctx) : [],
    condition ? lowerExpr(condition, ctx) : null,
    incrementor ? lowerExpressionStatement(ts.factory.createExpressionStatement(incrementor), ctx) : [],
    node.statement,
    ctx,
    'for',
  );
}

function lowerForInitializer(init: ts.ForInitializer, ctx: Ctx): NSStmt[] {
  if (ts.isVariableDeclarationList(init)) {
    const isConst = (init.flags & ts.NodeFlags.Const) !== 0;
    const out: NSStmt[] = [];
    for (const d of init.declarations) {
      if (ts.isIdentifier(d.name) && d.initializer) {
        out.push({ kind: 'var', decl: isConst ? 'const' : 'let', name: d.name.text, init: lowerExpr(d.initializer, ctx) });
      } else if (d.initializer) {
        out.push(...destructureBinding(d.name, lowerExpr(d.initializer, ctx), ctx, d));
      }
    }
    return out;
  }
  return lowerExpressionStatement(ts.factory.createExpressionStatement(init), ctx);
}

function isIncrementByOne(expr: ts.Expression, name: string): boolean {
  if ((ts.isPrefixUnaryExpression(expr) || ts.isPostfixUnaryExpression(expr))
      && expr.operator === ts.SyntaxKind.PlusPlusToken
      && ts.isIdentifier(expr.operand) && expr.operand.text === name) return true;
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken
      && ts.isIdentifier(expr.left) && expr.left.text === name
      && ts.isNumericLiteral(expr.right) && Number(expr.right.text) === 1) return true;
  return false;
}

function lowerWhile(node: ts.WhileStatement, ctx: Ctx): NSStmt[] {
  return lowerGeneralLoop([], lowerExpr(node.expression, ctx), [], node.statement, ctx, 'while');
}

function lowerDo(node: ts.DoStatement, ctx: Ctx): NSStmt[] {
  const fnName = tempName(ctx, 'do');
  const loopCtx = cloneCtx(ctx, {
    loops: [...ctx.loops, { breakTo: fnName, continueTo: fnName }],
  });
  const body = lowerStatement(node.statement, loopCtx);
  const cond = lowerExpr(node.expression, ctx);
  warn(ctx, node, 'do-while loop is lowered via a recursive helper function');
  return [
    { kind: 'fn', name: fnName, params: [], body: [...body, { kind: 'if', cond, then: [{ kind: 'expr', expr: { kind: 'call', callee: fnName, args: [] } }] }] },
    { kind: 'expr', expr: { kind: 'call', callee: fnName, args: [] } },
  ];
}

function lowerGeneralLoop(
  init: NSStmt[],
  cond: NSExpr | null,
  increment: NSStmt[],
  bodyStmt: ts.Statement,
  ctx: Ctx,
  kind: string,
): NSStmt[] {
  const fnName = tempName(ctx, 'loop');
  return [
    ...init,
    ...emitRecursiveLoop(
      fnName,
      cond,
      lowerLoopBodyWithControl(bodyStmt, ctx, fnName, increment),
      increment,
      ctx,
      ts.factory.createIdentifier(kind),
      kind,
    ),
  ];
}

function lowerSwitch(node: ts.SwitchStatement, ctx: Ctx): NSStmt[] {
  const discriminant = lowerExpr(node.expression, ctx);
  const branches: { cond?: NSExpr; body: NSStmt[] }[] = [];
  let current: { cond?: NSExpr; body: NSStmt[] } | null = null;
  let hasDefault = false;

  for (const clause of node.caseBlock.clauses) {
    if (ts.isCaseClause(clause)) {
      current = { cond: binary('==', discriminant, lowerExpr(clause.expression, ctx)), body: [] };
      branches.push(current);
    } else {
      if (hasDefault) warn(ctx, clause, 'multiple default clauses are not supported');
      hasDefault = true;
      current = { body: [] };
      branches.push(current);
    }
    for (const stmt of clause.statements) {
      if (ts.isBreakStatement(stmt)) {
        if (current.body.length === 0) warn(ctx, stmt, 'empty case fallthrough is not supported');
        break;
      }
      current.body.push(...lowerStatement(stmt, ctx));
    }
  }

  let result: NSStmt[] | undefined;
  for (let i = branches.length - 1; i >= 0; i--) {
    const b = branches[i]!;
    result = b.cond
      ? [{ kind: 'if', cond: b.cond, then: b.body, else: result }]
      : b.body;
  }
  return result ?? [];
}

// -------------------- Expressions --------------------

interface ExprResult {
  expr: NSExpr;
  pre: NSStmt[];
}

function lowerExprStmts(node: ts.Expression, ctx: Ctx): ExprResult {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    const inl = ctx.inlineFns.get(node.expression.text);
    if (inl) return lowerExprStmtsFromInlined(node, inl, ctx);
  }
  const pre: NSStmt[] = [];
  const hoisted = hoistConditionals(node, ctx, pre);
  return { expr: lowerExpr(hoisted, ctx), pre };
}



function lowerExprStmtsFromInlined(call: ts.CallExpression, inl: InlineFn, ctx: Ctx): ExprResult {
  const subCtx = ctxWithSubs(ctx, inl, call.arguments, call);
  return lowerExprStmts(inl.expr, subCtx);
}

/** Replaces ternary expressions anywhere in an expression with temporary variables. */
function hoistConditionals(node: ts.Expression, ctx: Ctx, pre: NSStmt[]): ts.Expression {
  const f = ts.factory;
  const rec = (n: ts.Expression): ts.Expression => {
    if (ts.isConditionalExpression(n)) {
      const tmp = tempName(ctx, 'cond');
      const cond = lowerExprStmts(n.condition, ctx);
      const whenTrue = lowerExprStmts(n.whenTrue, ctx);
      const whenFalse = lowerExprStmts(n.whenFalse, ctx);
      pre.push(
        ...cond.pre,
        ...whenTrue.pre,
        ...whenFalse.pre,
        { kind: 'var', decl: 'let', name: tmp, init: lit(0) },
        {
          kind: 'if',
          cond: cond.expr,
          then: [{ kind: 'assign', op: '=', target: ident(tmp), value: whenTrue.expr }],
          else: [{ kind: 'assign', op: '=', target: ident(tmp), value: whenFalse.expr }],
        },
      );
      return f.createIdentifier(tmp);
    }
    if (ts.isParenthesizedExpression(n)) return f.updateParenthesizedExpression(n, rec(n.expression));
    if (ts.isBinaryExpression(n)) {
      return f.updateBinaryExpression(n, rec(n.left), n.operatorToken, rec(n.right));
    }
    if (ts.isPrefixUnaryExpression(n)) return f.updatePrefixUnaryExpression(n, rec(n.operand));
    if (ts.isPostfixUnaryExpression(n)) return f.updatePostfixUnaryExpression(n, rec(n.operand));
    if (ts.isCallExpression(n)) {
      return f.updateCallExpression(
        n, rec(n.expression), n.typeArguments,
        n.arguments.map(a => ts.isSpreadElement(a) ? a : rec(a)),
      );
    }
    if (ts.isElementAccessExpression(n)) {
      const obj = unwrapExpression(n.expression);
      if (ts.isArrayLiteralExpression(obj)) {
        // NorthScript cannot index an array literal directly; materialize it first.
        const arr = lowerExprStmts(obj, ctx);
        const tmp = tempName(ctx, 'arr');
        pre.push(...arr.pre, { kind: 'var', decl: 'const', name: tmp, init: arr.expr });
        return f.createElementAccessExpression(f.createIdentifier(tmp), rec(n.argumentExpression));
      }
      return f.updateElementAccessExpression(n, rec(n.expression), rec(n.argumentExpression));
    }
    if (ts.isPropertyAccessExpression(n)) return f.updatePropertyAccessExpression(n, rec(n.expression), n.name);
    if (ts.isArrayLiteralExpression(n)) {
      return f.updateArrayLiteralExpression(n, n.elements.map(e => ts.isSpreadElement(e) ? e : rec(e)));
    }
    if (ts.isObjectLiteralExpression(n)) {
      return f.updateObjectLiteralExpression(n, n.properties.map(p =>
        ts.isPropertyAssignment(p) ? f.updatePropertyAssignment(p, p.name, rec(p.initializer)) : p));
    }
    if (ts.isAsExpression(n)) return f.updateAsExpression(n, rec(n.expression), n.type);
    if (ts.isSatisfiesExpression(n)) return f.updateSatisfiesExpression(n, rec(n.expression), n.type);
    if (ts.isNonNullExpression(n)) return f.updateNonNullExpression(n, rec(n.expression));
    if (ts.isTypeAssertionExpression(n)) return f.updateTypeAssertion(n, n.type, rec(n.expression));
    return n;
  };
  return rec(node);
}

function lowerExpr(node: ts.Expression, ctx: Ctx): NSExpr {
  // Substitute parameters of inlined functions.
  const resolved = resolveSubstituted(node, ctx);
  if (resolved !== node) return lowerExpr(resolved, ctx);

  if (ts.isParenthesizedExpression(node)) {
    return { kind: 'paren', expr: lowerExpr(node.expression, ctx) };
  }
  if (ts.isIdentifier(node)) return ident(node.text);
  if (ts.isNumericLiteral(node)) {
    const text = node.text.replace(/_/g, '').replace(/n$/, '');
    const value = Number(text);
    if (!Number.isFinite(value)) fail(ctx, node, `invalid numeric literal '${node.text}'`);
    return lit(value);
  }
  if (ts.isBigIntLiteral(node)) {
    fail(ctx, node, 'BigInt literals are not supported in NorthScript');
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return lit(node.text);
  }
  if (ts.isTemplateExpression(node)) {
    return lowerTemplate(node, ctx);
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return lit(true);
  if (node.kind === ts.SyntaxKind.FalseKeyword) return lit(false);
  if (node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.UndefinedKeyword) {
    warn(ctx, node, 'null/undefined is approximated as an empty string (NorthScript has no null)');
    return lit('');
  }
  if (ts.isVoidExpression(node)) {
    warn(ctx, node, 'void is not supported; expression evaluated as empty string');
    return lit('');
  }

  if (ts.isPrefixUnaryExpression(node)) {
    return lowerPrefixUnary(node, ctx);
  }
  if (ts.isPostfixUnaryExpression(node)) {
    warn(ctx, node, 'postfix ++/-- in an expression is approximated with +1/-1');
    const op = node.operator === ts.SyntaxKind.PlusPlusToken ? '+' : '-';
    return binary(op, lowerExpr(node.operand, ctx), lit(1));
  }
  if (ts.isBinaryExpression(node)) {
    return lowerBinary(node, ctx);
  }
  if (ts.isConditionalExpression(node)) {
    fail(ctx, node, 'ternary expressions must be in a variable initializer, assignment, or statement');
  }
  if (ts.isElementAccessExpression(node)) {
    return {
      kind: 'index',
      object: lowerExpr(node.expression, ctx),
      index: lowerExpr(node.argumentExpression, ctx),
    };
  }
  if (ts.isPropertyAccessExpression(node)) {
    return lowerPropertyAccess(node, ctx);
  }
  if (ts.isArrayLiteralExpression(node)) {
    const items: NSExpr[] = [];
    for (const el of node.elements) {
      if (ts.isSpreadElement(el)) {
        warn(ctx, el, 'spread in array literals is not supported');
        continue;
      }
      items.push(lowerExpr(el, ctx));
    }
    return { kind: 'array', items };
  }
  if (ts.isObjectLiteralExpression(node)) {
    const props: { key: string; value: NSExpr }[] = [];
    for (const p of node.properties) {
      if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
        props.push({ key: p.name.text, value: lowerExpr(p.initializer, ctx) });
      } else if (ts.isShorthandPropertyAssignment(p)) {
        props.push({ key: p.name.text, value: ident(resolveLocalIdentifier(p.name.text, ctx)) });
      } else {
        fail(ctx, p, 'unsupported object literal member');
      }
    }
    return { kind: 'object', props };
  }
  if (ts.isCallExpression(node)) return lowerCall(node, ctx);
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node)
      || ts.isNonNullExpression(node)) {
    return lowerExpr(node.expression, ctx);
  }
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    fail(ctx, node, 'inline function expressions are only supported as event/box handlers');
  }
  if (ts.isTypeOfExpression(node)) fail(ctx, node, 'typeof is not supported in NorthScript');
  if (ts.isAwaitExpression(node)) fail(ctx, node, 'await is not supported in NorthScript');
  if (ts.isYieldExpression(node)) fail(ctx, node, 'yield is not supported in NorthScript');
  if (ts.isNewExpression(node)) fail(ctx, node, 'new is not supported in NorthScript');
  if (ts.isTaggedTemplateExpression(node)) fail(ctx, node, 'tagged templates are not supported in NorthScript');
  if (ts.isDeleteExpression(node)) fail(ctx, node, 'delete is not supported in NorthScript');

  fail(ctx, node, `Unsupported expression: ${ts.SyntaxKind[node.kind]} (${textOf(ctx, node).slice(0, 40)})`);
}

function lowerPrefixUnary(node: ts.PrefixUnaryExpression, ctx: Ctx): NSExpr {
  switch (node.operator) {
    case ts.SyntaxKind.MinusToken:
      return { kind: 'unary', op: '-', expr: lowerUnaryOperand(node.operand, ctx) };
    case ts.SyntaxKind.PlusToken:
      return lowerExpr(node.operand, ctx);
    case ts.SyntaxKind.ExclamationToken:
      return { kind: 'unary', op: '!', expr: lowerUnaryOperand(node.operand, ctx) };
    case ts.SyntaxKind.PlusPlusToken:
    case ts.SyntaxKind.MinusMinusToken: {
      warn(ctx, node, '++/-- inside an expression is approximated with +1/-1');
      const op = node.operator === ts.SyntaxKind.PlusPlusToken ? '+' : '-';
      return binary(op, lowerExpr(node.operand, ctx), lit(1));
    }
    case ts.SyntaxKind.TildeToken:
      fail(ctx, node, 'bitwise operators are not supported in NorthScript');
    default:
      fail(ctx, node, `Unsupported unary operator: ${ts.SyntaxKind[node.operator]}`);
  }
}

function lowerUnaryOperand(node: ts.Expression, ctx: Ctx): NSExpr {
  const expr = lowerExpr(node, ctx);
  if (expr.kind === 'lit' || expr.kind === 'ident' || expr.kind === 'paren'
      || expr.kind === 'call' || expr.kind === 'index') return expr;
  return { kind: 'paren', expr };
}

function lowerTemplate(node: ts.TemplateExpression, ctx: Ctx): NSExpr {
  const parts: NSExpr[] = [];
  if (node.head.text.length > 0) parts.push(lit(node.head.text));
  for (const span of node.templateSpans) {
    const expr = lowerExpr(span.expression, ctx);
    parts.push(expr.kind === 'binary' || expr.kind === 'unary' ? { kind: 'paren', expr } : expr);
    if (span.literal.text.length > 0) parts.push(lit(span.literal.text));
  }
  if (parts.length === 0) return lit('');
  if (parts.length === 1) return parts[0]!;
  // Ensure string concatenation: if first part is an expression, prefix with "".
  if (parts[0]!.kind !== 'lit' || typeof parts[0]!.value !== 'string') parts.unshift(lit(''));
  return parts.reduce((acc, p) => binary('+', acc, p));
}

const BIN_OPS: Partial<Record<ts.SyntaxKind, string>> = {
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
  [ts.SyntaxKind.QuestionQuestionToken]: '||',
  [ts.SyntaxKind.CommaToken]: ',',
};

function lowerBinary(node: ts.BinaryExpression, ctx: Ctx): NSExpr {
  const kind = node.operatorToken.kind;
  if (isAssignmentOp(kind)) {
    warn(ctx, node, 'assignment expressions are not supported (use assignment statements)');
    const op = ASSIGN_OPS[kind]!;
    const left = lowerExpr(node.left, ctx);
    const right = lowerExpr(node.right, ctx);
    return op === '=' ? right : binary(op.slice(0, 2), left, right);
  }
  const op = BIN_OPS[kind];
  if (!op) fail(ctx, node, `operator '${ts.SyntaxKind[kind]}' is not supported in NorthScript`);
  return binary(op, lowerExpr(node.left, ctx), lowerExpr(node.right, ctx));
}

const MATH_ALIASES: Record<string, string> = {
  random: 'random',
  min: 'min',
  max: 'max',
  abs: 'abs',
};

function lowerPropertyAccess(node: ts.PropertyAccessExpression, ctx: Ctx): NSExpr {
  const field = resolveObjectField(node, ctx);
  if (field) return ident(field);
  if (ts.isIdentifier(node.expression) && node.expression.text === 'Math') {
    const alias = MATH_ALIASES[node.name.text];
    if (alias) return ident(alias);
  }
  fail(ctx, node, `Property access is not supported in NorthScript: ${textOf(ctx, node)}`);
}

function lowerCall(node: ts.CallExpression, ctx: Ctx): NSExpr {
  if (!ts.isIdentifier(node.expression)) {
    fail(ctx, node, `Method calls are not supported: ${textOf(ctx, node).slice(0, 60)}`);
  }
  const name = resolveCallee(node.expression.text, ctx);
  const inl = ctx.inlineFns.get(name);
  if (inl) {
    if (ctx.inlineDepth >= 16) fail(ctx, node, 'recursive inline function expansion is not supported');
    const subCtx = ctxWithSubs(ctx, inl, node.arguments, node);
    return lowerExpr(inl.expr, { ...subCtx, inlineDepth: ctx.inlineDepth + 1 });
  }

  const args = fillDefaultArgs(name, node.arguments, ctx).map(a => lowerExpr(a, ctx));
  if (name === 'text') {
    return { kind: 'call', callee: name, args: lowerTextArgs(node.arguments, ctx) };
  }
  if (name === 'stage') {
    const call = tryElementCall(node, ctx);
    if (call && call.kind === 'element') {
      return { kind: 'call', callee: 'stage', args: call.args };
    }
  }
  return { kind: 'call', callee: name, args };
}

function resolveLocalIdentifier(name: string, ctx: Ctx): string {
  return ctx.subs.has(name) ? name : name;
}

function resolveCallee(name: string, ctx: Ctx): string {
  const sub = ctx.subs.get(name);
  if (sub && ts.isIdentifier(sub)) return sub.text;
  return name;
}

function resolveSubstituted(node: ts.Expression, ctx: Ctx): ts.Expression {
  if (ts.isIdentifier(node)) return ctx.subs.get(node.text) ?? node;
  return node;
}

function ctxWithSubs(ctx: Ctx, inl: InlineFn, args: readonly ts.Expression[], callNode: ts.Node): Ctx {
  if (args.length !== inl.params.length) {
    fail(ctx, callNode, `Function expects ${inl.params.length} argument(s), got ${args.length}`);
  }
  const subs = new Map(ctx.subs);
  for (let i = 0; i < inl.params.length; i++) {
    subs.set(inl.params[i]!, args[i]!);
  }
  return cloneCtx(ctx, { subs });
}

function fillDefaultArgs(name: string, args: readonly ts.Expression[], ctx: Ctx): ts.Expression[] {
  const sig = ctx.fnSignatures.get(name);
  if (!sig) return [...args];
  const out = [...args];
  for (let i = out.length; i < sig.params.length; i++) {
    const def = sig.params[i]!.defaultExpr;
    if (def) out.push(def);
    else warn(ctx, ts.factory.createIdentifier(name), `missing argument '${sig.params[i]!.name}' for function '${name}'`);
  }
  return out;
}
