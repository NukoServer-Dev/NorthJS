/**
 * DSL for authoring NorthScript as TypeScript.
 *
 * These functions are meant to be used in .ts source that will be compiled by
 * `compile()` / `compileAndRun()`. Calling them directly at runtime throws.
 *
 * Example (source to compile):
 *
 *   import { text, button, onTap, setText, range } from 'northjs/dsl'
 *
 *   let count = 0
 *   const score = text("0")
 *   const add = button("+1")
 *   onTap(add, () => { count += 1; setText(score, count) })
 */

export type NorthColor = `#${string}` | (string & {});
/** Named element handle (the variable name used as `as name` in NorthScript). */
export type Handle = string;

export interface TextOptions {
  bold?: boolean;
  /** Use color("#rrggbb") or a "#rrggbb" string. */
  color?: string;
}

function stub(name: string): never {
  throw new Error(`${name}() is a NorthScript DSL stub and cannot be executed directly. Compile the source with northjs.`);
}

/** Creates a text element. Use: `const label = text("hi")` */
export function text(value: string | number | boolean, options?: TextOptions): Handle { return stub('text'); }

/** Creates a button element. Use: `const btn = button("OK")` */
export function button(label: string): Handle { return stub('button'); }

/** Creates a counter element (profile-only). */
export function counter(kind: 'views' | 'visits' | 'votes', label: string): void { stub('counter'); }

/** Creates an image element (profile-only). */
export function image(northImageId: string): void { stub('image'); }

/**
 * Creates a box container.
 * Use callback form for TS authoring:
 *   box("vertical", () => { text("hi") })
 */
export function box(direction: 'vertical' | 'horizontal', children: () => void): void { stub('box'); }

/** Creates a grid. Use: `const board = grid(3, 3)` */
export function grid(columns: number, rows: number): Handle { return stub('grid'); }

/** Creates a stage (project-only). */
export function stage(width: number, height: number, background: string, children: () => void): void { stub('stage'); }

/** Creates a sprite inside a stage. Use: `const hero = sprite(x,y,w,h,color,pixels?)` */
export function sprite(
  x: number,
  y: number,
  width: number,
  height: number,
  color: string,
  pixels?: string,
): Handle { return stub('sprite'); }

/** Color helper. */
export function color(hex: `#${string}`): string { return stub('color'); }

/** Array constructor: array(length, initialValue). */
export function array<T extends number | string | boolean>(length: number, initialValue: T): T[] { return stub('array'); }

/** Length of an array (use the array identifier). */
export function len(arr: readonly unknown[] | unknown): number { return stub('len'); }

/** Range for for-of loops: for (const i of range(1, 9)) { ... } */
export function range(start: number, end: number): number[] { return stub('range'); }

// ---- Element operations ----
export function setText(name: Handle, value: string | number | boolean): void { stub('setText'); }
export function setVisible(name: Handle, visible: boolean): void { stub('setVisible'); }
export function setEnabled(name: Handle, enabled: boolean): void { stub('setEnabled'); }

export function cell(board: Handle, index: number): string { return stub('cell'); }
export function setCell(board: Handle, index: number, value: string): void { stub('setCell'); }
export function clear(board: Handle): void { stub('clear'); }
export function line(board: Handle, mark: string, count: number): boolean { return stub('line'); }
export function full(board: Handle): boolean { return stub('full'); }

// ---- Game/project operations ----
export function move(spriteName: Handle, dx: number, dy: number): void { stub('move'); }
export function setPosition(spriteName: Handle, x: number, y: number): void { stub('setPosition'); }
export function x(spriteName: Handle): number { return stub('x'); }
export function y(spriteName: Handle): number { return stub('y'); }
export function hit(a: Handle, b: Handle): boolean { return stub('hit'); }
export function finish(): void { stub('finish'); }
export function key(name: 'left' | 'right' | 'up' | 'down' | 'jump' | 'action'): boolean { return stub('key'); }
export function pressed(name: 'left' | 'right' | 'up' | 'down' | 'jump' | 'action'): boolean { return stub('pressed'); }
export function random(): number { return stub('random'); }
export function min(a: number, b: number): number { return stub('min'); }
export function max(a: number, b: number): number { return stub('max'); }
export function abs(a: number): number { return stub('abs'); }

// ---- Events ----
export function onStart(handler: () => void): void { stub('onStart'); }
export function onTap(target: Handle, handler: () => void): void;
export function onTap(target: Handle, handler: (index: number) => void): void;
export function onTap(_target: Handle, _handler: ((index: number) => void) | (() => void)): void { stub('onTap'); }
export function onEvery(seconds: number, handler: () => void): void { stub('onEvery'); }
export function onFrame(fps: number, handler: () => void): void { stub('onFrame'); }
