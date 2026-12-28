import type { NorthValue, RunEvent, RunOptions, RunResult, RuntimeSnapshot, RuntimeState, GridState, ElementState, SpriteState, StageState } from '../types/northscript.js';

interface FuncDef { params: {name:string; type:'number'|'string'|'boolean'}[]; body: Stmt[]; }
interface Stmt { kind: string; [k: string]: any; }
interface Program {
  nodes: any[];
  funcs: Map<string, FuncDef>;
  start: Stmt[];
  taps: Map<string, { indexName?: string; body: Stmt[] }>;
  every: { seconds: number; body: Stmt[] }[];
  frame?: { fps: number; body: Stmt[] };
}

class RuntimeError extends Error {
  line: number;
  constructor(line: number, message: string) { super(`${line}: ${message}`); this.line = line; }
}

export function runNorthScript(source: string, options: RunOptions = {}): RunResult {
  const maxSteps = options.maxSteps ?? 200000;
  const program = parseProgram(source);
  const state: RuntimeState = {
    vars: {},
    elements: {},
    grids: {},
    sprites: {},
    finished: false,
    output: [],
  };
  if (options.counters) {
    // pre-seed counters (elements created later will pick up)
  }
  const snapshots: RuntimeSnapshot[] = [];
  const ctx = new ExecContext(program, state, maxSteps, options);

  try {
    // initialize top-level declarations and elements
    ctx.execTopLevel(program.nodes);

    // seed counter values if provided
    if (options.counters) {
      for (const [k, v] of Object.entries(options.counters)) {
        for (const el of Object.values(state.elements)) {
          if (el.kind === 'counter' && el.counter === k) el.value = v as number;
        }
      }
    }

    const events = options.events && options.events.length ? options.events : [{ type: 'start' } as RunEvent];
    // auto-run start if present and not explicitly included? only if user didn't pass events
    const hasExplicit = !!(options.events && options.events.length);
    const eventList: RunEvent[] = hasExplicit ? options.events! : (program.start.length ? [{type:'start'}] : []);

    // if no events and no start, still snapshot initial state
    if (eventList.length === 0) {
      snapshots.push(snapshotOf({type:'start'}, state));
    }

    for (const ev of eventList) {
      if (state.finished) break;
      ctx.handleEvent(ev);
      snapshots.push(snapshotOf(ev, state));
    }
  } catch (e: any) {
    return { state, snapshots, error: e?.message ?? String(e) };
  }

  return { state, snapshots };
}

function snapshotOf(event: RunEvent, state: RuntimeState): RuntimeSnapshot {
  const texts: Record<string, string> = {};
  for (const [k, el] of Object.entries(state.elements)) {
    if (el.kind === 'text') texts[k] = el.text ?? '';
    if (el.kind === 'counter') texts[k] = `${el.text ?? el.counter ?? k} ${el.value ?? 0}`;
  }
  const grids: Record<string, string[]> = {};
  for (const [k, g] of Object.entries(state.grids)) grids[k] = [...g.cells];
  return { event, texts, grids, vars: { ...state.vars }, finished: state.finished };
}

// -------------------- Parser --------------------

function parseProgram(source: string): Program {
  const p = new Parser(source);
  return p.parseProgram();
}

type Tok = { text: string; line: number };

class Parser {
  toks: Tok[];
  i = 0;
  constructor(source: string) { this.toks = tokenize(source); }
  peek(): Tok { return this.toks[this.i] ?? { text: '', line: this.toks[this.toks.length-1]?.line ?? 1 }; }
  at(t: string): boolean { return this.peek().text === t; }
  eat(t?: string): Tok {
    const tok = this.peek();
    if (t && tok.text !== t) throw new RuntimeError(tok.line, `「${t}」が必要です`);
    this.i++;
    return tok;
  }
  tryEat(t: string): boolean { if (this.at(t)) { this.i++; return true; } return false; }
  eof(): boolean { return this.peek().text === ''; }

  parseProgram(): Program {
    const nodes: any[] = [];
    const funcs = new Map<string, FuncDef>();
    let start: Stmt[] = [];
    const taps = new Map<string, { indexName?: string; body: Stmt[] }>();
    const every: { seconds: number; body: Stmt[] }[] = [];
    let frame: { fps: number; body: Stmt[] } | undefined;

    while (!this.eof()) {
      if (this.at('fn')) { const f = this.parseFn(); funcs.set(f.name, f.def); continue; }
      if (this.at('when')) {
        this.eat('when');
        if (this.tryEat('start')) { start = this.parseBlock(); continue; }
        if (this.tryEat('tap')) {
          this.eat('(');
          const target = this.parseNameOrString();
          let indexName: string | undefined;
          if (this.tryEat(',')) indexName = this.eat().text;
          this.eat(')');
          const body = this.parseBlock();
          taps.set(target, indexName ? { indexName, body } : { body });
          continue;
        }
        if (this.tryEat('every')) {
          this.eat('(');
          const sec = Number(this.eat().text);
          this.eat(')');
          every.push({ seconds: sec, body: this.parseBlock() });
          continue;
        }
        if (this.tryEat('frame')) {
          this.eat('(');
          const fps = Number(this.eat().text);
          this.eat(')');
          frame = { fps, body: this.parseBlock() };
          continue;
        }
        throw new RuntimeError(this.peek().line, 'Unsupported when event');
      }
      nodes.push(this.parseTopNode());
    }
    const prog: Program = { nodes, funcs, start, taps, every };
    if (frame) prog.frame = frame;
    return prog;
  }

