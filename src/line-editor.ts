/** 端末に表示したときの文字の幅。全角文字は2、結合文字は0とする。 */
export function charWidth(char: string): number {
  const code = char.codePointAt(0)!;
  if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return 0;
  if ((code >= 0x300 && code <= 0x36f) || (code >= 0x200b && code <= 0x200f) || (code >= 0xfe00 && code <= 0xfe0f)) return 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1f64f) ||
    (code >= 0x1f900 && code <= 0x1f9ff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function textWidth(text: string): number {
  let width = 0;
  for (const char of text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")) width += charWidth(char);
  return width;
}

const escapeSequence = /^\x1b(?:\[[0-9;]*[~A-Za-z]|O[A-Za-z]|.)?/;

/** 端末からの入力を、エスケープシーケンスと1文字ずつのキーに分ける。 */
export function splitKeys(data: string): string[] {
  const keys: string[] = [];
  let rest = data.replace(/\r\n/g, "\r");
  while (rest) {
    const escape = rest.startsWith("\x1b") ? escapeSequence.exec(rest)![0] : undefined;
    const key = escape ?? String.fromCodePoint(rest.codePointAt(0)!);
    keys.push(key);
    rest = rest.slice(key.length);
  }
  return keys;
}

export type EditResult = "edited" | "submit" | "eof" | "interrupt" | "clear" | "complete" | "ignored";

/** プロンプト付きの1行入力。文字はコードポイント単位で扱い、表示は端末の折り返しを考慮して書き直す。 */
export class LineEditor {
  private chars: string[] = [];
  private cursor = 0;
  private renderedRow = 0;
  private historyIndex = 0;
  private draft?: string[];
  columns = 80;

  constructor(
    private readonly write: (text: string) => void,
    private readonly history: () => readonly string[],
  ) {}

  get text(): string {
    return this.chars.join("");
  }

  /** カーソルより前の入力。補完に使う。 */
  get beforeCursor(): string {
    return this.chars.slice(0, this.cursor).join("");
  }

  /** カーソルより前の入力のうち、start（UTF-16の位置）からカーソルまでを text に置き換える。 */
  replaceBeforeCursor(start: number, text: string): void {
    const kept = Array.from(this.beforeCursor.slice(0, start));
    const inserted = Array.from(text);
    this.chars.splice(0, this.cursor, ...kept, ...inserted);
    this.cursor = kept.length + inserted.length;
  }

  /** 入力を空にして、表示上の位置を新しい行の先頭として扱う。 */
  reset(): void {
    this.chars = [];
    this.cursor = 0;
    this.renderedRow = 0;
    this.historyIndex = this.history().length;
    this.draft = undefined;
  }

  /** 画面を消去した後に呼び、カーソルが左上にあるものとして扱う。 */
  screenCleared(): void {
    this.renderedRow = 0;
  }

  key(key: string): EditResult {
    switch (key) {
      case "\r":
      case "\n":
        return "submit";
      case "\x03":
        return "interrupt";
      case "\x04":
        if (this.chars.length === 0) return "eof";
        return this.deleteRange(this.cursor, this.cursor + 1);
      case "\x0c":
        return "clear";
      case "\t":
        return "complete";
      case "\x7f":
      case "\b":
        return this.deleteRange(this.cursor - 1, this.cursor);
      case "\x1b[3~":
        return this.deleteRange(this.cursor, this.cursor + 1);
      case "\x15":
        return this.deleteRange(0, this.cursor);
      case "\x0b":
        return this.deleteRange(this.cursor, this.chars.length);
      case "\x17": {
        let start = this.cursor;
        while (start > 0 && this.chars[start - 1] === " ") start--;
        while (start > 0 && this.chars[start - 1] !== " ") start--;
        return this.deleteRange(start, this.cursor);
      }
      case "\x1b[D":
      case "\x02":
        return this.move(this.cursor - 1);
      case "\x1b[C":
      case "\x06":
        return this.move(this.cursor + 1);
      case "\x01":
      case "\x1b[H":
      case "\x1bOH":
      case "\x1b[1~":
        return this.move(0);
      case "\x05":
      case "\x1b[F":
      case "\x1bOF":
      case "\x1b[4~":
        return this.move(this.chars.length);
      case "\x1b[A":
      case "\x10":
        return this.recall(-1);
      case "\x1b[B":
      case "\x0e":
        return this.recall(1);
    }
    if (key.startsWith("\x1b") || charWidth(key) === 0 && key.codePointAt(0)! < 0x20) return "ignored";
    this.chars.splice(this.cursor, 0, key);
    this.cursor++;
    return "edited";
  }

  /** プロンプトと入力行を書き直し、カーソルを入力位置へ戻す。 */
  render(prompt: string): void {
    const columns = Math.max(this.columns, 1);
    const promptWidth = textWidth(prompt);
    const end = promptWidth + textWidth(this.text);
    const cursor = promptWidth + textWidth(this.chars.slice(0, this.cursor).join(""));
    let output = this.renderedRow > 0 ? `\x1b[${this.renderedRow}A` : "";
    output += `\r\x1b[J${prompt}${this.text}`;
    // 行末ちょうどで止まったカーソルを次の行へ進め、以降の計算と実際の位置を合わせる。
    if (end > 0 && end % columns === 0) output += " \r";
    const endRow = Math.floor(end / columns);
    const cursorRow = Math.floor(cursor / columns);
    if (endRow > cursorRow) output += `\x1b[${endRow - cursorRow}A`;
    output += "\r";
    if (cursor % columns > 0) output += `\x1b[${cursor % columns}C`;
    this.renderedRow = cursorRow;
    this.write(output);
  }

  /** カーソルを入力の末尾の次の行へ移す。実行や中断の前に呼ぶ。 */
  finish(prompt: string): void {
    const columns = Math.max(this.columns, 1);
    const end = textWidth(prompt) + textWidth(this.text);
    const rows = Math.floor(end / columns) - this.renderedRow;
    this.write(`${rows > 0 ? `\x1b[${rows}B` : ""}\r\n`);
    this.renderedRow = 0;
  }

  private deleteRange(start: number, end: number): EditResult {
    start = Math.max(start, 0);
    end = Math.min(end, this.chars.length);
    if (start >= end) return "ignored";
    this.chars.splice(start, end - start);
    this.cursor = start;
    return "edited";
  }

  private move(position: number): EditResult {
    if (position < 0 || position > this.chars.length || position === this.cursor) return "ignored";
    this.cursor = position;
    return "edited";
  }

  private recall(delta: number): EditResult {
    const history = this.history();
    const index = this.historyIndex + delta;
    if (index < 0 || index > history.length) return "ignored";
    if (this.historyIndex === history.length) this.draft = this.chars;
    this.historyIndex = index;
    this.chars = index === history.length ? (this.draft ?? []) : Array.from(history[index]);
    this.cursor = this.chars.length;
    return "edited";
  }
}
