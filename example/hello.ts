import { text, button, onTap, setText } from "northjs/dsl";

let count = 0;
const score = text("0");
const add = button("+1");

onTap(add, () => {
  count += 1;
  setText(score, count);
});