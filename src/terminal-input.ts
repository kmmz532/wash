import { charWidth, splitKeys } from "./line-editor.js";
import type { WashTerminal } from "./shell.js";

export interface TerminalLineInputOptions {
  /**
   * true のとき、プログラムが最初に readLine を呼ぶまでの入力を保留する。
   * 一度も読まれなかった入力は end() が返すので、呼び出し側でシェルへ戻せる。既定は false。
   */
  holdTypeahead?: boolean;
  /** 端末の列数と行数。端末の大きさが変わったら columns、rows を更新する。 */
  columns?: number;
  rows?: number;
}

/**
 * 実行中のプログラムへ渡す、端末からの行入力。
 * Enterで1行を確定し、空の行でのCtrl+DでEOFにする。Backspaceは全角文字の幅を考慮して消す。
 */
export class TerminalLineInput implements WashTerminal {
  private chars: string[] = [];
  private eof = false;
  private readonly queued: string[] = [];
  private waiting?: (line: string | null) => void;
  private typeahead: string | undefined;
  /** 端末の列数。ホストが端末の大きさの変更に合わせて更新する。 */
  columns?: number;
  /** 端末の行数。ホストが端末の大きさの変更に合わせて更新する。 */
  rows?: number;

  constructor(readonly write: (text: string) => void, options: TerminalLineInputOptions = {}) {
    this.typeahead = options.holdTypeahead ? "" : undefined;
    this.columns = options.columns;
    this.rows = options.rows;
  }

  readLine(): Promise<string | null> {
    if (this.typeahead !== undefined) {
      const typed = this.typeahead;
      this.typeahead = undefined;
      this.accept(typed);
    }
    const next = this.queued.shift();
    if (next !== undefined) return Promise.resolve(next);
    if (this.eof) return Promise.resolve(null);
    return new Promise((resolve) => { this.waiting = resolve; });
  }

  /** 端末から届いたキー入力を処理する。 */
  accept(data: string): void {
    if (this.typeahead !== undefined) {
      this.typeahead += data;
      return;
    }
    for (const key of splitKeys(data)) {
      if (this.eof) return;
      if (key === "\r" || key === "\n") {
        const submitted = this.chars.join("") + "\n";
        this.chars = [];
        this.write("\n");
        this.submit(submitted);
      } else if (key === "\x04") {
        if (this.chars.length === 0) {
          this.end();
          return;
        }
        const submitted = this.chars.join("");
        this.chars = [];
        this.submit(submitted);
      } else if (key === "\x7f" || key === "\b") {
        const removed = this.chars.pop();
        if (removed) this.erase(charWidth(removed));
      } else if (key === "\x15") {
        this.erase(this.chars.reduce((width, char) => width + charWidth(char), 0));
        this.chars = [];
      } else if (!key.startsWith("\x1b") && key >= " ") {
        this.chars.push(key);
        this.write(key);
      }
    }
  }

  /** 入力を終える。保留したまま一度も読まれなかった入力を返す。 */
  end(): string {
    this.eof = true;
    this.waiting?.(null);
    this.waiting = undefined;
    const unread = this.typeahead ?? "";
    this.typeahead = undefined;
    return unread;
  }

  private erase(width: number): void {
    if (width > 0) this.write("\b".repeat(width) + " ".repeat(width) + "\b".repeat(width));
  }

  private submit(line: string): void {
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = undefined;
      resolve(line);
    } else {
      this.queued.push(line);
    }
  }
}
