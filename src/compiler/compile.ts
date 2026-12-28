import { buildModuleGraph, type Diagnostic } from './host.js';
import { bundleModules } from './bundle.js';
import { lowerProgram } from './lower.js';
import { printNorthScript } from './ir.js';
import type { CompileOptions, CompileResult } from '../types/northscript.js';

/**
 * Compiles TypeScript into NorthScript using the TypeScript Compiler API:
 *
 *   1. `ts.createProgram` with a virtual CompilerHost (filesystem + in-memory modules)
 *   2. `ts.transform` with a normalization TransformerFactory (type erasure,
 *      import alias resolution, enum & syntax lowering)
 *   3. AST lowering into a typed NorthScript IR (control flow, events, DSL sugar)
 *   4. NorthScript printing
 */
export function compileTypeScript(input: string, options: CompileOptions = {}): CompileResult {
  const diagnostics: Diagnostic[] = [];
  const graph = buildModuleGraph(input, options, diagnostics);
  const bundle = bundleModules(graph, diagnostics);
  const statements = lowerProgram({
    files: bundle.files,
    inlineFns: bundle.inlineFns,
    options,
    diagnostics,
  });
  return {
    source: printNorthScript(statements),
    diagnostics: diagnostics.map(d => d.formatted),
  };
}