  parseFn(): { name: string; def: FuncDef } {
    this.eat('fn');
    const name = this.eat().text;
    this.eat('(');
    const params: {name:string; type:'number'|'string'|'boolean'}[] = [];
    if (!this.at(')')) {
      do {
        const pname = this.eat().text;
        this.eat(':');
        const t = this.eat().text as any;
        params.push({ name: pname, type: t });
      } while (this.tryEat(','));
    }
    this.eat(')');
    const body = this.parseBlock();
    return { name, def: { params, body } };
  }

  parseTopNode(): any {
    // let/const
    if (this.at('let') || this.at('const')) return this.parseVar();
    // element declarations
    if (this.isElementStart()) return this.parseElement();
    // other statement
    return this.parseStmt();
  }

  isElementStart(): boolean {
    const t = this.peek().text;
    return ['text','button','grid','box','stage','counter','image'].includes(t);
  }

  parseNameOrString(): string {
    const tok = this.peek();
    if (tok.text.startsWith('"') || tok.text.startsWith("'")) {
      this.i++; return parseStringToken(tok);
    }
    this.i++; return tok.text;
  }

  parseElement(): any {
    const kind = this.eat().text;
    if (kind === 'box') {
      this.eat('(');
      const dir = parseStringToken(this.eat());
      this.eat(')');
      let name: string | undefined;
      if (this.tryEat('as')) name = this.eat().text;
      const children = this.parseElementBlock();
      return { nodeKind: 'element', kind, dir, name, children, line: this.peek().line };
    }
    if (kind === 'stage') {
      this.eat('(');
      const w = Number(this.eat().text); this.eat(',');
      const h = Number(this.eat().text); this.eat(',');
      const bg = this.parseColorArg();
      this.eat(')');
      const children = this.parseElementBlock();
      return { nodeKind: 'stage', width: w, height: h, background: bg, children };
    }
    // generic element call
    this.eat('(');
    const args: any[] = [];
    if (!this.at(')')) {
      do { args.push(this.parseArgExpr()); } while (this.tryEat(','));
    }
    this.eat(')');
    let name: string | undefined;
    if (this.tryEat('as')) name = this.eat().text;
    return { nodeKind: 'element', kind, args, name, line: this.peek().line };
  }

  parseArgExpr(): any {
    // could be options object { bold: true, color: color("#..") } or plain expr
    if (this.at('{')) return this.parseObjectLiteral();
    return this.parseExpr();
  }

  parseObjectLiteral(): any {
    this.eat('{');
    const obj: any = {};
    if (!this.at('}')) {
      do {
        const key = this.eat().text;
        this.eat(':');
        obj[key] = this.parseExpr();
      } while (this.tryEat(','));
    }
    this.eat('}');
    return { kind: 'object', value: obj };
  }

  parseColorArg(): string {
    // color("...") or "..."
    if (this.at('color')) {
      this.eat('color'); this.eat('(');
      const v = parseStringToken(this.eat());
      this.eat(')');
      return v;
    }
    return parseStringToken(this.eat());
  }

  parseElementBlock(): any[] {
    this.eat('{');
    const children: any[] = [];
    while (!this.at('}') && !this.eof()) {
      if (this.isElementStart()) children.push(this.parseElement());
      else children.push(this.parseStmt());
    }
    this.eat('}');
    return children;
  }

  parseVar(): Stmt {
    const isConst = this.eat().text === 'const';
    const name = this.eat().text;
    this.eat('=');
    // array literal or array() or expr
    if (this.at('[')) {
      this.eat('[');
      const items: any[] = [];
      if (!this.at(']')) { do { items.push(this.parseExpr()); } while (this.tryEat(',')); }
      this.eat(']');
      return { kind: 'var', isConst, name, arrayLiteral: items, line: this.peek().line };
    }
    if (this.at('array')) {
      this.eat('array'); this.eat('(');
      const len = this.parseExpr(); this.eat(','); const init = this.parseExpr(); this.eat(')');
      return { kind: 'var', isConst, name, arrayCtor: { len, init }, line: this.peek().line };
    }
    // could be element with as-name form handled at top-level; here it's plain
    if (this.isElementStart()) {
      const el = this.parseElement();
      // el has name maybe; override with var name
      el.name = el.name || name;
      el.boundTo = name;
      return { kind: 'element', element: el, isConst, name };
    }
    const expr = this.parseExpr();
    return { kind: 'var', isConst, name, expr, line: this.peek().line };
  }

