import ts from 'typescript';
import { makeDiagnostic, type Diagnostic } from './host.js';

/**
 * Per-module symbol environment populated by the bundler before normalization.
 */
export interface NormalizeEnv {
  sf: ts.SourceFile;
  diagnostics: Diagnostic[];
  /** Local value identifier -> canonical identifier declared in another module. */
  aliases: Map<string, string>;
  /** Local identifier -> namespace module (its members resolve to canonical names). */
  namespaces: Map<string, ModuleExports>;
  /** `Enum.Member` -> constant value. */
  enumValues: Map<string, string | number>;
  /** Default export of this module, if any. */
  defaultExport?: { kind: 'name'; name: string };
  /** Names exported by this module. */
  exports: Set<string>;
  /** Import bindings declared in this module (used to detect DSL shadowing). */
  warn: (node: ts.Node, message: string) => void;
}

export interface ModuleExports {
  /** Exported name -> canonical declaration name in the defining module. */
  named: Map<string, string>;
  hasDefault: boolean;
}

const MATH_BUILTINS = new Map([
  ['random', 'random'],
  ['min', 'min'],
  ['max', 'max'],
  ['abs', 'abs'],
]);

const TYPE_ONLY_MODIFIERS = new Set([
  ts.SyntaxKind.ExportKeyword,
  ts.SyntaxKind.DeclareKeyword,
  ts.SyntaxKind.DefaultKeyword,
  ts.SyntaxKind.AbstractKeyword,
  ts.SyntaxKind.AsyncKeyword,
  ts.SyntaxKind.ReadonlyKeyword,
  ts.SyntaxKind.PublicKeyword,
  ts.SyntaxKind.PrivateKeyword,
  ts.SyntaxKind.ProtectedKeyword,
  ts.SyntaxKind.StaticKeyword,
  ts.SyntaxKind.OverrideKeyword,
  ts.SyntaxKind.ConstKeyword,
]);

const DECLARATION_NAME_PARENTS = new Set([
  ts.SyntaxKind.VariableDeclaration,
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.Parameter,
  ts.SyntaxKind.BindingElement,
  ts.SyntaxKind.EnumDeclaration,
  ts.SyntaxKind.EnumMember,
  ts.SyntaxKind.InterfaceDeclaration,
  ts.SyntaxKind.TypeAliasDeclaration,
  ts.SyntaxKind.ClassDeclaration,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.PropertyDeclaration,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
  ts.SyntaxKind.CatchClause,
  ts.SyntaxKind.LabeledStatement,
  ts.SyntaxKind.BreakStatement,
  ts.SyntaxKind.ContinueStatement,
  ts.SyntaxKind.ImportSpecifier,
  ts.SyntaxKind.ExportSpecifier,
  ts.SyntaxKind.ImportClause,
  ts.SyntaxKind.NamespaceImport,
  ts.SyntaxKind.NamespaceExportDeclaration,
  ts.SyntaxKind.ModuleDeclaration,
  ts.SyntaxKind.TypeParameter,
  ts.SyntaxKind.TypeReference,
  ts.SyntaxKind.TypeQuery,
  ts.SyntaxKind.QualifiedName,
  ts.SyntaxKind.PropertyAccessExpression,
  ts.SyntaxKind.PropertyAssignment,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.PropertySignature,
  ts.SyntaxKind.JsxAttribute,
]);

/**
 * Compiler API transformer pass: erases TypeScript-only syntax and rewrites
 * imports/enums into canonical names so every following stage sees plain JS-shaped AST.
 */
