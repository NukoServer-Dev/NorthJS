import test from 'node:test';
import assert from 'node:assert/strict';
import { compile, run, compileAndRun } from '../dist/index.js';

test('erases TypeScript type syntax', () => {
  const src = `
    interface Point<T> { x: T; readonly y?: number }
    type Pair = [number, string];
    declare const external: number;
    function identity<T extends Point<number>>(value: T): T { return value; }
    const a = (1_000 + 0xff) as number;
    const b = <string>"ok";
    let c = a!;
    c satisfies number;
  `;
  const { source, diagnostics } = compile(src);
  assert.match(source, /const a = \(1000 \+ 255\)/);
  assert.match(source, /const b = "ok"/);
  assert.match(source, /let c = a/);
  assert.doesNotMatch(source, /interface|declare|satisfies|identity/);
  assert.ok(diagnostics.some(d => d.includes('generic type parameters are erased')));
});

test('lowers enums and imported const enums', () => {
  const src = `
    import { Dir } from "./e.js";
    enum Color { Red, Green = 5, Blue }
    const c = Color.Blue;
    const d = Dir.Up;
  `;
  const { source, diagnostics } = compile(src, {
    modules: { './e.js': 'export const enum Dir { Up = "u", Down = "d" }' },
  });
  assert.deepEqual(diagnostics, []);
  assert.match(source, /const Color_Red = 0/);
  assert.match(source, /const Color_Green = 5/);
  assert.match(source, /const Color_Blue = 6/);
  assert.match(source, /const c = 6/);
  assert.match(source, /const d = "u"/);
  const r = run(source);
  assert.equal(r.error, undefined);
  assert.equal(r.state.vars.c, 6);
  assert.equal(r.state.vars.d, 'u');
});

test('resolves default, aliased, namespace and star re-exports', () => {
  const src = `
    import def, { a as alias } from "./m.js";
    import * as ns from "./m.js";
    import { z } from "./idx.js";
    import type { Unused } from "./m.js";
    const total = alias + ns.a + z;
  `;
  const modules = {
    './m.js': 'export type Unused = string; export const a = 3; export default function twice(n: number) { return n * 2; }',
    './idx.js': 'export * from "./m.js"; export const z = 7;',
  };
  const { source, diagnostics } = compile(src, { modules });
  assert.deepEqual(diagnostics, []);
  assert.match(source, /const a = 3/);
  assert.match(source, /const z = 7/);
  assert.match(source, /const total = a \+ a \+ z/);
  assert.doesNotMatch(source, /Unused|import/);
  const r = run(source);
  assert.equal(r.error, undefined);
  assert.equal(r.state.vars.total, 13);
});

test('flattens namespaces and resolves re-export chains', () => {
  const src = `
    namespace Utils {
      export const k = 5;
      export function add(x: number) { return x + k; }
    }
    import { renamed } from "./m2.js";
    const r = Utils.add(2) + renamed(3);
  `;
  const modules = {
    './m.js': 'export function helper(n: number) { return n * 2; }',
    './m2.js': 'export { helper as renamed } from "./m.js";',
  };
  const { source, diagnostics } = compile(src, { modules });
  assert.match(source, /const Utils_k = 5/);
  assert.match(source, /const r = 2 \+ Utils_k \+ 3 \* 2/);
  assert.ok(diagnostics.some(d => d.includes("namespace 'Utils' is flattened")));
  const r = run(source);
  assert.equal(r.error, undefined);
  assert.equal(r.state.vars.r, 13);
});

test('supports destructuring declarations with holes and defaults', () => {
  const src = `
    const [a, , b = 10] = [1, 2];
    const { x, y: z } = { x: 4, y: 5 };
  `;
  const { source, diagnostics } = compile(src);
  assert.deepEqual(diagnostics, []);
  assert.match(source, /const __arr_\d+ = \[1, 2\]/);
  assert.match(source, /let a = __arr_\d+\[1\]/);
  assert.match(source, /let b = 10/);
  assert.match(source, /if 3 <= len\(__arr_\d+\)/);
  assert.match(source, /let x = 4/);
  assert.match(source, /let z = 5/);
  const r = run(source);
  assert.equal(r.error, undefined);
  assert.equal(r.state.vars.a, 1);
  assert.equal(r.state.vars.b, 10);
  assert.equal(r.state.vars.x, 4);
  assert.equal(r.state.vars.z, 5);
});

test('supports template literals, ternaries and increment/decrement', () => {
  const src = `
    const label = text(\`Score: \${1_000 + 0xff}!\`);
    let n = 4;
    n++;
    const grade = n > 4 ? (n > 6 ? "great" : "good") : "low";
    setText(label, grade);
  `;
  const { source, diagnostics } = compile(src);
  assert.deepEqual(diagnostics, []);
  assert.match(source, /text\("Score: " \+ \(1000 \+ 255\) \+ "!"\) as label/);
  assert.match(source, /n \+= 1/);
  const r = run(source);
  assert.equal(r.error, undefined);
  assert.equal(r.state.elements.label.text, 'good');
});

