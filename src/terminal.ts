// 端末の入力処理だけを使う利用側向けの入口。シェルの実装（just-bash）を読み込まない。
export { charWidth, LineEditor, splitKeys, textWidth, type EditResult } from "./line-editor.js";
export { TerminalLineInput, type TerminalLineInputOptions } from "./terminal-input.js";
