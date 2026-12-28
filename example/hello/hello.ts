import { button, onTap, setText } from "@nekodev123/northjs/dsl";
import { printText } from "./import-test.js";

const world = printText("..");
const hello = button("Hello!");

onTap(hello, () => {
  setText(world, "Hello World!");
});