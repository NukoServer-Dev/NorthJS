import {
    box,
    button,
    cell,
    clear,
    full,
    grid,
    line,
    onTap,
    setCell,
    setEnabled,
    setText,
    text,
    type Handle,
} from '@nekodev123/northjs/dsl';

let player = "○";
let games = 0;
const status = text("○の番", { bold: true });
const board = grid(3, 3);

let score: Handle;
box("horizontal", () => {
    const reset = button("もう一度");

    onTap(reset, () => {
        clear(board);
        setEnabled(board, true);
        player = "○";
        setText(status, player + "の番");
    });

    score = text("対局数 0");
});

function result(message: string) {
    setText(status, message);
    games += 1;
    setText(score, "対局数 " + games);
    setEnabled(board, false);
}

onTap(board, (i: number) => {
    if (cell(board, i) != "") {
        return;
    }
    setCell(board, i, player);

    if (line(board, player, 3)) {
        result(player + "の勝ち！");
    } else if (full(board)) {
        result("引き分け");
    } else {
        if (player == "○") {
            player = "×";
        } else {
            player = "○";
        }
        setText(status, player + "の番");
    }
});