import ts from 'typescript';
import { makeDiagnostic, type Diagnostic } from './host.js';

/**
 * Compiler API transformer that lowers simple ES/TS classes into flat
 * NorthScript-friendly `const` fields and `fn` methods.
 *
 * Each `new C(...)` site gets an instance prefix (the variable name when
 * directly assigned, otherwise a generated name). `this.x` becomes
 * `<prefix>_x` and `this.m(...)` becomes `<prefix>_m(...)`.
 */

interface ClassField {
  name: string;
  init?: ts.Expression | undefined;
  isStatic: boolean;
}

interface ClassMethod {
  name: string;
  params: ts.NodeArray<ts.ParameterDeclaration>;
  body: ts.Block;
  isStatic: boolean;
}

interface ParamProperty {
  name: string;
  index: number;
}

interface ClassInfo {
  name: string;
  fields: ClassField[];
  ctor?: { params: ts.NodeArray<ts.ParameterDeclaration>; body: ts.Block; paramProps: ParamProperty[] } | undefined;
  methods: ClassMethod[];
}

interface Instantiation {
  className: string;
  prefix: string;
  args: readonly ts.Expression[];
}

interface State {
  classes: Map<string, ClassInfo>;
  instantiations: Instantiation[];
  staticPrefixes: Set<string>;
  warn: (node: ts.Node, msg: string) => void;
}