  parseStmt(): Stmt {
    if (this.at('let') || this.at('const')) return this.parseVar();
    if (this.at('if')) return this.parseIf();
    if (this.at('for')) return this.parseFor();
    if (this.at('return')) { const t = this.eat('return'); return { kind: 'return', line: t.line }; }
    if (this.isElementStart()) { const el = this.parseElement(); return { kind: 'element', element: el }; }
    // assignment or expression
    return this.parseExprStmt();
  }

  parseIf(): Stmt {
    const t = this.eat('if');
    const cond = this.parseExpr();
    const then = this.parseBlock();
    let elseBody: Stmt[] | undefined;
    if (this.tryEat('else')) {
      if (this.at('if')) { elseBody = [this.parseIf()]; }
      else elseBody = this.parseBlock();
    }
    return { kind: 'if', cond, then, else: elseBody, line: t.line };
  }

  parseFor(): Stmt {
    const t = this.eat('for');
    const name = this.eat().text;
    this.eat('in');
    const start = this.parseExpr();
    this.eat('..');
    const end = this.parseExpr();
    const body = this.parseBlock();
    return { kind: 'for', name, start, end, body, line: t.line };
  }

  parseBlock(): Stmt[] {
    this.eat('{');
    const out: Stmt[] = [];
    while (!this.at('}') && !this.eof()) {
      out.push(this.parseStmt());
    }
    this.eat('}');
    return out;
  }

  parseExprStmt(): Stmt {
    const expr = this.parseExpr();
    // assignment?
    if (expr.kind === 'ident' || expr.kind === 'index') {
      if (['=','+=','-=','*=','/=','%='].includes(this.peek().text)) {
        const op = this.eat().text;
        const value = this.parseExpr();
        return { kind: 'assign', target: expr, op, value, line: this.peek().line };
      }
    }
    return { kind: 'expr', expr, line: this.peek().line };
  }

  parseExpr(): any { return this.parseOr(); }
  parseOr(): any {
    let left = this.parseAnd();
    while (this.at('||')) { const op = this.eat().text; left = { kind:'bin', op, left, right: this.parseAnd() }; }
    return left;
  }
  parseAnd(): any {
    let left = this.parseEq();
    while (this.at('&&')) { const op = this.eat().text; left = { kind:'bin', op, left, right: this.parseEq() }; }
    return left;
  }
  parseEq(): any {
    let left = this.parseRel();
    while (this.at('==') || this.at('!=')) { const op = this.eat().text; left = { kind:'bin', op, left, right: this.parseRel() }; }
    return left;
  }
  parseRel(): any {
    let left = this.parseAdd();
    while (['<','<=','>','>='].includes(this.peek().text)) { const op = this.eat().text; left = { kind:'bin', op, left, right: this.parseAdd() }; }
    return left;
  }
  parseAdd(): any {
    let left = this.parseMul();
    while (this.at('+') || this.at('-')) { const op = this.eat().text; left = { kind:'bin', op, left, right: this.parseMul() }; }
    return left;
  }
  parseMul(): any {
    let left = this.parseUnary();
    while (['*','/','%'].includes(this.peek().text)) { const op = this.eat().text; left = { kind:'bin', op, left, right: this.parseUnary() }; }
    return left;
  }
  parseUnary(): any {
    if (this.at('-')) { this.eat('-'); return { kind:'unary', op:'-', expr: this.parseUnary() }; }
    if (this.at('!')) { this.eat('!'); return { kind:'unary', op:'!', expr: this.parseUnary() }; }
    return this.parsePostfix();
  }
  parsePostfix(): any {
    let expr = this.parsePrimary();
    while (true) {
      if (this.tryEat('[')) { const index = this.parseExpr(); this.eat(']'); expr = { kind:'index', obj: expr, index }; continue; }
      break;
    }
    return expr;
  }
  parsePrimary(): any {
    const tok = this.peek();
    if (tok.text === '(') { this.eat('('); const e = this.parseExpr(); this.eat(')'); return e; }
    if (tok.text.startsWith('"') || tok.text.startsWith("'")) { this.i++; return { kind:'lit', value: parseStringToken(tok) }; }
    if (/^\d+(?:\.\d+)?$/.test(tok.text)) { this.i++; return { kind:'lit', value: Number(tok.text) }; }
    if (tok.text === 'true') { this.i++; return { kind:'lit', value: true }; }
    if (tok.text === 'false') { this.i++; return { kind:'lit', value: false }; }
    // call or ident
    if (/^[A-Za-z_\u0080-\uFFFF]/.test(tok.text) || tok.text === 'len' || tok.text === 'cell' || tok.text === 'line' || tok.text === 'full') {
      this.i++;
      const name = tok.text;
      if (this.at('(')) {
        this.eat('(');
        const args: any[] = [];
        if (!this.at(')')) { do { args.push(this.parseArgExpr()); } while (this.tryEat(',')); }
        this.eat(')');
        return { kind:'call', name, args, line: tok.line };
      }
      return { kind:'ident', name, line: tok.line };
    }
    throw new RuntimeError(tok.line, `Unexpected token: ${tok.text || 'EOF'}`);
  }
}