export function createNormalizeTransformer(env: NormalizeEnv): ts.TransformerFactory<ts.SourceFile> {
  return (context: ts.TransformationContext) => {
    const { factory } = context;

    const warn = (node: ts.Node, message: string) => env.warn(node, message);

    const cleanModifiers = (modifiers: ts.NodeArray<ts.ModifierLike> | undefined) =>
      modifiers?.filter(m => !TYPE_ONLY_MODIFIERS.has(m.kind));

    const stripDeclaration = (node: ts.Node): boolean =>
      ts.canHaveModifiers(node) &&
      (ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.DeclareKeyword) ?? false);

    const visitName = (node: ts.Identifier, parent: ts.Node | undefined): ts.Identifier => {
      const alias = env.aliases.get(node.text);
      if (!alias || !parent || DECLARATION_NAME_PARENTS.has(parent.kind)) return node;
      // Shorthand property `{ foo }` becomes `{ foo: canonical }`.
      if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) {
        return factory.createIdentifier(alias);
      }
      return factory.createIdentifier(alias);
    };

    const visitNodeImpl = (node: ts.Node, parent?: ts.Node): ts.Node | undefined => {
      // --- Type-only nodes ---
      if (
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isImportDeclaration(node) ||
        ts.isExportDeclaration(node) ||
        ts.isImportEqualsDeclaration(node) ||
        ts.isTypeParameterDeclaration(node) ||
        ts.isHeritageClause(node) ||
        ts.isIndexSignatureDeclaration(node) ||
        ts.isConstructSignatureDeclaration(node) ||
        ts.isCallSignatureDeclaration(node) ||
        ts.isMethodSignature(node) ||
        ts.isPropertySignature(node) ||
        ts.isJSDoc(node)
      ) return undefined;

      if (ts.isEmptyStatement(node)) return undefined;

      // `declare namespace Foo { ... }` and ambient module declarations.
      if (ts.isModuleDeclaration(node) && (
        stripDeclaration(node) || ts.isStringLiteral(node.name)
      )) return undefined;

      if (ts.isVariableStatement(node)) {
        if (stripDeclaration(node)) return undefined;
        const decls: ts.VariableDeclaration[] = [];
        for (const d of node.declarationList.declarations) {
          if (!d.initializer) {
            // Type-only placeholder such as `let handle!: Handle;`
            if (d.type) {
              warn(d, `ignored uninitialized declaration '${d.getText(env.sf)}'`);
              continue;
            }
            decls.push(d);
            continue;
          }
          const init = visitNode(d.initializer, d);
          if (!init || !ts.isExpression(init)) continue;
          decls.push(factory.createVariableDeclaration(
            visitNode(d.name, d) as ts.BindingName,
            d.exclamationToken,
            undefined,
            init,
          ));
        }
        if (decls.length === 0) return undefined;
        const flags = node.declarationList.flags;
        return factory.createVariableStatement(
          cleanModifiers(node.modifiers),
          factory.createVariableDeclarationList(decls, flags),
        );
      }

      if (ts.isFunctionDeclaration(node)) {
        if (stripDeclaration(node)) return undefined;
        const isDefault = ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword) ?? false;
        const name = node.name ? visitNode(node.name, node) as ts.Identifier : undefined;
        const declName = name ?? factory.createIdentifier('__default');
        if (isDefault) env.defaultExport = { kind: 'name', name: declName.text };
        if (node.typeParameters?.length) warn(node, 'generic type parameters are erased');
        return factory.createFunctionDeclaration(
          undefined,
          undefined,
          declName,
          undefined,
          visitParameters(node.parameters),
          undefined,
          node.body ? visitNode(node.body, node) as ts.Block : undefined,
        );
      }

      if (ts.isExportAssignment(node)) {
        const expr = visitNode(node.expression, node) as ts.Expression;
        if (ts.isIdentifier(expr)) {
          env.defaultExport = { kind: 'name', name: expr.text };
          return undefined;
        }
        const decl = factory.createVariableStatement(
          undefined,
          factory.createVariableDeclarationList([
            factory.createVariableDeclaration('__default', undefined, undefined, expr),
          ], ts.NodeFlags.Const),
        );
        env.defaultExport = { kind: 'name', name: '__default' };
        return decl;
      }

      if (ts.isParameter(node)) return visitParameter(node);
      if (ts.isBindingElement(node)) {
        return factory.createBindingElement(
          node.dotDotDotToken,
          node.propertyName ? visitNode(node.propertyName, node) as ts.PropertyName : undefined,
          visitNode(node.name, node) as ts.BindingName,
          node.initializer ? visitNode(node.initializer, node) as ts.Expression : undefined,
        );
      }

      if (ts.isShorthandPropertyAssignment(node)) {
        const reference = env.aliases.get(node.name.text);
        if (reference) {
          return factory.createPropertyAssignment(node.name.text, factory.createIdentifier(reference));
        }
        return node;
      }

      if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node)
          || ts.isNonNullExpression(node)) {
        return visitNode(node.expression, node);
      }

      if (ts.isParenthesizedExpression(node)) {
        const inner = visitNode(node.expression, node);
        return inner ? factory.createParenthesizedExpression(inner as ts.Expression) : undefined;
      }

      if (ts.isBinaryExpression(node)) {
        const op = node.operatorToken.kind;
        if (op === ts.SyntaxKind.QuestionQuestionToken) {
          warn(node, 'nullish coalescing (??) is approximated with its left operand (NorthScript has no null/undefined)');
          return visitNode(node.left, node);
        }
        if (op === ts.SyntaxKind.QuestionQuestionEqualsToken) {
          warn(node, '??= is ignored (NorthScript has no null/undefined)');
          return visitNode(node.left, node);
        }
        return factory.createBinaryExpression(
          visitNode(node.left, node) as ts.Expression,
          node.operatorToken,
          visitNode(node.right, node) as ts.Expression,
        );
      }

      if (ts.isPropertyAccessExpression(node)) {
        if (node.questionDotToken) warn(node, 'optional chaining (?.) is treated as direct access');
        // Enum member reference: Color.Red -> literal
        const enumValue = resolveEnumValue(node, env);
        if (enumValue !== undefined) {
          return typeof enumValue === 'number'
            ? factory.createNumericLiteral(enumValue)
            : factory.createStringLiteral(enumValue);
        }
        // Namespace member reference: Ns.foo -> Ns_foo
        if (ts.isIdentifier(node.expression) && env.namespaces.has(node.expression.text)) {
          const ns = env.namespaces.get(node.expression.text)!;
          const canonical = ns.named.get(node.name.text);
          if (canonical) return factory.createIdentifier(canonical);
        }
        return factory.createPropertyAccessExpression(
          visitNode(node.expression, node) as ts.Expression,
          node.name,
        );
      }

      if (ts.isElementAccessExpression(node)) {
        if (node.questionDotToken) warn(node, 'optional chaining (?.) is treated as direct access');
        return factory.createElementAccessExpression(
          visitNode(node.expression, node) as ts.Expression,
          visitNode(node.argumentExpression, node) as ts.Expression,
        );
      }

      if (ts.isCallExpression(node)) {
        // Math.random()/min()/max()/abs() map directly to NorthScript builtins.
        if (ts.isPropertyAccessExpression(node.expression)
            && ts.isIdentifier(node.expression.expression)
            && node.expression.expression.text === 'Math') {
          const alias = MATH_BUILTINS.get(node.expression.name.text);
          if (alias) {
            const args: ts.Expression[] = [];
            for (const a of node.arguments) {
              if (ts.isSpreadElement(a)) { warn(a, 'spread arguments are not supported'); continue; }
              const visited = visitNode(a, node);
              if (visited && ts.isExpression(visited)) args.push(visited);
            }
            return factory.createCallExpression(factory.createIdentifier(alias), undefined, args);
          }
        }
        const callee = visitNode(node.expression, node) as ts.Expression;
        const args: ts.Expression[] = [];
        for (const a of node.arguments) {
          if (ts.isSpreadElement(a)) {
            warn(a, 'spread arguments are not supported');
            continue;
          }
          const visited = visitNode(a, node);
          if (visited && ts.isExpression(visited)) args.push(visited);
        }
        if (node.questionDotToken) warn(node, 'optional call (?.) is treated as direct call');
        return factory.createCallExpression(
          callee,
          undefined,
          args,
        );
      }

      if (ts.isIdentifier(node)) return visitName(node, parent);

      return ts.visitEachChild(node, child => visitNode(child, node), context) ?? node;
    };

    // Preserve source positions on synthetic nodes so diagnostics and comments keep their line.
    const visitNode = (node: ts.Node, parent?: ts.Node): ts.Node | undefined => {
      const result = visitNodeImpl(node, parent);
      if (result && result !== node && node.pos >= 0 && result.pos < 0) {
        return ts.setTextRange(result, node);
      }
      return result;
    };

    const visitParameters = (params: ts.NodeArray<ts.ParameterDeclaration>): ts.ParameterDeclaration[] =>
      params.map(p => visitParameter(p)).filter((p): p is ts.ParameterDeclaration => p !== undefined);

    const visitParameter = (p: ts.ParameterDeclaration): ts.ParameterDeclaration | undefined => {
      if (p.dotDotDotToken) warn(p, 'rest parameters are not supported');
      return factory.createParameterDeclaration(
        undefined,
        p.dotDotDotToken,
        visitNode(p.name, undefined) as ts.BindingName,
        p.questionToken,
        p.type,
        p.initializer ? visitNode(p.initializer, p) as ts.Expression : undefined,
      );
    };

    const lowerEnum = (node: ts.EnumDeclaration): ts.Statement[] | undefined => {
      const isConst = ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.ConstKeyword) ?? false;
      const decls: ts.VariableDeclaration[] = [];
      let auto = 0;
      for (const member of node.members) {
        const memberName = ts.isIdentifier(member.name) ? member.name.text : ts.isStringLiteral(member.name) ? member.name.text : null;
        if (memberName === null) {
          warn(member, 'computed enum member names are not supported');
          continue;
        }
        let value: string | number;
        if (member.initializer) {
          const init = visitNode(member.initializer, member);
          if (init && ts.isNumericLiteral(init)) value = Number(init.text);
          else if (init && ts.isStringLiteral(init)) value = init.text;
          else if (init && ts.isPrefixUnaryExpression(init) && init.operator === ts.SyntaxKind.MinusToken
                   && ts.isNumericLiteral(init.operand)) value = -Number(init.operand.text);
          else {
            warn(member, 'only constant numeric/string enum members are supported');
            continue;
          }
        } else {
          value = auto;
        }
        auto = typeof value === 'number' ? value + 1 : auto;
        env.enumValues.set(`${node.name.text}.${memberName}`, value);
        if (!isConst) {
          decls.push(factory.createVariableDeclaration(
            `${node.name.text}_${memberName}`,
            undefined,
            undefined,
            typeof value === 'number'
              ? value >= 0 ? factory.createNumericLiteral(value)
                : factory.createPrefixUnaryExpression(ts.SyntaxKind.MinusToken, factory.createNumericLiteral(-value))
              : factory.createStringLiteral(value),
          ));
        }
      }
      return decls.length
        ? [factory.createVariableStatement(undefined, factory.createVariableDeclarationList(decls, ts.NodeFlags.Const))]
        : undefined;
    };

    const lowerNamespace = (node: ts.ModuleDeclaration): ts.Statement[] => {
      const prefix = node.name.text;
      const out: ts.Statement[] = [];
      warn(node, `namespace '${prefix}' is flattened (members are prefixed with '${prefix}_')`);
      const nsExports = new Map<string, string>();
      const savedAliases = new Map(env.aliases);
      // Collect member names first so references inside namespace bodies resolve to flattened names.
      for (const s of (node.body as ts.ModuleBlock).statements) {
        if (ts.isVariableStatement(s)) {
          for (const d of s.declarationList.declarations) {
            if (ts.isIdentifier(d.name)) nsExports.set(d.name.text, `${prefix}_${d.name.text}`);
          }
        } else if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) || ts.isEnumDeclaration(s)) && s.name) {
          nsExports.set(s.name.text, `${prefix}_${s.name.text}`);
        }
      }
      for (const [member, canonical] of nsExports) env.aliases.set(member, canonical);
      for (const s of (node.body as ts.ModuleBlock).statements) {
        for (const st of visitStatements([s])) {
          const renamed = prefixStatementNames(st, prefix);
          if (renamed) out.push(renamed);
        }
      }
      env.aliases.clear();
      for (const [k, v] of savedAliases) env.aliases.set(k, v);
      env.namespaces.set(prefix, { named: nsExports, hasDefault: false });
      return out;
    };

    const visitStatements = (statements: readonly ts.Statement[]): ts.Statement[] => {
      const out: ts.Statement[] = [];
      for (const s of statements) {
        if (ts.isEnumDeclaration(s)) {
          const lowered = lowerEnum(s);
          if (lowered) out.push(...lowered);
          continue;
        }
        if (ts.isModuleDeclaration(s) && ts.isIdentifier(s.name) && s.body && ts.isModuleBlock(s.body)
            && !stripDeclaration(s)) {
          out.push(...lowerNamespace(s));
          continue;
        }
        const visited = visitNode(s, undefined);
        if (visited && ts.isStatement(visited)) out.push(visited);
      }
      return out;
    };

    const transformSourceFile = (sf: ts.SourceFile): ts.SourceFile => {
      const statements = visitStatements(sf.statements);
      return factory.updateSourceFile(sf, statements);
    };

    return transformSourceFile;
  };
}

