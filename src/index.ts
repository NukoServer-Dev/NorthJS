import { compileTypeScript } from './compiler/compile.js';
import { runNorthScript } from './runtime/run.js';
import type { CompileOptions, CompileResult, RunOptions, RunResult } from './types/northscript.js';

export { compileTypeScript, runNorthScript };
export type { CompileOptions, CompileResult, RunOptions, RunResult };
export type {
  NorthValue,
  NorthType,
  RuntimeState,
  RuntimeSnapshot,
  RunEvent,
} from './types/northscript.js';

/**
 * Compile TypeScript (NorthJS-flavored subset) to NorthScript source.
 */
export function compile(input: string, options: CompileOptions = {}): CompileResult {
  return compileTypeScript(input, options);
}

/**
 * Run NorthScript source. By default runs the `when start` handler (if present).
 */
export function run(source: string, options: RunOptions = {}): RunResult {
  return runNorthScript(source, options);
}

/**
 * Compile TypeScript to NorthScript and run it.
 */
export function compileAndRun(input: string, options: { compile?: CompileOptions; run?: RunOptions } = {}): { compiled: CompileResult; result: RunResult } {
  const compiled = compileTypeScript(input, options.compile);
  const result = runNorthScript(compiled.source, options.run);
  return { compiled, result };
}

/**
 * Convenience class API.
 */
export class NorthJS {
  compile(input: string, options: CompileOptions = {}): CompileResult {
    return compileTypeScript(input, options);
  }

  run(source: string, options: RunOptions = {}): RunResult {
    return runNorthScript(source, options);
  }

  compileAndRun(input: string, options: { compile?: CompileOptions; run?: RunOptions } = {}) {
    return compileAndRun(input, options);
  }
}

export default NorthJS;