function tokenize(source: string): Tok[] {
  const out: Tok[] = [];
  // Note: JS/TS regex does not support \p{L} the same as the worker; use a permissive identifier pattern.
  const re = /\r\n|\n+|[^\S\r\n]+|\/\/[^\r\n]*|"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'|[A-Za-z_\u00A0-\uFFFF][A-Za-z0-9_\u00A0-\uFFFF]*|==|!=|>=|<=|&&|\|\||\+=|-=|\*=|\/=|%=|\.\.|\d+(?:\.\d+)?|[()\[\]{},:;]|./gu;
  let line = 1;
  for (const m of source.matchAll(re)) {
    const t = m[0];
    if (t === '\n' || t === '\r\n' || /^\n+$/.test(t)) { line += t === '\r\n' ? 1 : t.length; continue; }
    if (/^[^\S\r\n]+$/.test(t)) continue;
    if (t.startsWith('//')) continue;
    out.push({ text: t, line });
  }
  out.push({ text: '', line });
  return out;
}

function parseStringToken(tok: Tok): string {
  const s = tok.text;
  try {
    if (s.startsWith("'")) {
      // convert single-quoted to JSON-style
      const inner = s.slice(1, -1).replace(/\\.|"/gu, (m) => m === "\\'" ? "'" : m === '"' ? '\\"' : m);
      return JSON.parse('"' + inner + '"');
    }
    return JSON.parse(s);
  } catch {
    throw new RuntimeError(tok.line, '文字列の解釈に失敗しました');
  }
}

// -------------------- Executor --------------------

class ExecContext {
  program: Program;
  state: RuntimeState;
  steps = 0;
  maxSteps: number;
  options: RunOptions;
  scopeStack: Map<string, NorthValue>[] = [];
  consts = new Set<string>();
  arrays = new Map<string, NorthValue[]>();
  // For stage/frame simulation
  keysHeld = new Set<string>();
  keysPressed = new Set<string>();
  frameCount = 0;

  constructor(program: Program, state: RuntimeState, maxSteps: number, options: RunOptions) {
    this.program = program;
    this.state = state;
    this.maxSteps = maxSteps;
    this.options = options;
  }

  err(line: number | undefined, msg: string): never { throw new RuntimeError(line ?? 1, msg); }
  tick(line?: number) { this.steps++; if (this.steps > this.maxSteps) this.err(line, '実行ステップ数の上限を超えました'); }

  execTopLevel(nodes: any[]) {
    for (const node of nodes) {
      if (node.nodeKind === 'element' || node.nodeKind === 'stage') { this.instElement(node); continue; }
      if (node.kind === 'var') { this.execVar(node, true); continue; }
      if (node.kind === 'element') { this.instElement(node.element); continue; }
      // other top-level statements (e.g. expression) - execute
      this.execStmt(node);
    }
  }

  instElement(node: any) {
    if (node.nodeKind === 'stage') {
      this.state.stage = { width: node.width, height: node.height, background: node.background };
      for (const ch of node.children || []) {
        if (ch.nodeKind === 'element') this.instElement(ch);
        else this.execStmt(ch);
      }
      return;
    }
    const kind = node.kind as string;
    const name = node.name as string | undefined;
    if (kind === 'box') {
      for (const ch of node.children || []) {
        if (ch.nodeKind === 'element') this.instElement(ch);
        else this.execStmt(ch);
      }
      return;
    }
    if (kind === 'text') {
      const args = node.args || [];
      const text = String(this.eval(args[0], node.line));
      let color: string | undefined;
      let bold = false;
      const opt = args[1];
      if (opt && opt.kind === 'object') {
        if (opt.value.bold) bold = !!this.eval(opt.value.bold, node.line);
        if (opt.value.color) color = String(this.eval(opt.value.color, node.line));
      }
      const key = name || `__text_${Object.keys(this.state.elements).length}`;
      this.state.elements[key] = { kind:'text', name: key, text, visible: true, enabled: true };
      if (name) this.state.vars[name] = text; // not required, but harmless to not do
      // store bold/color not needed for logic
      void color; void bold;
      return;
    }
    if (kind === 'button') {
      const label = String(this.eval((node.args||[])[0], node.line));
      const key = name || label;
      this.state.elements[key] = { kind:'button', name: key, text: label, visible: true, enabled: true };
      return;
    }
    if (kind === 'counter') {
      const counter = String(this.eval((node.args||[])[0], node.line)) as any;
      const label = String(this.eval((node.args||[])[1], node.line));
      const key = name || `__counter_${counter}`;
      const init = (this.options.counters && (this.options.counters as any)[counter]) ?? 0;
      this.state.elements[key] = { kind:'counter', name: key, text: label, counter, value: init, visible: true, enabled: true };
      return;
    }
    if (kind === 'image') {
      // no-op for runtime state (visual)
      return;
    }
    if (kind === 'grid') {
      const cols = Number(this.eval((node.args||[])[0], node.line));
      const rows = Number(this.eval((node.args||[])[1], node.line));
      const key = name || `__grid_${Object.keys(this.state.grids).length}`;
      this.state.grids[key] = { name: key, columns: cols, rows, cells: Array(cols*rows).fill(''), enabled: true };
      return;
    }
    if (kind === 'sprite') {
      const a = node.args || [];
      const key = name || `__sprite_${Object.keys(this.state.sprites).length}`;
      const sp: SpriteState = {
        name: key,
        x: Number(this.eval(a[0], node.line)),
        y: Number(this.eval(a[1], node.line)),
        width: Number(this.eval(a[2], node.line)),
        height: Number(this.eval(a[3], node.line)),
        color: String(this.eval(a[4], node.line)),
        visible: true,
      };
      const pix = a[5];
      if (pix && pix.kind === 'lit' && typeof pix.value === 'string') sp.pixels = pix.value.split('/');
      this.state.sprites[key] = sp;
      return;
    }
  }

  execVar(node: any, topLevel: boolean) {
    if (node.arrayLiteral) {
      const arr = node.arrayLiteral.map((e: any) => this.eval(e, node.line));
      this.arrays.set(node.name, arr);
      if (node.isConst) this.consts.add(node.name);
      return;
    }
    if (node.arrayCtor) {
      const len = Number(this.eval(node.arrayCtor.len, node.line));
      if (!Number.isInteger(len) || len < 1 || len > 100) this.err(node.line, '配列長は1..100の整数で指定してください');
      const init = this.eval(node.arrayCtor.init, node.line);
      this.arrays.set(node.name, Array.from({ length: len }, () => init));
      if (node.isConst) this.consts.add(node.name);
      return;
    }
    const val = this.eval(node.expr, node.line);
    this.setVar(node.name, val, true, node.isConst, node.line);
  }

  setVar(name: string, value: NorthValue, declare: boolean, isConst: boolean, line?: number) {
    if (declare) {
      // local if inside scope
      if (this.scopeStack.length > 0) {
        this.scopeStack[this.scopeStack.length - 1]!.set(name, value);
        if (isConst) this.consts.add(`local:${this.scopeStack.length-1}:${name}`);
        return;
      }
      this.state.vars[name] = value;
      if (isConst) this.consts.add(name);
      return;
    }
    // assignment
    // check local scopes from top
    for (let i = this.scopeStack.length - 1; i >= 0; i--) {
      const sc = this.scopeStack[i]!;
      if (sc.has(name)) {
        if (this.consts.has(`local:${i}:${name}`)) this.err(line, `const '${name}' は再代入できません`);
        sc.set(name, value);
        return;
      }
    }
    if (!(name in this.state.vars) && !this.arrays.has(name)) this.err(line, `未定義の変数です: ${name}`);
    if (this.consts.has(name)) this.err(line, `const '${name}' は再代入できません`);
    this.state.vars[name] = value;
  }

  getVar(name: string, line?: number): NorthValue {
    for (let i = this.scopeStack.length - 1; i >= 0; i--) {
      const sc = this.scopeStack[i]!;
      if (sc.has(name)) return sc.get(name)!;
    }
    if (name in this.state.vars) return this.state.vars[name]!;
    this.err(line, `未定義の変数です: ${name}`);
  }

  execStmt(node: Stmt): 'return' | void {
    if (!node) return;
    this.tick(node.line);
    if (this.state.finished) return;
    switch (node.kind) {
      case 'var': this.execVar(node, false); return;
      case 'element': this.instElement((node as any).element); return;
      case 'assign': this.execAssign(node); return;
      case 'expr': this.eval((node as any).expr, node.line); return;
      case 'return': return 'return';
      case 'if': {
        const cond = this.eval((node as any).cond, node.line);
        if (typeof cond !== 'boolean') this.err(node.line, '条件は真偽値である必要があります');
        const branch = cond ? (node as any).then : (node as any).else;
        if (branch) {
          for (const s of branch) { const r = this.execStmt(s); if (r === 'return') return 'return'; if (this.state.finished) return; }
        }
        return;
      }
      case 'for': {
        const start = this.evalInt((node as any).start, node.line);
        const end = this.evalInt((node as any).end, node.line);
        const name = (node as any).name;
        const scope = new Map<string, NorthValue>();
        this.scopeStack.push(scope);
        // loop variable is readonly in this scope
        const constKey = `local:${this.scopeStack.length-1}:${name}`;
        this.consts.add(constKey);
        try {
          for (let i = start; i <= end; i++) {
            scope.set(name, i);
            for (const s of (node as any).body) { const r = this.execStmt(s); if (r === 'return') return 'return'; if (this.state.finished) return; }
          }
        } finally {
          this.consts.delete(constKey);
          this.scopeStack.pop();
        }
        return;
      }
      default:
        this.err(node.line, `Unsupported statement kind: ${(node as any).kind}`);
    }
  }

  execAssign(node: any) {
    const op = node.op;
    const value = this.eval(node.value, node.line);
    if (node.target.kind === 'ident') {
      const name = node.target.name;
      if (op === '=') { this.setVar(name, value, false, false, node.line); return; }
      const cur = this.getVar(name, node.line);
      this.setVar(name, applyOp(cur, op, value, node.line), false, false, node.line);
      return;
    }
    if (node.target.kind === 'index') {
      const arrName = node.target.obj.kind === 'ident' ? node.target.obj.name : this.err(node.line, '配列代入の対象が不正です');
      const arr = this.arrays.get(arrName);
      if (!arr) this.err(node.line, `配列が見つかりません: ${arrName}`);
      if (this.consts.has(arrName)) this.err(node.line, `const配列は変更できません: ${arrName}`);
      const idx = this.evalInt(node.target.index, node.line);
      if (idx < 1 || idx > arr.length) this.err(node.line, `配列の添字が範囲外です: ${idx}`);
      const cur = arr[idx - 1]!;
      arr[idx - 1] = op === '=' ? value : applyOp(cur, op, value, node.line);
      return;
    }
    this.err(node.line, '代入先が不正です');
  }

  eval(node: any, line?: number): any {
    this.tick(line);
    switch (node.kind) {
      case 'lit': return node.value;
      case 'ident': {
        // could be an array used as value? no, arrays are only indexed/len/assigned
        if (this.arrays.has(node.name)) this.err(line, '配列はそのまま値として使えません');
        return this.getVar(node.name, line);
      }
      case 'index': {
        const arrName = node.obj.kind === 'ident' ? node.obj.name : this.err(line, '配列参照が不正です');
        const arr = this.arrays.get(arrName);
        if (!arr) this.err(line, `配列が見つかりません: ${arrName}`);
        const idx = this.evalInt(node.index, line);
        if (idx < 1 || idx > arr.length) this.err(line, `配列の添字が範囲外です: ${idx}`);
        return arr[idx - 1];
      }
      case 'unary': {
        const v = this.eval(node.expr, line);
        if (node.op === '-') { if (typeof v !== 'number') this.err(line, '数値が必要です'); return -v; }
        if (node.op === '!') { if (typeof v !== 'boolean') this.err(line, '真偽値が必要です'); return !v; }
        this.err(line, 'Unsupported unary');
      }
      case 'bin': return this.evalBin(node, line);
      case 'call': return this.evalCall(node, line);
      case 'object': {
        // evaluate object values lazily-ish
        const out: any = {};
        for (const [k, v] of Object.entries(node.value)) out[k] = this.eval(v as any, line);
        return out;
      }
      default:
        this.err(line, `Unsupported expr kind: ${node.kind}`);
    }
  }

  evalInt(node: any, line?: number): number {
    const v = this.eval(node, line);
    if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v)) return v;
    // allow numeric literal like 1.0? no, NorthScript expects ints in many places
    if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
    this.err(line, '整数が必要です');
  }

  evalBin(node: any, line?: number): any {
    const op = node.op;
    if (op === '&&') { const l = this.eval(node.left, line); if (typeof l !== 'boolean') this.err(line, '真偽値が必要です'); return l ? this.eval(node.right, line) : false; }
    if (op === '||') { const l = this.eval(node.left, line); if (typeof l !== 'boolean') this.err(line, '真偽値が必要です'); return l ? true : this.eval(node.right, line); }
    const l = this.eval(node.left, line);
    const r = this.eval(node.right, line);
    if (op === '+') {
      if (typeof l === 'string' || typeof r === 'string') return String(l) + String(r);
      if (typeof l === 'number' && typeof r === 'number') return l + r;
      this.err(line, '+ の型が不正です');
    }
    if (op === '-' || op === '*' || op === '/' || op === '%') {
      if (typeof l !== 'number' || typeof r !== 'number') this.err(line, '数値が必要です');
      const v = op === '-' ? l - r : op === '*' ? l * r : op === '/' ? l / r : l % r;
      if (!Number.isFinite(v)) this.err(line, '計算結果が不正です');
      return v;
    }
    if (op === '==' || op === '!=') {
      if (typeof l !== typeof r) this.err(line, '比較する型が一致しません');
      return op === '==' ? l === r : l !== r;
    }
    if (op === '<' || op === '<=' || op === '>' || op === '>=') {
      if (typeof l !== 'number' || typeof r !== 'number') this.err(line, '大小比較は数値のみです');
      return op === '<' ? l < r : op === '<=' ? l <= r : op === '>' ? l > r : l >= r;
    }
    this.err(line, `Unsupported operator: ${op}`);
  }

  evalCall(node: any, line?: number): any {
    const name = node.name;
    const args = node.args as any[];
    // builtins
    switch (name) {
      case 'len': {
        const a0 = args[0];
        if (a0?.kind === 'ident' && this.arrays.has(a0.name)) return this.arrays.get(a0.name)!.length;
        this.err(line, 'len() には配列名が必要です');
      }
      case 'cell': {
        const g = this.getGrid(this.resolveName(args[0], line), line);
        const idx = this.evalInt(args[1], line);
        this.checkCell(g, idx, line); return g.cells[idx-1];
      }
      case 'line': {
        const g = this.getGrid(this.resolveName(args[0], line), line);
        const mark = String(this.eval(args[1], line));
        const count = this.evalInt(args[2], line);
        return hasLine(g, mark, count);
      }
      case 'full': {
        const g = this.getGrid(this.resolveName(args[0], line), line);
        return g.cells.every(c => c !== '');
      }
      case 'setText': {
        const target = this.resolveElementName(args[0], line);
        const val = this.eval(args[1], line);
        const el = this.state.elements[target];
        if (el) el.text = String(val);
        return null;
      }
      case 'setVisible': {
        const target = this.resolveName(args[0], line);
        const val = this.eval(args[1], line);
        if (typeof val !== 'boolean') this.err(line, '真偽値が必要です');
        const el = this.state.elements[target]; if (el) el.visible = val;
        const sp = this.state.sprites[target]; if (sp) sp.visible = val;
        return null;
      }
      case 'setEnabled': {
        const target = this.resolveName(args[0], line);
        const val = this.eval(args[1], line);
        if (typeof val !== 'boolean') this.err(line, '真偽値が必要です');
        const el = this.state.elements[target]; if (el) el.enabled = val;
        const g = this.state.grids[target]; if (g) g.enabled = val;
        return null;
      }
      case 'setCell': {
        const g = this.getGrid(this.resolveName(args[0], line), line);
        const idx = this.evalInt(args[1], line);
        const val = String(this.eval(args[2], line));
        this.checkCell(g, idx, line);
        g.cells[idx-1] = val;
        return null;
      }
      case 'clear': {
        const g = this.getGrid(this.resolveName(args[0], line), line);
        g.cells.fill('');
        return null;
      }
      case 'move': {
        const sp = this.getSprite(this.resolveName(args[0], line), line);
        const dx = Number(this.eval(args[1], line));
        const dy = Number(this.eval(args[2], line));
        sp.x += dx; sp.y += dy; this.checkPos(sp, line); return null;
      }
      case 'setPosition': {
        const sp = this.getSprite(this.resolveName(args[0], line), line);
        sp.x = Number(this.eval(args[1], line));
        sp.y = Number(this.eval(args[2], line));
        this.checkPos(sp, line); return null;
      }
      case 'x': return this.getSprite(this.resolveName(args[0], line), line).x;
      case 'y': return this.getSprite(this.resolveName(args[0], line), line).y;
      case 'hit': {
        const a = this.getSprite(this.resolveName(args[0], line), line);
        const b = this.getSprite(this.resolveName(args[1], line), line);
        return a.visible && b.visible && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
      }
      case 'finish': this.state.finished = true; return null;
      case 'key': { const k = String(this.eval(args[0], line)); return this.keysHeld.has(k); }
      case 'pressed': { const k = String(this.eval(args[0], line)); return this.keysPressed.has(k); }
      case 'random': return Math.random();
      case 'min': return Math.min(Number(this.eval(args[0], line)), Number(this.eval(args[1], line)));
      case 'max': return Math.max(Number(this.eval(args[0], line)), Number(this.eval(args[1], line)));
      case 'abs': return Math.abs(Number(this.eval(args[0], line)));
      case 'color': return String(this.eval(args[0], line)); // passthrough
      // element constructors used as expressions (bare)
      case 'text': case 'button': case 'grid': case 'counter': case 'image': case 'sprite': case 'box': {
        // create anonymously / return name not needed; instantiate
        this.instElement({ nodeKind:'element', kind: name, args, name: undefined, line });
        return null;
      }
      default: {
        // user function
        const fn = this.program.funcs.get(name);
        if (!fn) this.err(line, `未定義の関数です: ${name}`);
        if (args.length !== fn.params.length) this.err(line, `関数 ${name} の引数数が一致しません`);
        const scope = new Map<string, NorthValue>();
        for (let i = 0; i < fn.params.length; i++) {
          const p = fn.params[i]!;
          const v = this.eval(args[i], line);
          if (typeof v !== p.type) this.err(line, `関数 ${name} の引数 ${p.name} は ${p.type} が必要です`);
          scope.set(p.name, v as NorthValue);
        }
        this.scopeStack.push(scope);
        // mark params const-like? spec says read-only
        const marks = fn.params.map((p, i) => `local:${this.scopeStack.length-1}:${p.name}`);
        marks.forEach(m => this.consts.add(m));
        try {
          for (const s of fn.body) { const r = this.execStmt(s); if (r === 'return') break; if (this.state.finished) break; }
        } finally {
          marks.forEach(m => this.consts.delete(m));
          this.scopeStack.pop();
        }
        return null;
      }
    }
  }

  resolveName(node: any, line?: number): string {
    if (node.kind === 'ident') return node.name;
    if (node.kind === 'lit' && typeof node.value === 'string') return node.value;
    const v = this.eval(node, line);
    return String(v);
  }
  resolveElementName(node: any, line?: number): string { return this.resolveName(node, line); }

  getGrid(name: string, line?: number): GridState {
    const g = this.state.grids[name]; if (!g) this.err(line, `grid が見つかりません: ${name}`); return g;
  }
  getSprite(name: string, line?: number): SpriteState {
    const s = this.state.sprites[name]; if (!s) this.err(line, `sprite が見つかりません: ${name}`); return s;
  }
  checkCell(g: GridState, idx: number, line?: number) {
    if (!Number.isInteger(idx) || idx < 1 || idx > g.cells.length) this.err(line, `マス番号が範囲外です: ${idx}`);
  }
  checkPos(sp: SpriteState, line?: number) {
    if (Math.abs(sp.x) > 4096 || Math.abs(sp.y) > 4096) this.err(line, '座標は -4096..4096 の範囲で指定してください');
  }

  handleEvent(ev: RunEvent) {
    if (this.state.finished && ev.type !== 'start') return;
    if (ev.type === 'start') {
      for (const s of this.program.start) { const r = this.execStmt(s); if (r === 'return' || this.state.finished) break; }
      return;
    }
    if (ev.type === 'tap') {
      // find handler by target name
      const h = this.program.taps.get(ev.target);
      if (!h) return;
      // if grid tap, bind index
      if (h.indexName !== undefined) {
        const scope = new Map<string, NorthValue>();
        scope.set(h.indexName, ev.index ?? 0);
        this.scopeStack.push(scope);
        const ck = `local:${this.scopeStack.length-1}:${h.indexName}`;
        this.consts.add(ck);
        try {
          for (const s of h.body) { const r = this.execStmt(s); if (r === 'return' || this.state.finished) break; }
        } finally { this.consts.delete(ck); this.scopeStack.pop(); }
      } else {
        for (const s of h.body) { const r = this.execStmt(s); if (r === 'return' || this.state.finished) break; }
      }
      return;
    }
    if (ev.type === 'tick') {
      // run matching every timers by name? we don't name them; run all
      for (const t of this.program.every) {
        for (const s of t.body) { const r = this.execStmt(s); if (r === 'return' || this.state.finished) break; }
        if (this.state.finished) break;
      }
      return;
    }
    if (ev.type === 'frame') {
      if (!this.program.frame) return;
      this.keysHeld = new Set(ev.keys || []);
      this.keysPressed = new Set(ev.pressed || []);
      for (const s of this.program.frame.body) { const r = this.execStmt(s); if (r === 'return' || this.state.finished) break; }
      this.keysPressed.clear();
      return;
    }
  }
}