export function createClassLoweringTransformer(sf: ts.SourceFile, diagnostics: Diagnostic[]): ts.TransformerFactory<ts.SourceFile> {
  return (context: ts.TransformationContext) => {
    const f = context.factory;
    const warn = (node: ts.Node, msg: string) => diagnostics.push(makeDiagnostic(sf, node, msg));
    const classes = new Map<string, ClassInfo>();

    for (const decl of sf.statements.filter(ts.isClassDeclaration)) {
      const info = analyzeClass(decl);
      if (info) classes.set(info.name, info);
      else warn(decl, `class '${decl.name?.text ?? '<anonymous>'}' is not supported and was skipped`);
    }
    if (classes.size === 0) return (sourceFile: ts.SourceFile) => sourceFile;

    const state: State = { classes, instantiations: [], staticPrefixes: new Set(classes.keys()), warn };
    let generated = 0;

    // Pass 1: collect `new C(...)` sites and assign instance prefixes.
    const scan = (node: ts.Node, varName?: string) => {
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)
          && classes.has(node.expression.text)) {
        generated++;
        state.instantiations.push({
          className: node.expression.text,
          prefix: varName ?? `__${node.expression.text}_${generated}`,
          args: node.arguments ?? [],
        });
      }
      ts.forEachChild(node, child => {
        if (ts.isVariableDeclaration(child) && ts.isIdentifier(child.name)
            && child.initializer && ts.isNewExpression(child.initializer)) {
          scan(child.initializer, child.name.text);
        } else {
          scan(child);
        }
      });
    };
    scan(sf);

    const emittedFns: ts.Statement[] = [];
    const emittedVars: ts.Statement[] = [];
    const hoisted: ts.Statement[] = [];

    const fieldDeclarations = (info: ClassInfo, prefix: string, staticOnly: boolean): ts.Statement[] =>
      info.fields.filter(field => field.isStatic === staticOnly).map(field =>
        f.createVariableStatement(
          undefined,
          f.createVariableDeclarationList(
            [f.createVariableDeclaration(
              `${prefix}_${field.name}`, undefined, undefined,
              rewriteThis(field.init, prefix, state, f, context) ?? f.createNumericLiteral(0),
            )],
            ts.NodeFlags.Let,
          ),
        ),
      );

    const emitMembers = (info: ClassInfo, prefix: string, staticOnly: boolean) => {
      if (staticOnly) emittedVars.push(...fieldDeclarations(info, prefix, true));
      for (const method of info.methods) {
        if (method.isStatic !== staticOnly) continue;
        emittedFns.push(f.createFunctionDeclaration(
          undefined, undefined, `${prefix}_${method.name}`, undefined,
          method.params.map(p => cloneParam(p, f)), undefined,
          rewriteThisBlock(method.body, prefix, state, f, context),
        ));
      }
      if (!staticOnly && info.ctor) {
        const body: ts.Statement[] = [];
        for (const pp of info.ctor.paramProps) {
          const p = info.ctor.params[pp.index]!;
          const pname = ts.isIdentifier(p.name) ? p.name.text : `__arg_${pp.index}`;
          body.push(f.createExpressionStatement(f.createBinaryExpression(
            f.createIdentifier(`${prefix}_${pp.name}`),
            ts.SyntaxKind.EqualsToken,
            f.createIdentifier(pname),
          )));
        }
        body.push(...rewriteThisBlock(info.ctor.body, prefix, state, f, context).statements);
        emittedFns.push(f.createFunctionDeclaration(
          undefined, undefined, `${prefix}_init`, undefined,
          info.ctor.params.map(p => cloneParam(p, f)), undefined,
          f.createBlock(body),
        ));
      }
    };

    for (const info of classes.values()) emitMembers(info, info.name, true);
    for (const inst of state.instantiations) emitMembers(state.classes.get(inst.className)!, inst.prefix, false);

    const instantiationOf = (args: readonly ts.Expression[]): Instantiation | undefined =>
      state.instantiations.find(i => i.args === args);

    const prefixes = new Set(state.instantiations.map(i => i.prefix));
    const staticPrefixes = state.staticPrefixes;

    const newClassOf = (expr: ts.Expression): Instantiation | undefined => {
      if (!ts.isNewExpression(expr) || !ts.isIdentifier(expr.expression)) return undefined;
      if (!classes.has(expr.expression.text)) return undefined;
      return instantiationOf(expr.arguments ?? []);
    };

    const visit = (node: ts.Node): ts.Node | undefined => {
      if (ts.isClassDeclaration(node)) return undefined;

      // `c.inc(3)` / `c.n` / `Class.staticField` -> `c_inc(3)` / `c_n` / `Class_staticField`
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)
          && (prefixes.has(node.expression.text) || staticPrefixes.has(node.expression.text))
          && ts.isIdentifier(node.name)) {
        return f.createIdentifier(`${node.expression.text}_${node.name.text}`);
      }

      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)
          && classes.has(node.expression.text)) {
        const inst = instantiationOf(node.arguments ?? []);
        if (inst) hoisted.push(...instantiationStatements(inst, state, f, context));
        return f.createIdentifier(inst?.prefix ?? `__${node.expression.text}`);
      }

      return ts.visitEachChild(node, visit, context);
    };

    return (sourceFile: ts.SourceFile): ts.SourceFile => {
      const statements: ts.Statement[] = [];
      for (const stmt of sourceFile.statements) {
        if (ts.isClassDeclaration(stmt)) continue;
        // `const c = new C(...)` / `new C(...)` -> field declarations + constructor call.
        const directNew = ts.isExpressionStatement(stmt) ? newClassOf(stmt.expression)
          : ts.isVariableStatement(stmt) && stmt.declarationList.declarations.length === 1
            ? newClassOf(stmt.declarationList.declarations[0]!.initializer ?? ts.factory.createIdentifier(''))
            : undefined;
        if (directNew) {
          statements.push(...instantiationStatements(directNew, state, f, context));
          continue;
        }
        const visited = visit(stmt);
        if (visited && ts.isStatement(visited)) statements.push(visited);
      }
      statements.unshift(...hoisted, ...emittedFns, ...emittedVars);
      return f.updateSourceFile(sourceFile, statements);
    };
  };
}

export function lowerClasses(sf: ts.SourceFile, diagnostics: Diagnostic[]): ts.SourceFile {
  return ts.transform(sf, [createClassLoweringTransformer(sf, diagnostics)]).transformed[0]!;
}

function instantiationStatements(
  inst: Instantiation,
  state: State,
  f: ts.NodeFactory,
  context: ts.TransformationContext,
): ts.Statement[] {
  const info = state.classes.get(inst.className);
  if (!info) return [];
  const out: ts.Statement[] = [];
  for (const field of info.fields) {
    if (field.isStatic) continue;
    out.push(f.createVariableStatement(
      undefined,
      f.createVariableDeclarationList(
        [f.createVariableDeclaration(
          `${inst.prefix}_${field.name}`, undefined, undefined,
          rewriteThis(field.init, inst.prefix, state, f, context) ?? f.createNumericLiteral(0),
        )],
        ts.NodeFlags.Let,
      ),
    ));
  }
  for (const pp of info.ctor?.paramProps ?? []) {
    out.push(f.createVariableStatement(
      undefined,
      f.createVariableDeclarationList(
        [f.createVariableDeclaration(`${inst.prefix}_${pp.name}`, undefined, undefined, f.createNumericLiteral(0))],
        ts.NodeFlags.Let,
      ),
    ));
  }
  if (info.ctor) {
    out.push(f.createExpressionStatement(f.createCallExpression(
      f.createIdentifier(`${inst.prefix}_init`), undefined, [...inst.args],
    )));
  }
  return out;
}

