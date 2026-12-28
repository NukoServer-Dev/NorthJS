import test from 'node:test';
import assert from 'node:assert/strict';
import { compile, run, compileAndRun } from '../dist/index.js';

test('compiles a simple counter (TS -> NorthScript)', () => {
  const ts = `
let count = 0
const score = text("0")
const add = button("+1")

onTap(add, () => {
  count = count + 1
  setText(score, count)
})
`;
  const { source, diagnostics } = compile(ts);
  assert.deepEqual(diagnostics, []);
  assert.match(source, /let count = 0/);
  assert.match(source, /text\("0"\) as score/);
  assert.match(source, /button\("\+1"\) as add/);
  assert.match(source, /when tap\(add\) \{/);
  assert.match(source, /setText\(score, count\)/);
});

test('runs a tap counter', () => {
  const ns = `let count = 0
text("0") as score
button("+1") as add

when tap(add) {
  count += 1
  setText(score, count)
}
`;
  const result = run(ns, { events: [ {type:'tap', target:'add'}, {type:'tap', target:'add'} ] });
  assert.equal(result.error, undefined);
  assert.equal(result.state.vars.count, 2);
  assert.equal(result.state.elements.score.text, '2');
});

test('compiles and runs a function + if/else', () => {
  const ts = `
let score = 0
const label = text("0")
const bonus = button("+5")

function add(points: number) {
  if (points <= 0) { return }
  score += points
  setText(label, score)
}

onTap(bonus, () => { add(5) })
`;
  const { compiled, result } = compileAndRun(ts, { run: { events: [{type:'tap', target:'bonus'}] } });
  assert.match(compiled.source, /fn add\(points: number\) \{/);
  assert.equal(result.error, undefined);
  assert.equal(result.state.vars.score, 5);
  assert.equal(result.state.elements.label.text, '5');
});

test('compiles for-of range and grid operations', () => {
  const ts = `
const board = grid(3, 3)
onStart(() => {
  for (const i of range(1, 9)) {
    setCell(board, i, "")
  }
})
`;
  const { source } = compile(ts);
  assert.match(source, /grid\(3, 3\) as board/);
  assert.match(source, /when start \{/);
  assert.match(source, /for i in 1\.\.9 \{/);
});

test('runs grid line/full and finish', () => {
  const ns = `grid(3, 3) as board
text("") as status
let done = false

when start {
  setCell(board, 1, "x")
  setCell(board, 2, "x")
  setCell(board, 3, "x")
  if (line(board, "x", 3)) {
    setText(status, "win")
    finish()
  }
}
`;
  const r = run(ns);
  assert.equal(r.error, undefined);
  assert.equal(r.state.elements.status.text, 'win');
  assert.equal(r.state.finished, true);
});

test('compiles array literal and len/array()', () => {
  const ts = `
const marks = ["a", "b"]
let points = array(3, 0)
onStart(() => {
  points[1] = 1
  setText(label, len(points))
})
const label = text("")
`;
  const { source } = compile(ts);
  assert.match(source, /const marks = \["a", "b"\]/);
  assert.match(source, /let points = array\(3, 0\)/);
  assert.match(source, /points\[1\] = 1/);
  assert.match(source, /setText\(label, len\(points\)\)/);
});
