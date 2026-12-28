# NorthJS

TypeScript（のサブセット）を **NorthScript**（https://north.rip/i/profile-decorations/spec）に変換するパッケージです。

> 注意: これは North.rip の公式実装ではなく、TypeScriptの全機能はサポートしません（NorthScriptに対応する機能のみ）。

## インストール

```bash
npm install @nekodev123/northjs
```

## 使い方

`.ts` で NorthScript 用のソースを書くときは、`@nekodev123/northjs/dsl`（または `northjs/dsl`）の型付き関数を import できます（実行用スタブなので、直接実行はせず `compile()` にソース文字列として渡します）。

```ts
import { button, onTap, setText, text } from "northjs/dsl";

let count = 0;
const score = text("0");
const add = button("+1");

onTap(add, () => {
  count += 1;
  setText(score, count);
});
```

### import を含む複数ファイル -> 1つの NorthScript

ローカルな `import`（`./` / `../`）は再帰的に解決して1本の NorthScript にバンドルします。DSL の import と型宣言は出力されません。

```js
import { readFileSync, writeFileSync } from "node:fs";
import { compile } from "@nekodev123/northjs";

const entry = "example/hello.ts";
const { source, diagnostics } = compile(readFileSync(entry, "utf8"), { filename: entry });
writeFileSync(entry.replace(/\.ts$/, ".ns"), source, "utf8");
```

`example/compile.js` でも変換できます: `node example/compile.js example/hello.ts`

`return <式>` を持つ単一式の関数は呼び出し箇所へインライン展開されます（NorthScript に値を返す `return` はないため）。値を返せない `return` はコンパイル時にエラーになります。

## TypeScript Compiler API によるコンパイル

コンパイラは TypeScript Compiler API (`ts.createProgram` / `ts.transform`) を使用した複数段階のパイプラインで動作します。

1. **モジュール解決**: 仮想 `ts.CompilerHost` と `ts.resolveModuleName` でローカル import を再帰的に解決し、依存順にバンドルします（`options.modules` でメモリ上のモジュールも渡せます）。
2. **正規化 (`ts.transform`)**: 型注釈・インターフェース・型エイリアス・`as`/`satisfies`・`declare` などを除去し、import エイリアス / namespace / enum / `Math.*` などを正規化します。
3. **IR 生成**: 正規化済み AST を NorthScript 用の型付き IR へ lowered します）。
4. **出力**: IR プリンタで NorthScript を生成し、表現できない構文は `file:line` 付きの `diagnostics` として報告します。

### 対応する主な TypeScript の書き方

- 型注釈、ジェネリクス、インターフェース、型エイリアス、`as` / `satisfies` / `!` / `declare`（消去）
- `enum` / `const enum`、`namespace`、default / named / namespace import、`export *`、再エクスポート
- 分割代入（配列・オブジェクト、ホール・初期値付き）、オブジェクトリテラルのフラット化（`cfg.max` → `cfg_max`）
- テンプレート文字列、数値リテラルの区切り文字 (`1_000`)、`Math.random()` / `min` / `max` / `abs`
- `for` / `for..of` / `while` / `do..while` / `switch` / `break` / `continue`、三項演算子
- アロー関数・関数式（値を返す単一式はインライン展開、手続き本体は `fn`）
- 単純な `class`（フィールド、コンストラクタ、メソッド、パラメータプロパティ、`static` メンバ）
- 行コメント保持（`preserveComments: true`）

> NorthScript に直接対応しない機能（`new` の複雑な使用、継承、メソッド呼び出し、値を返す `return`、演算子 `**` / ビット演算など）はエラーまたは diagnostics で通知されます。

## 開発

```bash
npm run build
npm test
```
