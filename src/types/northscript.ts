/** NorthScript AST / value types used by the runtime. */

export type NorthPrimitive = number | string | boolean;
export type NorthValue = NorthPrimitive;

export type NorthType = 'number' | 'string' | 'boolean';

export interface NorthPosition {
  line: number;
}

export interface CompileResult {
  /** Generated NorthScript source. */
  source: string;
  /** Diagnostics (warnings). */
  diagnostics: string[];
}

export interface CompileOptions {
  /** When true, preserve // line comments where possible. */
  preserveComments?: boolean;
  /**
   * Entry filename for the source. Used to resolve relative imports.
   * When omitted, relative imports cannot be resolved from the filesystem.
   */
  filename?: string;
  /**
   * Optional in-memory module map. Keys can be exact specifiers, absolute paths,
   * or paths as written in import statements.
   */
  modules?: Record<string, string>;
}

export interface RuntimeState {
  vars: Record<string, NorthValue>;
  elements: Record<string, ElementState>;
  grids: Record<string, GridState>;
  sprites: Record<string, SpriteState>;
  stage?: StageState;
  finished: boolean;
  output: string[];
}

export interface ElementState {
  kind: 'text' | 'button' | 'counter';
  name: string;
  text?: string;
  visible: boolean;
  enabled: boolean;
  counter?: 'views' | 'visits' | 'votes';
  value?: number;
}

export interface GridState {
  name: string;
  columns: number;
  rows: number;
  cells: string[];
  enabled: boolean;
}

export interface SpriteState {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
  pixels?: string[];
  visible: boolean;
}

export interface StageState {
  width: number;
  height: number;
  background: string;
}

export interface RunOptions {
  /** Initial counter values. */
  counters?: Partial<Record<'views' | 'visits' | 'votes', number>>;
  /** Input event sequence to simulate. */
  events?: RunEvent[];
  /** Max execution steps (safety). */
  maxSteps?: number;
}

export type RunEvent =
  | { type: 'start' }
  | { type: 'tap'; target: string; index?: number }
  | { type: 'tick'; name?: string }
  | { type: 'frame'; keys?: string[]; pressed?: string[] };

export interface RunResult {
  state: RuntimeState;
  /** Snapshots of text output after each handled event. */
  snapshots: RuntimeSnapshot[];
  /** Runtime errors (non-fatal stops are reported here). */
  error?: string;
}

export interface RuntimeSnapshot {
  event: RunEvent;
  texts: Record<string, string>;
  grids: Record<string, string[]>;
  vars: Record<string, NorthValue>;
  finished: boolean;
}
