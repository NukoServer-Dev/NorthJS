import { readFileSync, writeFileSync } from "node:fs"
import { compile } from "./../dist/index.js"

const args = process.argv.slice(2);
if (args) {
    const hello = readFileSync(args + ".ts", "utf-8")
    writeFileSync(args + ".ns", compile(hello).source)
    console.log(`${args}.tsを${args}.nsに変換しました。`)
} else {
    console.log("node compile.js ファイル名.ts")
}