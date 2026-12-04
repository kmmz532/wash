import { Bash, defineCommand, getCommandNames, InMemoryFs } from "just-bash";
import type { WashFileSystem } from "./fs";
import { commandFileSystem } from "./command-fs";
import { JustBashFsAdapter } from "./just-bash-fs";
import { WashMountableFs } from "./mountable-fs";
import type { Completion, ShellExecResult, WashCommand, WashShell, WashTerminal } from "./shell";

export interface JustBashShellOptions {
  /** パスとFSの組。例: { "/workspace": workspaceFs } */
  mounts?: Record<string, WashFileSystem>;
  commands?: WashCommand[];
  /** Default aliases used when the name is not already a command. */
  aliases?: Readonly<Record<string, string>>;
  /** 起動時のカレントディレクトリ。省略時はホームディレクトリ。 */
  cwd?: string;
}

const HOME = "/home/user";

// Only standalone commands with literal arguments can stream to the terminal.
const literalWord = /(?:[^\s;&|<>(){}$'"`\\#!~*?=]|'[^'\r\n]*'|"[^"`$\\\r\n]*")+/;
const directCommand = new RegExp(`^[ \\t]*${literalWord.source}(?:[ \\t]+${literalWord.source})*[ \\t]*$`);

// 行の最後まで実行されたかを確かめるコマンド。直前の終了コードをそのまま返す。
const DONE = "__wash_done";
// 前の行の終了コードを $? として引き継ぐコマンド。
const STATUS = "__wash_status";
// 行末の奇数個の \ は次の行への継続になるため、目印を付けない。
const continuation = /(?:^|[^\\])(?:\\\\)*\\$/;
const exitWord = /(?:^|[\s;&|(){}])exit(?:$|[\s;&|(){}])/;
const commandPosition = /(?:^|[;&|(]|\bthen|\bdo|\belse)$/;
const ALIAS_PREFIX = "BASH_ALIAS_";
const BUILTINS = [
  "alias", "break", "builtin", "cd", "command", "continue", "declare", "eval", "exec", "exit", "export",
  "false", "getopts", "hash", "help", "history", "let", "local", "pwd", "read", "readonly", "return",
  "set", "shift", "shopt", "source", "test", "true", "type", "unalias", "unset",
];

/** just-bashを利用したWashShellの実装。just-bashへの依存はこのファイルに閉じ込める。 */
export async function createJustBashShell(options: JustBashShellOptions = {}): Promise<WashShell> {
  const fs = new WashMountableFs({ base: new InMemoryFs() });
  for (const [path, mounted] of Object.entries(options.mounts ?? {})) {
    fs.mount(path, new JustBashFsAdapter(mounted));
  }

  let activeTerminal: WashTerminal | undefined;
  let pending: Promise<unknown> = Promise.resolve();
  let finished = false;
  let lastStatus = 0;

  const doneCommand = defineCommand(DONE, async ([code]) => {
    finished = true;
    return { stdout: "", stderr: "", exitCode: Number(code) || 0 };
  });
  const statusCommand = defineCommand(STATUS, async ([code]) => ({ stdout: "", stderr: "", exitCode: Number(code) || 0 }));
  const customCommands = (options.commands ?? []).map((command) =>
    defineCommand(command.name, (args, ctx) =>
      command.run(args, {
        fs: commandFileSystem(ctx.fs, ctx.cwd),
        async exec(line, execOptions) {
          if (!ctx.exec) throw new Error("exec is not available in this context");
          const result = await ctx.exec(line, { cwd: ctx.cwd, stdin: execOptions?.stdin, signal: execOptions?.signal ?? ctx.signal });
          return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
        },
        cwd: ctx.cwd,
        env: Object.fromEntries(ctx.env),
        stdin: decodeLatin1Bytes(ctx.stdin as unknown as string),
        signal: ctx.signal,
        terminal: ctx.stdinProvided || ctx.stdinUnavailable ? undefined : activeTerminal,
      }),
    ),
  );

  const bash = new Bash({ fs, cwd: HOME,
    env: { HOME, USER: "user", PATH: `${HOME}/bin:/usr/bin:/bin` }, customCommands: [...customCommands, doneCommand, statusCommand] });

  await bash.exec(`mkdir -p /tmp /etc ${HOME}/bin`);

  let env = bash.getEnv();
  for (const [name, expansion] of Object.entries(options.aliases ?? {})) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_+-]*$/.test(name) || !expansion.trim()) {
      throw new Error(`Invalid default alias: ${name}`);
    }
    const result = await bash.exec(`if ! command -v ${name} >/dev/null; then alias ${quote(name + "=" + expansion)}; fi`, { env, replaceEnv: true });
    env = result.env;
  }

  let expandAliases = true;
  if (options.cwd)
    env = (await bash.exec(`cd ${quote(options.cwd)}`, { env, replaceEnv: true, cwd: env.PWD })).env;

  async function commandNames(prefix: string): Promise<string[]> {
    const names = [
      ...BUILTINS,
      ...getCommandNames(),
      ...(options.commands ?? []).map((command) => command.name),
      ...Object.keys(env).filter((key) => key.startsWith(ALIAS_PREFIX)).map((key) => key.slice(ALIAS_PREFIX.length)),
    ];
    for (const directory of (env.PATH ?? "").split(":")) {
      if (!directory) continue;
      try {
        names.push(...await fs.readdir(directory));
      } catch {
        // PATHに存在しないディレクトリが含まれていても補完を続ける。
      }
    }
    return names.filter((name) => name.startsWith(prefix) && name !== DONE && name !== STATUS).map((name) => name + " ");
  }

  async function pathNames(word: string): Promise<string[]> {
    const slash = word.lastIndexOf("/");
    const directoryPart = word.slice(0, slash + 1);
    const prefix = unescapeWord(word.slice(slash + 1));
    const expanded = directoryPart === "~/" || directoryPart.startsWith("~/") ? HOME + directoryPart.slice(1) : directoryPart;
    try {
      const directory = fs.resolvePath(env.PWD ?? HOME, unescapeWord(expanded) || ".");
      const names = (await fs.readdir(directory))
        .filter((name) => name.startsWith(prefix) && (prefix.startsWith(".") || !name.startsWith(".")));
      return await Promise.all(names.map(async (name) => {
        const isDirectory = await fs.stat(fs.resolvePath(directory, name)).then((stat) => stat.isDirectory, () => false);
        return directoryPart + escapeWord(name) + (isDirectory ? "/" : " ");
      }));
    } catch {
      return [];
    }
  }

  return {
    get cwd() {
      return env.PWD ?? HOME;
    },
    exec(line, signal, terminal): Promise<ShellExecResult> {
      const result = pending.then(async () => {
        signal?.throwIfAborted();
        activeTerminal = terminal && directCommand.test(line) ? terminal : undefined;
        try {
          const marked = !continuation.test(line);
          let script = `${STATUS} ${lastStatus}\n${marked ? `${line}\n${DONE} $?` : line}`;
          // just-bash resets shopt state for each exec. Apply the terminal's setting before the input.
          if (expandAliases) script = "shopt -s expand_aliases\n" + script;
          finished = false;
          const result = await bash.exec(script, { env, replaceEnv: true, cwd: env.PWD, signal });
          env = result.env;
          expandAliases = env.BASHOPTS?.split(":").includes("expand_aliases") ?? false;
          // just-bashはexitで終了したことを返さないため、行の最後まで実行されたかで判断する。
          const exited = marked && !finished && !signal?.aborted && exitWord.test(line);
          lastStatus = result.exitCode;
          return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode, ...(exited ? { exited } : {}) };
        } finally {
          activeTerminal = undefined;
        }
      });
      pending = result.catch(() => {});
      return result;
    },
    async complete(text): Promise<Completion> {
      const start = wordStart(text);
      const word = text.slice(start);
      const command = commandPosition.test(text.slice(0, start).trimEnd()) && !word.includes("/");
      const candidates = command ? await commandNames(word) : await pathNames(word);
      return { start, candidates: [...new Set(candidates)].sort() };
    },
  };
}

/** 補完する単語の開始位置。引用符の外にある空白や区切り記号の直後から始まる。 */
function wordStart(text: string): number {
  let start = 0;
  let quoted: string | undefined;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === quoted) quoted = undefined;
    } else if (char === "\\") {
      index++;
    } else if (char === "'" || char === '"') {
      quoted = char;
    } else if (/[\s;&|<>()]/.test(char)) {
      start = index + 1;
    }
  }
  return start;
}

function escapeWord(name: string): string {
  return name.replace(/[\s'"\\$`;&|<>()*?![\]{}#~]/g, "\\$&");
}

function unescapeWord(word: string): string {
  return word.replace(/\\(.)/g, "$1");
}

/** just-bashのstdin（1文字1バイトの文字列）をUTF-8として復号する。 */
function decodeLatin1Bytes(bytes: string): string {
  return new TextDecoder().decode(Uint8Array.from(bytes, (c) => c.charCodeAt(0)));
}

function quote(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`;
}
