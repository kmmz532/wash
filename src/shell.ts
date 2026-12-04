import type { WashFileSystem } from "./fs.js";

/** Washのシェルエンジンが外部へ公開するインターフェース。 */
export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * コマンドが直接接続された端末。ホストが実装するため、メンバーの追加は任意のメンバーで行う。
 * コマンドは任意のメンバーの有無を確かめてから利用する。
 */
export interface WashTerminal {
  readLine(): Promise<string | null>;
  write(text: string): void;
  /** 端末の列数。ホストが知らない場合は undefined。 */
  readonly columns?: number;
  /** 端末の行数。ホストが知らない場合は undefined。 */
  readonly rows?: number;
}

export interface ShellExecResult extends ExecResult {
  /** 行の中の exit でシェルが終了したときに true。 */
  exited?: boolean;
}

/** Tab補完の結果。入力の start 文字目以降を候補のいずれかに置き換える。 */
export interface Completion {
  start: number;
  candidates: string[];
  /** 候補がコマンド名のときの説明。キーは末尾の空白を除いた候補。 */
  descriptions?: Record<string, string>;
}

export interface WashShell {
  /** 1行分のコマンドを実行する。cd や export の結果は次の実行へ引き継ぐ。 */
  exec(line: string, signal?: AbortSignal, terminal?: WashTerminal): Promise<ShellExecResult>;
  /** カーソルより前の入力から、コマンド名またはパスの補完候補を返す。 */
  complete?(text: string): Promise<Completion>;
  /** コマンドを追加する。返り値の関数で解除する。次の入力行から有効になる。 */
  registerCommand?(command: WashCommand): () => void;
  /**
   * 既定の別名を追加する。同名の別名・コマンドがある場合と、利用者が unalias で解除した場合は追加しない。
   * 返り値の関数で、追加した別名を解除する。
   */
  addDefaultAlias?(name: string, expansion: string): Promise<() => void>;
  /** 現在のカレントディレクトリ。 */
  readonly cwd: string;
  /** 現在のホームディレクトリ（$HOME）。プロンプトで ~ と表示するために使う。 */
  readonly home?: string;
}

/** 利用側が追加するコマンド。シェルエンジンの実装には依存しない。 */
export interface WashCommandContext {
  /** Washのパス空間のファイルシステム。相対パスは cwd を基準にする。マウントの読み取り専用設定に従う。 */
  fs: WashFileSystem;
  /** 同じシェルで1行のコマンドを実行する。cd や export の結果は呼び出し元へ引き継がない。 */
  exec(line: string, options?: { stdin?: string; signal?: AbortSignal }): Promise<ExecResult>;
  cwd: string;
  env: Record<string, string>;
  stdin: string;
  /** Available when the command is connected directly to the terminal. */
  terminal?: WashTerminal;
  signal?: AbortSignal;
}

export interface WashCommand {
  name: string;
  run(args: string[], ctx: WashCommandContext): Promise<ExecResult>;
  /** 1行の説明。補完候補の一覧に表示する。 */
  description?: string;
  /**
   * 引数の補完候補を返す。args の最後の要素は入力中の単語で、空文字列の場合もある。
   * 候補の引用符付けと区切りの空白はWashが付ける。/ で終わる候補には空白を付けない。
   */
  complete?(args: string[], ctx: WashCommandContext): Promise<string[]>;
}
