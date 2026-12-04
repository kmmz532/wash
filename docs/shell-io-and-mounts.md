# Washの端末入出力とマウントの設計

Washの公開APIは、シェルを組み込むホストへコマンド実行、端末入出力、ファイル操作を提供する。[基本設計](design.md)

## 追加コマンドを作る

Wash を組み込んだアプリでは、`WashCommand` を用意し、シェルを作るときに `commands` で渡します。VS Code 拡張から Wash ターミナルに追加する場合は、[Wash プラグインの作り方](https://github.com/kmmz532/vscode-wash/blob/main/docs/api.md#wash-プラグインを作る)を参照してください。

```sh
npm install @kmmz1127/wash
```

次の内容を `hello.mts` に保存してください。

```ts
import { createJustBashShell, type WashCommand } from "@kmmz1127/wash";

const hello: WashCommand = {
  name: "wash-hello",
  description: "Greet someone by argument or standard input",
  async run(args, ctx) {
    const name = args.join(" ") || ctx.stdin.trim() || "Wash";
    return { stdout: `Hello, ${name}!\n`, stderr: "", exitCode: 0 };
  },
  async complete(args) {
    const prefix = args.at(-1) ?? "";
    return ["Ada", "Grace"].filter((name) => name.startsWith(prefix));
  },
};

const shell = await createJustBashShell({ commands: [hello] });
const result = await shell.exec("printf 'Grace' | wash-hello");
console.log(result.stdout.trimEnd()); // Hello, Grace!
```

Node.js 22.18 以降では `node hello.mts` で試せます。コマンドを npm パッケージにする場合は、この例の `hello` オブジェクトを export すると、利用側が自分のシェルに登録できます。作成済みのシェルでは `shell.registerCommand?.(hello)` で登録でき、返り値の関数で解除できます。

- 出力は `stdout` と `stderr` に返し、成功時は `exitCode: 0` を返します。出力を返すと、パイプやリダイレクトにもそのままつながります。
- ファイルには `ctx.fs` を使います。相対パスは `ctx.cwd` を基準とし、マウントの読み取り専用設定に従います。
- 対話入力を使うときは `ctx.terminal` の有無を確認します。パイプからの入力は `ctx.stdin` で受け取ります。キャンセル可能な処理には `ctx.signal` を渡します。
- `complete(args, ctx)` は、入力中の最後の単語を置き換える候補を返します。

## コマンド実行と入出力

`exec(line, signal?, terminal?)` がコマンドを開始する。追加コマンドには引数、PWD、環境変数、確定済みの標準入力、中断シグナルを渡す。直接端末につながる場合は `WashTerminal` も渡す。ホストが実際の端末入力と表示を担当し、Washは入力を届ける条件と終了コードを管理する。

| 入力経路 | 追加コマンドが受け取るもの |
|---|---|
| 端末に直接つながる単独のコマンド | 端末の `readLine()` と `write()`。EOFは `null`。 |
| パイプ・リダイレクト | シェルが処理した入力。入力元が空なら装置からの追加入力を待たずにEOF。出力はシェルを経由する。 |
| 端末を渡さないライブラリ利用 | 通常のコマンド結果とシェルが用意した標準入力。 |

現行の端末直結判定は、リテラル引数を持つ単独コマンドに限る。シェルエンジンから入出力の接続先を取得できるようになった段階で、変数展開や複合コマンドを広げる。空文字列だけでは入力元を判定しない。

同じシェルへの実行は順番に処理する。終了・中断・例外時に端末の参照を実行単位で解放し、別のコマンドへ渡さない。

## マウントとファイルモード

`WashFileSystem` へはマウントルート基準の絶対パスを渡す。読み取り専用の判定はアダプターに置き、作成・書き込み・削除・名前変更・`chmod` に共通で適用する。ファイルモードは `stat` と任意の `chmod` で扱い、保存方式はホストが決める。モードがないファイルは `0644`、ディレクトリは `0755` を使う。

同じ永続マウント内の名前変更ではモードを保持する。削除後に同名ファイルを新規作成すると既定のモードに戻る。

- `cp` で新規作成する場合、コピー先がモード保存に対応していれば、コピー元の実行ビットを引き継ぐ。
- `cp` で既存ファイルを上書きする場合は、コピー先のモードを維持する。
- マウントをまたぐ `mv` は、コピーと必要な実行ビットの設定が成功してから元ファイルを削除する。実行ビットを保存できない場合は元ファイルを残し、その理由を表示する。

## エイリアス

`alias` と `unalias` の変更はシェルごとに保持する。複数のシェルで使う既定の別名は、ホストが起動時に `aliases` で渡す。同名の既存コマンドを優先する。

## リリース検証

| 対象 | 確認する動作 |
|---|---|
| シェル状態 | `cd` と環境変数の変更が次回の実行に反映される。中断後にも次のコマンドを実行できる。 |
| 入出力 | UTF-8、端末のEOF、空のパイプ・ファイル、パイプ先の出力、終了コードを検証する。 |
| マウント | 読み取り専用の変更拒否、実行モード、ディレクトリの自己コピー拒否を検証する。 |
| 作成直後のコピー | 作成、`stat`、読み取り、コピー先の読み戻しを順に計測する。メモリ上のテストとvscode-washの実プロバイダーで結果を比較する。 |
| 配布 | 固定した依存でクリーンチェックアウトから型チェックとテストが通り、vscode-washが同じコミットを取得できる。 |

## v0.0.1

- ホストから追加コマンド、読み取り専用マウント、既定エイリアスを設定できる。
- 対話入力、EOF、中断、パイプ、リダイレクトに対応する。
- 実行権限を保持し、マウントをまたぐ移動先で保持できない場合は元ファイルを残す。
- vscode-wash は `778722a` に固定し、Chromium で動作を検証した。
