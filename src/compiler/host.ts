import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';
import type { CompileOptions } from '../types/northscript.js';

export interface Diagnostic {
  file: string;
  line: number;
  message: string;
  formatted: string;
}

export interface ResolvedModule {
  fileName: string;
  content: string;
}

export interface ModuleUnit {
  fileName: string;
  text: string;
  sourceFile: ts.SourceFile;
}

export interface ModuleGraph {
  program: ts.Program;
  checker: ts.TypeChecker;
  resolver: ModuleResolver;
  /** Dependency-first order (post-order DFS). */
  units: ModuleUnit[];
  entry: string;
}

const COMPILER_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowJs: true,
  noEmit: true,
  skipLibCheck: true,
  types: [],
};

export function normalizeKey(fileName: string): string {
  const resolved = path.resolve(fileName);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function guessScriptKind(fileName: string): ts.ScriptKind {
  switch (path.extname(fileName).toLowerCase()) {
    case '.js': return ts.ScriptKind.JS;
    case '.jsx': return ts.ScriptKind.JSX;
    case '.mjs': return ts.ScriptKind.JS;
    case '.cjs': return ts.ScriptKind.JS;
    case '.mts':
    case '.cts':
    case '.ts': return ts.ScriptKind.TS;
    case '.tsx': return ts.ScriptKind.TSX;
    default: return ts.ScriptKind.TS;
  }
}

export function isLocalSpecifier(spec: string): boolean {
  return spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/') || /^[A-Za-z]:[\\/]/.test(spec);
}

export function isNorthDslSpecifier(spec: string): boolean {
  return (
    spec === 'northjs/dsl' ||
    spec === 'northjs' ||
    spec.startsWith('northjs/') ||
    spec === '@nekodev123/northjs/dsl' ||
    spec === '@nekodev123/northjs' ||
    spec.startsWith('@nekodev123/northjs/')
  );
}

export function isDslModulePath(fileName: string): boolean {
  const n = fileName.replace(/\\/g, '/');
  return (
    n.endsWith('/dsl.ts') ||
    n.endsWith('/dsl.js') ||
    n.endsWith('/dsl.mts') ||
    n.endsWith('/dist/dsl.d.ts')
  );
}

/**
 * Compiler host backed by the real filesystem plus `options.modules` virtual files.
 * Used both by `ts.resolveModuleName` and `ts.createProgram`.
 */
export class VirtualHost implements ts.CompilerHost {
  readonly options = COMPILER_OPTIONS;
  readonly virtual = new Map<string, { fileName: string; content: string }>();
  readonly virtualDirs = new Set<string>();

  constructor(private readonly modules: Record<string, string>, private readonly cwd: string) {
    for (const [key, content] of Object.entries(modules)) {
      const bases = path.isAbsolute(key) ? [key] : [path.resolve(cwd, key), path.resolve(process.cwd(), key)];
      for (const fileName of bases) {
        this.virtual.set(normalizeKey(fileName), { fileName, content });
        this.virtualDirs.add(normalizeKey(path.dirname(fileName)));
      }
    }
  }

  /** Registers a virtual file resolved from an import in `containingFile`. */
  addVirtual(fileName: string, content: string) {
    this.virtual.set(normalizeKey(fileName), { fileName, content });
    this.virtualDirs.add(normalizeKey(path.dirname(fileName)));
  }

  lookupVirtual(fileName: string): { fileName: string; content: string } | undefined {
    return this.virtual.get(normalizeKey(fileName));
  }

  getSourceFile(fileName: string, languageVersion: ts.ScriptTarget): ts.SourceFile | undefined {
    const content = this.readFile(fileName);
    if (content === undefined) return undefined;
    return ts.createSourceFile(fileName, content, languageVersion, true, guessScriptKind(fileName));
  }

  getDefaultLibFileName(): string {
    return ts.getDefaultLibFilePath(this.options);
  }

  writeFile(): void {
    // Compilation never writes files.
  }

  getCurrentDirectory(): string {
    return this.cwd;
  }

  getCanonicalFileName(fileName: string): string {
    return normalizeKey(fileName);
  }

  useCaseSensitiveFileNames(): boolean {
    return process.platform !== 'win32';
  }

  getNewLine(): string {
    return '\n';
  }

  fileExists(fileName: string): boolean {
    return this.virtual.has(normalizeKey(fileName)) || ts.sys.fileExists(fileName);
  }

  readFile(fileName: string): string | undefined {
    return this.virtual.get(normalizeKey(fileName))?.content ?? ts.sys.readFile(fileName);
  }

  directoryExists(directoryName: string): boolean {
    return this.virtualDirs.has(normalizeKey(directoryName)) || ts.sys.directoryExists(directoryName);
  }

  getDirectories(directoryName: string): string[] {
    return ts.sys.getDirectories(directoryName);
  }

  realpath(p: string): string {
    return p;
  }
}

export class ModuleResolver {
  readonly host: VirtualHost;

  constructor(private readonly options: CompileOptions, private readonly entryFile: string) {
    this.host = new VirtualHost(options.modules ?? {}, path.dirname(entryFile));
  }

  /**
   * Resolves a relative/local import. `ts.resolveModuleName` drives the resolution
   * (with the virtual host), and `options.modules` also accepts specifier-shaped keys.
   */
  resolve(spec: string, fromFile: string): ResolvedModule | null {
    // Exact specifier key in the in-memory module map (e.g. "./import-test.js").
    const modules = this.options.modules ?? {};
    if (Object.prototype.hasOwnProperty.call(modules, spec) && !path.isAbsolute(spec)) {
      const fileName = path.resolve(path.dirname(fromFile), spec);
      this.host.addVirtual(fileName, modules[spec]!);
      return { fileName, content: modules[spec]! };
    }

    if (!isLocalSpecifier(spec)) return null;

    const candidates = this.candidates(spec, fromFile);
    for (const candidate of candidates) {
      const virtual = this.host.lookupVirtual(candidate);
      if (virtual) return { fileName: virtual.fileName, content: virtual.content };
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { fileName: candidate, content: fs.readFileSync(candidate, 'utf8') };
      }
    }
    return null;
  }

  private candidates(spec: string, fromFile: string): string[] {
    const out: string[] = [];
    const raw = path.isAbsolute(spec) ? spec : path.resolve(path.dirname(fromFile), spec);

    // Let the TS module resolver handle .js -> .ts, directory index, etc.
    const resolved = ts.resolveModuleName(spec, fromFile, COMPILER_OPTIONS, this.host);
    if (resolved.resolvedModule) out.push(resolved.resolvedModule.resolvedFileName);

    const ext = path.extname(raw);
    if (ext) {
      out.push(raw);
      if (ext === '.js') out.push(raw.slice(0, -3) + '.ts', raw.slice(0, -3) + '.tsx', raw.slice(0, -3) + '.mts');
      if (ext === '.mjs') out.push(raw.slice(0, -4) + '.mts', raw.slice(0, -4) + '.ts');
      if (ext === '.cjs') out.push(raw.slice(0, -4) + '.cts', raw.slice(0, -4) + '.ts');
      if (ext === '.d.ts') out.push(raw.slice(0, -5) + '.ts');
    } else {
      out.push(raw + '.ts', raw + '.tsx', raw + '.mts', raw + '.cts', raw + '.js');
      out.push(path.join(raw, 'index.ts'), path.join(raw, 'index.tsx'), path.join(raw, 'index.mts'));
    }
    return [...new Set(out)];
  }
}