function cloneParam(p: ts.ParameterDeclaration, f: ts.NodeFactory): ts.ParameterDeclaration {
  return f.createParameterDeclaration(undefined, undefined, p.name, p.questionToken, p.type, p.initializer);
}

function rewriteThisBlock(
  block: ts.Block,
  prefix: string,
  state: State,
  f: ts.NodeFactory,
  context: ts.TransformationContext,
): ts.Block {
  return f.updateBlock(block, block.statements.map(s => rewriteThisNode(s, prefix, state, f, context) as ts.Statement));
}

function rewriteThis(
  expr: ts.Expression | undefined,
  prefix: string,
  state: State,
  f: ts.NodeFactory,
  context: ts.TransformationContext,
): ts.Expression | undefined {
  if (!expr) return undefined;
  return rewriteThisNode(expr, prefix, state, f, context) as ts.Expression;
}

function rewriteThisNode(
  node: ts.Node,
  prefix: string,
  state: State,
  f: ts.NodeFactory,
  context: ts.TransformationContext,
): ts.Node {
  if (node.kind === ts.SyntaxKind.ThisKeyword) {
    state.warn(node, 'bare `this` is not supported in NorthScript');
    return f.createIdentifier(prefix);
  }
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
    if (node.expression.kind === ts.SyntaxKind.ThisKeyword) {
      return f.createIdentifier(`${prefix}_${node.name.text}`);
    }
    // Static class member reference: `Greeter.prefix` -> `Greeter_prefix`.
    if (ts.isIdentifier(node.expression) && state.staticPrefixes.has(node.expression.text)) {
      return f.createIdentifier(`${node.expression.text}_${node.name.text}`);
    }
  }
  return ts.visitEachChild(node, child => rewriteThisNode(child, prefix, state, f, context), context) ?? node;
}

function analyzeClass(decl: ts.ClassDeclaration): ClassInfo | null {
  if (!decl.name || decl.typeParameters?.length || decl.heritageClauses?.length
      || ts.getDecorators(decl)?.length) return null;

  const fields: ClassField[] = [];
  const methods: ClassMethod[] = [];
  let ctor: ClassInfo['ctor'];

  for (const member of decl.members) {
    const mods = ts.canHaveModifiers(member) ? ts.getModifiers(member) : undefined;
    const isStatic = mods?.some(m => m.kind === ts.SyntaxKind.StaticKeyword) ?? false;
    if ((ts.canHaveDecorators(member) ? ts.getDecorators(member)?.length : 0)) return null;

    if (ts.isPropertyDeclaration(member)) {
      if (!ts.isIdentifier(member.name)) return null;
      fields.push({ name: member.name.text, init: member.initializer, isStatic });
    } else if (ts.isMethodDeclaration(member)) {
      if (!ts.isIdentifier(member.name) || !member.body) return null;
      methods.push({ name: member.name.text, params: member.parameters, body: member.body, isStatic });
    } else if (ts.isConstructorDeclaration(member)) {
      if (ctor || !member.body) return null;
      const paramProps: ParamProperty[] = [];
      for (let i = 0; i < member.parameters.length; i++) {
        const p = member.parameters[i]!;
        if (!ts.isIdentifier(p.name)) return null;
        const hasPropMod = ts.getModifiers(p)?.some(m =>
          m.kind === ts.SyntaxKind.PublicKeyword || m.kind === ts.SyntaxKind.PrivateKeyword
          || m.kind === ts.SyntaxKind.ProtectedKeyword || m.kind === ts.SyntaxKind.ReadonlyKeyword) ?? false;
        if (hasPropMod) paramProps.push({ name: p.name.text, index: i });
      }
      ctor = { params: member.parameters, body: member.body, paramProps };
    } else if (!ts.isEmptyStatement(member)) {
      return null; // accessors, static blocks, index signatures, etc.
    }
  }
  return { name: decl.name.text, fields, methods, ctor };
}
