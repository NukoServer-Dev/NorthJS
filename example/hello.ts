import { text, button, onTap, setText } from "@nekodev123/northjs/dsl";

const world = text("..");
const hello = button("Hello!");

onTap(hello, () => {
  setText(world, "Hello World!");
});