function resolveEnumValue(node: ts.PropertyAccessExpression, env: NormalizeEnv): string | number | undefined {
  if (!ts.isIdentifier(node.expression)) return undefined;
  return env.enumValues.get(`${node.expression.text}.${node.name.text}`);
}

/** Prefix declarations inside a flattened namespace with `<prefix>_`. */
function prefixStatementNames(stmt: ts.Statement, prefix: string): ts.Statement | undefined {
  if (ts.isVariableStatement(stmt)) {
    const decls: ts.VariableDeclaration[] = [];
    for (const d of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(d.name)) continue;
      decls.push(ts.factory.createVariableDeclaration(`${prefix}_${d.name.text}`, undefined, undefined, d.initializer));
    }
    return decls.length
      ? ts.factory.createVariableStatement(undefined, ts.factory.createVariableDeclarationList(decls, stmt.declarationList.flags))
      : undefined;
  }
  if (ts.isFunctionDeclaration(stmt) && stmt.name) {
    return ts.factory.updateFunctionDeclaration(
      stmt, undefined, undefined, ts.factory.createIdentifier(`${prefix}_${stmt.name.text}`),
      undefined, stmt.parameters, undefined, stmt.body,
    );
  }
  if (ts.isEnumDeclaration(stmt)) {
    return ts.factory.updateEnumDeclaration(
      stmt, undefined, ts.factory.createIdentifier(`${prefix}_${stmt.name.text}`), stmt.members,
    );
  }
  return stmt;
}

export function normalizeSourceFile(sf: ts.SourceFile, env: NormalizeEnv): ts.SourceFile {
  return ts.transform(sf, [createNormalizeTransformer(env)]).transformed[0]!;
}
