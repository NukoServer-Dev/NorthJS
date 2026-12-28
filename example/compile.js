import { readFileSync, writeFileSync } from "node:fs"
import { compile } from "./../dist/index.js"

const hello = readFileSync("hello.ts", "utf-8")
writeFileSync("hello.ns", compile(hello).source)