# NorthJS

TypeScript（のサブセット）を **NorthScript**（https://north.rip/i/profile-decorations/spec）に変換するパッケージです。

> 注意: これは North.rip の公式実装ではなく、TypeScriptの全機能はサポートしません（NorthScriptに対応する機能のみ）。

## インストール

```bash
npm install @nekodev123/northjs
```

## 使い方

`.ts` で NorthScript 用のソースを書くときは、`northjs/dsl` の型付き関数を import できます（実行用スタブなので、直接実行はせず `compile()` にソース文字列として渡します）。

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

## 開発

```bash
npm run build
npm test
```
