import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { compile } from "./../dist/index.js";

const args = process.argv.slice(2);
if (args.length > 0) {
  const name = args[0];
  const candidate = path.resolve(name.endsWith(".ts") ? name : `${name}.ts`);
  const input = readFileSyncSafe(candidate)
    ? candidate
    : path.resolve("example", name.endsWith(".ts") ? name : `${name}.ts`);
  const output = input.replace(/\.ts$/i, ".ns");
  const source = readFileSync(input, "utf-8");
  const result = compile(source, { filename: input });
  writeFileSync(output, result.source, "utf-8");
  if (result.diagnostics.length > 0) {
    console.log("diagnostics:");
    for (const d of result.diagnostics) console.log(" - " + d);
  }
  console.log(`${path.basename(input)} -> ${path.basename(output)}`);
} else {
  console.log("Usage: node compile.js <file.ts|name>");
}

function readFileSyncSafe(file) {
  try {
    readFileSync(file, "utf-8");
    return true;
  } catch {
    return false;
  }
}
