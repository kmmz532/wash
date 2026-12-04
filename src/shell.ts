/** Washのシェルエンジンが外部へ公開するインターフェース。 */
export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface WashTerminal {
  readLine(): Promise<string | null>;
  write(text: string): void;
}

export interface ShellExecResult extends ExecResult {
  /** 行の中の exit でシェルが終了したときに true。 */
  exited?: boolean;
}

/** Tab補完の結果。入力の start 文字目以降を候補のいずれかに置き換える。 */
export interface Completion {
  start: number;
  candidates: string[];
}

export interface WashShell {
  /** 1行分のコマンドを実行する。cd や export の結果は次の実行へ引き継ぐ。 */
  exec(line: string, signal?: AbortSignal, terminal?: WashTerminal): Promise<ShellExecResult>;
  /** カーソルより前の入力から、コマンド名またはパスの補完候補を返す。 */
  complete?(text: string): Promise<Completion>;
  /** 現在のカレントディレクトリ。 */
  readonly cwd: string;
}

/** 利用側が追加するコマンド。シェルエンジンの実装には依存しない。 */
export interface WashCommandContext {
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
}
