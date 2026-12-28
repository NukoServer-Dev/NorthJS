import ts from 'typescript';
import {
  isDslModulePath,
  isLocalSpecifier,
  isNorthDslSpecifier,
  makeDiagnostic,
  normalizeKey,
  type Diagnostic,
  type ModuleGraph,
} from './host.js';
import { normalizeSourceFile, type ModuleExports, type NormalizeEnv } from './normalize.js';
import { lowerClasses } from './classes.js';

export interface InlineFn {
  params: string[];
  expr: ts.Expression;
}

export interface Bundle {
  /** Normalized source files in dependency-first order. */
  files: { fileName: string; sourceFile: ts.SourceFile }[];
  inlineFns: Map<string, InlineFn>;
  diagnostics: Diagnostic[];
}

interface ModuleSymbols extends ModuleExports {
  /** `Enum.Member` -> value, keyed by canonical enum name. */
  enumValues: Map<string, string | number>;
  /** Whether an exported enum is `const enum` (safe to erase). */
  constEnums: Set<string>;
}

export function bundleModules(graph: ModuleGraph, diagnostics: Diagnostic[]): Bundle {
  const { units, resolver } = graph;
  const keys = new Map<string, number>();
  units.forEach((u, i) => keys.set(normalizeKey(u.fileName), i));

  const resolveIndex = (spec: string, fromFile: string): number | undefined => {
    const resolved = resolver.resolve(spec, fromFile);
    if (!resolved) return undefined;
    return keys.get(normalizeKey(resolved.fileName));
  };

  // Pass 1: export maps & enum constants for every module.
  const symbols: ModuleSymbols[] = units.map(() => ({
    named: new Map<string, string>(),
    hasDefault: false,
    enumValues: new Map(),
    constEnums: new Set(),
  }));

  units.forEach((unit, idx) => {
    const sym = symbols[idx]!;
    const sf = unit.sourceFile;
    for (const stmt of sf.statements) {
      const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
      const isExport = mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
      const isDefault = mods?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword) ?? false;

      if (ts.isEnumDeclaration(stmt)) {
        collectEnumValues(stmt, sym);
        if (isExport) sym.named.set(stmt.name.text, stmt.name.text);
        continue;
      }

      if (isExport && ts.isVariableStatement(stmt)) {
        for (const d of stmt.declarationList.declarations) {
          if (ts.isIdentifier(d.name)) sym.named.set(d.name.text, d.name.text);
        }
      } else if (isExport && (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt))) {
        if (stmt.name) {
          sym.named.set(stmt.name.text, stmt.name.text);
          if (isDefault) {
            sym.hasDefault = true;
            sym.named.set('default', stmt.name.text);
          }
        }
      } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
        sym.hasDefault = true;
        sym.named.set('default', '__default');
      } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) {
        const target = stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
          ? resolveIndex(stmt.moduleSpecifier.text, unit.fileName)
          : undefined;
        const targetSym = target !== undefined ? symbols[target] : sym;
        if (!stmt.exportClause || ts.isNamespaceExport(stmt.exportClause)) {
          if (targetSym && target !== idx) {
            for (const [name, canonical] of targetSym.named) {
              if (name !== 'default') sym.named.set(name, canonical);
            }
            sym.enumValues = new Map([...sym.enumValues, ...targetSym.enumValues]);
            for (const e of targetSym.constEnums) sym.constEnums.add(e);
          }
          continue;
        }
        for (const el of stmt.exportClause.elements) {
          const exported = el.name.text;
          const source = el.propertyName?.text ?? el.name.text;
          if (source === 'default' && target === undefined) {
            sym.hasDefault = true;
            sym.named.set(exported, '__default');
          } else {
            const canonical = targetSym?.named.get(source);
            if (canonical) {
              sym.named.set(exported, canonical);
              if (exported === 'default') sym.hasDefault = true;
            }
          }
        }
      }
    }
  });

  // Pass 2: lower classes, then normalize each module with its import alias map.
  const files: Bundle['files'] = [];
  for (let idx = 0; idx < units.length; idx++) {
    const unit = units[idx]!;
    const sf = lowerClasses(unit.sourceFile, diagnostics);
    const env: NormalizeEnv = {
      sf,
      diagnostics,
      aliases: new Map(),
      namespaces: new Map(),
      enumValues: new Map(symbols[idx]!.enumValues),
      exports: new Set(symbols[idx]!.named.keys()),
      warn: (node, message) => diagnostics.push(makeDiagnostic(sf, node, message)),
    };

    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      if (ts.isImportDeclaration(stmt)) {
        const spec = (stmt.moduleSpecifier as ts.StringLiteral).text;
        const clause = stmt.importClause;
        if (!clause || isNorthDslSpecifier(spec)) continue;
        const targetIdx = resolveIndex(spec, unit.fileName);
        if (targetIdx === undefined) continue;
        const targetSym = symbols[targetIdx]!;
        // Propagate const enum values from imported modules.
        for (const [k, v] of targetSym.enumValues) env.enumValues.set(k, v);

        if (clause.name && !clause.isTypeOnly) {
          const canonical = targetSym.named.get('default');
          if (canonical) env.aliases.set(clause.name.text, canonical);
          else diagnostics.push(makeDiagnostic(sf, clause.name, `module '${spec}' has no default export`));
        }
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            if (el.isTypeOnly) continue;
            const imported = el.propertyName?.text ?? el.name.text;
            const canonical = targetSym.named.get(imported);
            if (canonical) env.aliases.set(el.name.text, canonical);
            else diagnostics.push(makeDiagnostic(sf, el, `module '${spec}' has no export '${imported}'`));
          }
        } else if (bindings && ts.isNamespaceImport(bindings)) {
          env.namespaces.set(bindings.name.text, targetSym);
        }
      } else if (ts.isImportEqualsDeclaration(stmt)
                 && ts.isExternalModuleReference(stmt.moduleReference)
                 && ts.isStringLiteral(stmt.moduleReference.expression)) {
        const spec = stmt.moduleReference.expression.text;
        const targetIdx = resolveIndex(spec, unit.fileName);
        if (targetIdx !== undefined && !isNorthDslSpecifier(spec)) {
          env.namespaces.set(stmt.name.text, symbols[targetIdx]!);
        }
      }
    }

    files.push({ fileName: unit.fileName, sourceFile: normalizeSourceFile(sf, env) });
  }

  // Pass 3: collect single-expression-return functions for call-site inlining.
  const inlineFns = new Map<string, InlineFn>();
  for (const { sourceFile } of files) {
    for (const stmt of sourceFile.statements) {
      if (!ts.isFunctionDeclaration(stmt) || !stmt.name || !stmt.body) continue;
      const body = stmt.body.statements.filter(s => !ts.isEmptyStatement(s));
      if (body.length !== 1 || !ts.isReturnStatement(body[0]!) || !body[0]!.expression) continue;
      const params: string[] = [];
      let ok = true;
      for (const p of stmt.parameters) {
        if (!ts.isIdentifier(p.name)) { ok = false; break; }
        params.push(p.name.text);
      }
      if (ok) inlineFns.set(stmt.name.text, { params, expr: body[0]!.expression });
    }
  }

  return { files, inlineFns, diagnostics };
}

