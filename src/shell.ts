/** Washのシェルエンジンが外部へ公開するインターフェース。 */
export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface WashShell {
  /** 1行分のコマンドを実行する。cd や export の結果は次の実行へ引き継ぐ。 */
  exec(line: string, signal?: AbortSignal): Promise<ExecResult>;
  /** 現在のカレントディレクトリ。 */
  readonly cwd: string;
}

/** 利用側が追加するコマンド。シェルエンジンの実装には依存しない。 */
export interface WashCommandContext {
  cwd: string;
  env: Record<string, string>;
  stdin: string;
  signal?: AbortSignal;
}

export interface WashCommand {
  name: string;
  run(args: string[], ctx: WashCommandContext): Promise<ExecResult>;
}