function applyOp(cur: NorthValue, op: string, value: NorthValue, line?: number): NorthValue {
  if (op === '+=') {
    if (typeof cur === 'string' || typeof value === 'string') return String(cur) + String(value);
    if (typeof cur === 'number' && typeof value === 'number') return cur + value;
    throw new RuntimeError(line ?? 1, '+= の型が不正です');
  }
  if (typeof cur !== 'number' || typeof value !== 'number') throw new RuntimeError(line ?? 1, '数値が必要です');
  switch (op) {
    case '-=': return cur - value;
    case '*=': return cur * value;
    case '/=': if (!Number.isFinite(cur / value)) throw new RuntimeError(line ?? 1, '計算結果が不正です'); return cur / value;
    case '%=': if (!Number.isFinite(cur % value)) throw new RuntimeError(line ?? 1, '計算結果が不正です'); return cur % value;
  }
  throw new RuntimeError(line ?? 1, `Unsupported op ${op}`);
}

function hasLine(g: GridState, mark: string, count: number): boolean {
  if (count < 1 || count > 10) return false;
  const { columns: cols, rows, cells } = g;
  const at = (r: number, c: number) => cells[r * cols + c];
  // rows
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c <= cols - count; c++) {
      let ok = true; for (let k = 0; k < count; k++) if (at(r,c+k) !== mark || mark === '') { ok=false; break; } if (ok) return true;
    }
  }
  // cols
  for (let c = 0; c < cols; c++) {
    for (let r = 0; r <= rows - count; r++) {
      let ok = true; for (let k = 0; k < count; k++) if (at(r+k,c) !== mark || mark === '') { ok=false; break; } if (ok) return true;
    }
  }
  // diag down-right
  for (let r = 0; r <= rows - count; r++) {
    for (let c = 0; c <= cols - count; c++) {
      let ok = true; for (let k = 0; k < count; k++) if (at(r+k,c+k) !== mark || mark === '') { ok=false; break; } if (ok) return true;
    }
  }
  // diag up-right
  for (let r = count - 1; r < rows; r++) {
    for (let c = 0; c <= cols - count; c++) {
      let ok = true; for (let k = 0; k < count; k++) if (at(r-k,c+k) !== mark || mark === '') { ok=false; break; } if (ok) return true;
    }
  }
  return false;
}