function collectEnumValues(node: ts.EnumDeclaration, sym: ModuleSymbols) {
  const isConst = ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.ConstKeyword) ?? false;
  if (isConst) sym.constEnums.add(node.name.text);
  let auto = 0;
  for (const member of node.members) {
    const name = ts.isIdentifier(member.name) ? member.name.text
      : ts.isStringLiteral(member.name) ? member.name.text : null;
    if (name === null) continue;
    let value: string | number | undefined;
    if (!member.initializer) value = auto;
    else if (ts.isNumericLiteral(member.initializer)) value = Number(member.initializer.text);
    else if (ts.isStringLiteral(member.initializer)) value = member.initializer.text;
    else if (ts.isPrefixUnaryExpression(member.initializer)
             && member.initializer.operator === ts.SyntaxKind.MinusToken
             && ts.isNumericLiteral(member.initializer.operand)) value = -Number(member.initializer.operand.text);
    if (value === undefined) continue;
    auto = typeof value === 'number' ? value + 1 : auto;
    sym.enumValues.set(`${node.name.text}.${name}`, value);
  }
}

export function isIgnorableModulePath(fileName: string, content: string): boolean {
  return isDslModulePath(fileName) || content.includes('NorthScript DSL stub') || isNorthDslSpecifier(fileName);
}

export function isBundledSpecifier(spec: string, modules?: Record<string, string>): boolean {
  return isLocalSpecifier(spec) || (modules != null && Object.prototype.hasOwnProperty.call(modules, spec));
}
