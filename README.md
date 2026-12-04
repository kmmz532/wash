# Wash

**Wash（Web Unix-like Shell）** は、ブラウザ内で動作する軽量なUNIX風シェルを目指すプロジェクト。

このリポジトリはVS Codeに依存しないシェル本体を提供する。VS Codeのターミナルとの接続とワークスペースのマウントは [vscode-wash](https://github.com/kmmz532/vscode-wash) が担当する。

## 組み込み

```sh
npm install @kmmz1127/wash
```

```ts
import { createJustBashShell } from "@kmmz1127/wash";

const shell = await createJustBashShell({
  aliases: { ll: "ls -l" },
});
const { stdout, stderr, exitCode } = await shell.exec("ll /tmp");
```

npm パッケージには ESM と TypeScript の型定義が含まれます。端末の入力処理は `@kmmz1127/wash/terminal` からも読み込めます。

- `commands` で追加コマンド、`mounts` でホストのファイルシステムを渡せます。
- 追加コマンドは、実行コンテキストの `fs` でWashのパス空間のファイルを操作できます。相対パスはカレントディレクトリを基準とし、読み取り専用のマウントへの変更は `EROFS` で拒否されます。
- 追加コマンドは、実行コンテキストの `exec(line, { stdin, signal })` で同じシェルに1行を実行させられます。`cd` や `export` の結果は呼び出し元へ引き継がれません。
- `exec(line, signal, terminal)` に中断シグナルと対話端末を渡せます。パイプやリダイレクトの入力は文字列で受け取ります。
- `exec` の結果の `exited` は、`ls; exit` のように行の中の `exit` でシェルが終了したときに `true` になります。前の行の終了コードは `$?` で参照できます。
- `complete(text)` は、カーソルより前の入力からコマンド名またはパスの補完候補を返します。コマンドの引数の位置では、登録コマンドの `complete(args, ctx)` に候補を問い合わせます。エラーまたは1秒以内に応答しない場合は、パスの補完に切り替えます。
- `registerCommand(command)` と `addDefaultAlias(name, expansion)` で、作成済みのシェルにコマンドと既定の別名を追加できます。どちらも返り値の関数で解除します。利用者が `unalias` で解除した既定の別名は、そのシェルでは追加し直しません。
- `@kmmz1127/wash/terminal` は、行編集（`LineEditor`）、実行中のプログラムへの行入力（`TerminalLineInput`）、キー入力の分解、文字幅の計算を提供します。シェルの実装を読み込まないため、端末の入力処理だけを使う場合に利用します。
- `aliases` は新規シェルへ渡す既定値です。シェル内で追加・解除した別名はそのシェルで有効です。

[追加コマンドの作り方](docs/shell-io-and-mounts.md#追加コマンドを作る) · [入出力とマウントの仕様](docs/shell-io-and-mounts.md)

## 基本方針

- Linux全体をWASM上で動かすのではなく、必要なシェル機能を軽量に実装する。
- VS Codeに依存しないTypeScript製のシェルエンジンを目指す。
- シェルエンジン、仮想ファイルシステム、コマンド群、入出力を分離する。
- UNIX哲学に沿い、コマンドはできるだけ独立した単位として扱う。
- Like-CではWASMコンパイラをコマンドとして利用できるようにする。

## シェルエンジン

シェルの構文解析・実行と標準コマンドには、TypeScript製のbashエミュレータ [just-bash](https://github.com/vercel-labs/just-bash) を利用する。

- 文法はbash互換とし、Wash独自のスクリプト文法は定義しない。
- just-bashへの依存は `src/just-bash-shell.ts` に限定する。利用側は `src/shell.ts` のインターフェース（`WashShell`、`WashCommand`）のみを参照する。
- just-bashで要件を満たせないと判断した場合は、上記インターフェースを維持したままシェルエンジンを置き換える。

just-bashを利用するうえでの制約は次のとおり。

- ブラウザ版のビルドが `node:zlib` を参照するため、拡張機能のビルド時に代替モジュールへ置き換える。gzip関連の機能は利用できない。
- `exec` の呼び出しごとにシェルの状態が初期化されるため、カレントディレクトリと環境変数はWash側で引き継ぐ。

`alias greet='echo hello'` で作った別名は、同じターミナルの次の入力行から使えます。`unalias greet` で解除できます。

## ファイルシステム

Washは独立した仮想ルートを持つ。VS Codeで開いているプロジェクトをWashのルートとして直接扱わない。

~~~text
/
├── bin/             # 標準コマンド。ユーザーが編集・追加できる
├── usr/
│   └── bin/         # 追加コマンド
├── etc/             # Washの設定
├── tmp/             # 一時ファイル
├── home/
│   └── user/
│       └── bin/     # ユーザー独自コマンド
└── workspace/       # VS Codeで開いているプロジェクトのマウント先
~~~

### 領域の扱い

| 領域 | 保存先・実体 | 方針 |
|---|---|---|
| /bin | just-bashの組み込みコマンド | 編集しても動作は変わらない |
| /usr/bin | Wash専用の仮想ストレージ | 利用側やユーザーがコマンドを追加できる |
| /etc、/home | Wash専用の仮想ストレージ | ワークスペースとは独立して永続化 |
| /tmp | メモリ上 | セッション終了時に破棄できる |
| /workspace | VS Code Workspace API経由 | 開いているプロジェクトを明示的にマウントする |

**重要：Washの仮想システム領域とVS Codeのワークスペースは必ず分離する。**

- Washの仮想領域を操作しても、プロジェクト内に bin/ を作成・変更しない。
- /workspace 以外からVS Codeのプロジェクトを変更できない。
- /workspace への書き込みは、通常のプロジェクトファイル編集として扱う。
- 仮想領域とワークスペース間のコピーは、ユーザーがコマンドで明示的に指示した場合に限る。
- /workspace のマウントや書き込み権限は、ユーザーが確認・制御できるようにする。

## コマンドモデル

コマンドは原則として独立した実行単位とし、仮想ファイルシステム上のファイルとして配置する。

- /bin：標準コマンド
- /usr/bin：追加コマンド
- /home/user/bin：ユーザー独自コマンド
- PATH：コマンドを検索するディレクトリの一覧

標準コマンドはjust-bashの組み込みコマンドとして提供する。/bin にはコマンド名を示すファイルのみが配置され、このファイルを編集しても組み込みコマンドの動作は変わらない。

標準コマンドの動作を変更する場合や自作コマンドを追加する場合は、/home/user/bin などPATH上で /bin より前にあるディレクトリにスクリプトを配置する。同名のコマンドはPATHの順序に従い、/bin の組み込みコマンドより優先される。

~~~sh
#!/bin/bash

echo "Hello from my command!"
~~~

このファイルをPATH上のディレクトリに配置し、実行権限を付与すると、ファイル名でコマンドとして実行できる。

ブラウザ環境にはOSの実行ファイルや通常のプロセス起動機構がないため、コマンドファイルはWash側で解釈・実行する。任意のJavaScriptをファイルから無制限に実行する方式は、セキュリティと実行環境の分離を検討するまで採用しない。

### シェルの実行機能

パイプ、リダイレクト、コマンド連結、変数展開、制御構文、および ls・cat・grep などの標準コマンドは、just-bashの機能を利用する。

Wash側では次の機能を実装する。

- 外部のファイルシステムをマウントするためのインターフェース（`WashFileSystem`）
- /etc、/home、/usr/bin の永続化
- 利用側が追加するコマンドの登録（`WashCommand`）

VS Code Workspace APIへ接続するファイルシステム、Pseudoterminalとの接続、行編集、コマンド履歴はvscode-washで実装する。

## アーキテクチャの方向性

- Wash本体はVS Code非依存のTypeScriptライブラリとする。
- 仮想ファイルシステムへのアクセスは抽象化し、ストレージ実装とWorkspaceマウントを分離する。
- コマンドは共通の実行コンテキストを受け取り、stdin / stdout / stderrを通じて連携する。
- Like-Cなどの利用側は、必要に応じて専用コマンドを追加できるようにする。

## 未決定事項

- 仮想ファイルシステムの具体的な実装と永続化方式
- stdin / stdout / stderrのストリーム表現と非同期処理
- Workspaceのマウント、読み書き権限、ユーザー確認のUI

Wash本体は、just-bashを利用したシェルと外部ファイルシステムのマウントを実装している。vscode-washでは `/etc`、`/home`、`/usr/bin` を拡張ストレージにマウントし、`wash.workspaceMount` でワークスペースへのアクセスを制御できる。永続領域での実行権限の保存と、対話的な標準入出力は未実装。

## 開発ドキュメント

- [要件定義](docs/requirements.md)
- [基本設計](docs/design.md)
- [タスク一覧](TASK.md)