test('lowers for, for-of over arrays, while, switch, break/continue', () => {
  const src = `
    let sum = 0;
    for (let i = 0; i < 4; i++) { sum += i; }
    for (const v of [10, 20, 30]) { sum += v; }
    let k = 0;
    while (k < 6) {
      k++;
      if (k == 2) { continue; }
      if (k == 5) { break; }
      sum += k;
    }
    let mode = "";
    switch (k) {
      case 5: mode = "five"; break;
      default: mode = "other";
    }
  `;
  const { source, diagnostics } = compile(src);
  assert.match(source, /for i in 0\.\.4 - 1/);
  assert.match(source, /for __i_\d+ in 1\.\.len\(__arr_\d+\)/);
  assert.match(source, /if k == 5 \{\s*mode = "five"/);
  assert.ok(diagnostics.some(d => d.includes('recursive helper function')));
  const r = run(source);
  assert.equal(r.error, undefined);
  // 0+1+2+3 = 6, +60 = 66, + (1+3+4) = 74
  assert.equal(r.state.vars.sum, 74);
  assert.equal(r.state.vars.mode, 'five');
});

test('supports arrow/function expressions, default parameters and Math aliases', () => {
  const src = `
    const sq = (n: number) => n * n;
    const result = sq(5);
    const out = text("");
    const show = function (label: string) { setText(out, label); };
    show("hi");
    let r = Math.min(Math.abs(-4), 3);
  `;
  const { source, diagnostics } = compile(src);
  assert.deepEqual(diagnostics, []);
  assert.match(source, /const result = 5 \* 5/);
  assert.match(source, /fn show\(label: string\)/);
  assert.match(source, /show\("hi"\)/);
  assert.match(source, /let r = min\(abs\(-4\), 3\)/);
  const r = run(source);
  assert.equal(r.error, undefined);
  assert.equal(r.state.elements.out.text, 'hi');
  assert.equal(r.state.vars.r, 3);
});

test('fills call-site default parameters for declared functions', () => {
  const src = `
    const out = text("");
    function show(n: number, suffix: string = "!") { setText(out, String(n) + suffix); }
    show(7);
  `;
  const { source } = compile(src);
  assert.match(source, /show\(7, "!"\)/);
});

test('lowers simple classes into flat fields and methods', () => {
  const src = `
    let total = 0;
    class Counter {
      n = 0;
      constructor(start: number) { this.n = start; }
      inc(v: number) { this.n += v; total += v; }
    }
    const c = new Counter(5);
    c.inc(3);
  `;
  const { source, diagnostics } = compile(src);
  assert.deepEqual(diagnostics, []);
  assert.match(source, /fn c_init\(start: number\)/);
  assert.match(source, /fn c_inc\(v: number\)/);
  assert.match(source, /c_init\(5\)/);
  assert.match(source, /c_inc\(3\)/);
  const r = run(source);
  assert.equal(r.error, undefined);
  assert.equal(r.state.vars.c_n, 8);
  assert.equal(r.state.vars.total, 3);
});

test('supports class parameter properties and static members', () => {
  const src = `
    class Greeter {
      static prefix = "Hi ";
      constructor(public name: string) {}
      say() { setText(out, Greeter.prefix + this.name); }
    }
    const out = text("");
    const g = new Greeter("North");
    g.say();
  `;
  const { source, diagnostics } = compile(src);
  assert.deepEqual(diagnostics, []);
  const r = run(source);
  assert.equal(r.error, undefined);
  assert.equal(r.state.elements.out.text, 'Hi North');
});

test('supports stage, box, events and text options objects', () => {
  const src = `
    stage(400, 300, "#000000", () => {
      box("vertical", () => {
        const title = text("Start", { bold: true, color: color("#ffffff") });
        onTap(title, () => { finish(); });
      });
    });
    onEvery(1, () => {});
    onFrame(60, () => {});
  `;
  const { source, diagnostics } = compile(src);
  assert.deepEqual(diagnostics, []);
  assert.match(source, /stage\(400, 300, color\("#000000"\)\) \{/);
  assert.match(source, /box\("vertical"\) \{/);
  assert.match(source, /text\("Start", \{ bold: true, color: color\("#ffffff"\) \}\) as title/);
  assert.match(source, /when tap\(title\) \{/);
  assert.match(source, /when every\(1\) \{/);
  assert.match(source, /when frame\(60\) \{/);
});

test('preserves line comments when requested', () => {
  const src = `// top comment\nlet x = 1;\nif (x == 1) {\n  // inner\n  x += 1;\n}`;
  const { source } = compile(src, { preserveComments: true });
  assert.match(source, /^\/\/ top comment\nlet x = 1/);
  assert.match(source, /  \/\/ inner\n  x \+= 1/);
  const r = run(source);
  assert.equal(r.error, undefined);
  assert.equal(r.state.vars.x, 2);
});

test('reports clear diagnostics for unsupported constructs', () => {
  const noLocal = compile('import { x } from "some-package";');
  assert.ok(noLocal.diagnostics.some(d => d.includes('only local imports are bundled')));

  const missing = compile('import { x } from "./does-not-exist.ts";');
  assert.ok(missing.diagnostics.some(d => d.includes('could not resolve import')));

  assert.throws(() => compile('function f(x: number) { const y = x + 1; return y; }'), /return values/);
  assert.throws(() => compile('let x = 1; let y = x ** 2;'), /not supported/);
});

test('compileAndRun executes a modern-style TypeScript script', () => {
  const src = `
    interface Config { max: number }
    const cfg: Config = { max: 3 };
    const label = text("0");
    let acc = 0;
    for (const i of [1, 2, 3, 4]) {
      if (i > cfg.max) break;
      acc += i;
    }
    setText(label, \`total=\${acc}\`);
  `;
  const { compiled, result } = compileAndRun(src);
  assert.match(compiled.source, /const cfg_max = 3/);
  assert.match(compiled.source, /if i > cfg_max/);
  assert.equal(result.error, undefined);
  assert.equal(result.state.vars.acc, 6);
  assert.equal(result.state.elements.label.text, 'total=6');
});