/** Collects all reachable local modules in dependency-first order and builds a TS Program. */
export function buildModuleGraph(input: string, options: CompileOptions, diagnostics: Diagnostic[]): ModuleGraph {
  const entryFile = options.filename
    ? path.resolve(options.filename)
    : path.resolve(process.cwd(), '__entry__.ts');
  const resolver = new ModuleResolver(options, entryFile);
  const files = new Map<string, { fileName: string; text: string }>();
  const seen = new Set<string>();

  const visit = (fileName: string, text: string) => {
    const key = normalizeKey(fileName);
    if (seen.has(key)) return;
    seen.add(key);
    resolver.host.addVirtual(fileName, text);

    const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, guessScriptKind(fileName));
    for (const stmt of sf.statements) {
      const spec = moduleSpecifierOf(stmt);
      if (!spec) continue;
      if (isNorthDslSpecifier(spec)) continue;
      if (!isLocalSpecifier(spec) && !Object.prototype.hasOwnProperty.call(options.modules ?? {}, spec)) {
        diagnostics.push(makeDiagnostic(sf, stmt, `import '${spec}' is ignored (only local imports are bundled)`));
        continue;
      }
      const resolved = resolver.resolve(spec, fileName);
      if (!resolved) {
        diagnostics.push(makeDiagnostic(sf, stmt, `could not resolve import '${spec}' from ${path.basename(fileName)}`));
        continue;
      }
      if (isDslModulePath(resolved.fileName) || resolved.content.includes('NorthScript DSL stub')) continue;
      visit(resolved.fileName, resolved.content);
    }
    // Post-order insertion puts dependencies before their importers.
    files.set(key, { fileName, text });
  };

  visit(entryFile, input);

  const order = [...files.values()];
  const program = ts.createProgram(
    order.map(m => m.fileName),
    COMPILER_OPTIONS,
    resolver.host,
  );
  const checker = program.getTypeChecker();
  const units: ModuleUnit[] = [];
  for (const { fileName, text } of order) {
    const sourceFile = program.getSourceFile(fileName)
      ?? ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, guessScriptKind(fileName));
    units.push({ fileName, text, sourceFile });
  }
  return { program, checker, resolver, units, entry: entryFile };
}

export function moduleSpecifierOf(stmt: ts.Statement): string | null {
  if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
    return stmt.moduleSpecifier.text;
  }
  if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
    return stmt.moduleSpecifier.text;
  }
  if (ts.isImportEqualsDeclaration(stmt) && ts.isExternalModuleReference(stmt.moduleReference)
      && ts.isStringLiteral(stmt.moduleReference.expression)) {
    return stmt.moduleReference.expression.text;
  }
  return null;
}

export function makeDiagnostic(sf: ts.SourceFile, node: ts.Node, message: string): Diagnostic {
  const line = node.pos >= 0 ? sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 : 1;
  const file = path.basename(sf.fileName);
  return { file, line, message, formatted: `${file}:${line}: ${message}` };
}
