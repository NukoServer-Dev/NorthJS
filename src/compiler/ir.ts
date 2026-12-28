/**
 * NorthScript IR and printer.
 *
 * The TypeScript frontend (Program + TransformerFactory) lowers source code into
 * this small, typed tree before emitting NorthScript text.
 */

export type NorthType = 'number' | 'string' | 'boolean';

export interface NSNode {
  line?: number | undefined;
  /** Leading // comments, preserved when `preserveComments` is enabled. */
  comments?: string[] | undefined;
}

export type NSExpr =
  | (NSNode & { kind: 'lit'; value: string | number | boolean })
  | (NSNode & { kind: 'ident'; name: string })
  | (NSNode & { kind: 'paren'; expr: NSExpr })
  | (NSNode & { kind: 'array'; items: NSExpr[] })
  | (NSNode & { kind: 'object'; props: { key: string; value: NSExpr }[] })
  | (NSNode & { kind: 'unary'; op: '-' | '!'; expr: NSExpr })
  | (NSNode & { kind: 'binary'; op: string; left: NSExpr; right: NSExpr })
  | (NSNode & { kind: 'index'; object: NSExpr; index: NSExpr })
  | (NSNode & { kind: 'call'; callee: string; args: NSExpr[] });

export interface NSParam {
  name: string;
  type: NorthType;
}

export type NSStmt =
  | (NSNode & { kind: 'var'; decl: 'let' | 'const'; name: string; init: NSExpr })
  | (NSNode & { kind: 'assign'; op: string; target: NSExpr; value: NSExpr })
  | (NSNode & { kind: 'expr'; expr: NSExpr })
  | (NSNode & { kind: 'if'; cond: NSExpr; then: NSStmt[]; else?: NSStmt[] | undefined })
  | (NSNode & { kind: 'for'; name: string; start: NSExpr; end: NSExpr; body: NSStmt[] })
  | (NSNode & { kind: 'return' })
  | (NSNode & { kind: 'fn'; name: string; params: NSParam[]; body: NSStmt[] })
  | (NSNode & {
      kind: 'when';
      event: 'start' | 'tap' | 'every' | 'frame';
      args: NSExpr[];
      indexName?: string | undefined;
      body: NSStmt[];
    })
  | (NSNode & {
      kind: 'element';
      ctor: string;
      args: NSExpr[];
      asName?: string | undefined;
      body?: NSStmt[] | undefined;
    })
  | (NSNode & { kind: 'comment'; text: string });

export function lit(value: string | number | boolean): NSExpr {
  return { kind: 'lit', value };
}

export function ident(name: string): NSExpr {
  return { kind: 'ident', name };
}

export function binary(op: string, left: NSExpr, right: NSExpr): NSExpr {
  return { kind: 'binary', op, left, right };
}

export function printNorthScript(statements: NSStmt[]): string {
  const lines = printStatements(statements, 0);
  return lines.length ? lines.join('\n').trimEnd() + '\n' : '';
}

function ind(level: number): string {
  return '  '.repeat(level);
}

function printComments(node: NSNode, level: number): string[] {
  return (node.comments ?? []).map(c => ind(level) + c);
}

function printStatements(statements: NSStmt[], level: number): string[] {
  const out: string[] = [];
  for (const stmt of statements) {
    out.push(...printComments(stmt, level));
    out.push(...printStatement(stmt, level));
  }
  return out;
}

function printBlock(statements: NSStmt[], level: number, prefix = ''): string {
  if (statements.length === 0) return prefix + '{\n' + ind(level) + '}';
  return prefix + '{\n' + printStatements(statements, level + 1).join('\n') + '\n' + ind(level) + '}';
}

function printStatement(stmt: NSStmt, level: number): string[] {
  switch (stmt.kind) {
    case 'comment':
      // Comments are emitted by printComments.
      return [];
    case 'var':
      return [ind(level) + `${stmt.decl} ${stmt.name} = ${printExpr(stmt.init)}`];
    case 'assign':
      return [ind(level) + `${printExpr(stmt.target)} ${stmt.op} ${printExpr(stmt.value)}`];
    case 'expr':
      return [ind(level) + printExpr(stmt.expr)];
    case 'return':
      return [ind(level) + 'return'];
    case 'fn': {
      const params = stmt.params.map(p => `${p.name}: ${p.type}`).join(', ');
      return [ind(level) + `fn ${stmt.name}(${params}) ` + printBlock(stmt.body, level)];
    }
    case 'if': {
      let out = ind(level) + `if ${printExpr(stmt.cond)} ` + printBlock(stmt.then, level);
      if (stmt.else) {
        if (stmt.else.length === 1 && stmt.else[0]!.kind === 'if') {
          const nested = printStatement(stmt.else[0]!, level)[0]!;
          out += ' else ' + nested.trimStart();
        } else {
          out += ' else ' + printBlock(stmt.else, level).trimStart();
        }
      }
      return [out];
    }
    case 'for':
      return [ind(level) + `for ${stmt.name} in ${printExpr(stmt.start)}..${printExpr(stmt.end)} ` + printBlock(stmt.body, level)];
    case 'when': {
      let header = `when ${stmt.event}`;
      if (stmt.event === 'tap') {
        const target = stmt.args[0] ? printExpr(stmt.args[0]) : '';
        header += `(${target}${stmt.indexName ? ', ' + stmt.indexName : ''})`;
      } else if (stmt.args.length > 0) {
        header += `(${stmt.args.map(printExpr).join(', ')})`;
      }
      return [ind(level) + header + ' ' + printBlock(stmt.body, level)];
    }
    case 'element': {
      const head = `${stmt.ctor}(${stmt.args.map(printExpr).join(', ')})` + (stmt.asName ? ` as ${stmt.asName}` : '');
      if (stmt.body) return [ind(level) + head + ' ' + printBlock(stmt.body, level)];
      return [ind(level) + head];
    }
  }
}

export function printExpr(expr: NSExpr): string {
  switch (expr.kind) {
    case 'lit':
      return typeof expr.value === 'string' ? JSON.stringify(expr.value) : String(expr.value);
    case 'ident':
      return expr.name;
    case 'paren':
      return `(${printExpr(expr.expr)})`;
    case 'array':
      return `[${expr.items.map(printExpr).join(', ')}]`;
    case 'object':
      return `{ ${expr.props.map(p => `${p.key}: ${printExpr(p.value)}`).join(', ')} }`;
    case 'unary': {
      const inner = expr.expr.kind === 'binary' ? `(${printExpr(expr.expr)})` : printExpr(expr.expr);
      return expr.op + inner;
    }
    case 'binary':
      return `${printExpr(expr.left)} ${expr.op} ${printExpr(expr.right)}`;
    case 'index':
      return `${printExpr(expr.object)}[${printExpr(expr.index)}]`;
    case 'call':
      return `${expr.callee}(${expr.args.map(printExpr).join(', ')})`;
  }
}
