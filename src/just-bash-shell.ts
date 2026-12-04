import { Bash, defineCommand, getCommandNames, InMemoryFs } from "just-bash";
import type { WashFileSystem } from "./fs.js";
import { commandFileSystem } from "./command-fs.js";
import { JustBashFsAdapter } from "./just-bash-fs.js";
import { WashMountableFs } from "./mountable-fs.js";
import type { Completion, ShellExecResult, WashCommand, WashCommandContext, WashShell, WashTerminal } from "./shell.js";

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
const NAME = /^[a-zA-Z_][a-zA-Z0-9_+-]*$/;
const COMPLETE_TIMEOUT = 1000;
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

  // just-bashのコマンドは削除できないため、名前ごとに登録表を引くコマンドを1つだけ登録する。
  const commands = new Map<string, WashCommand>();
  const dispatchers = new Set<string>();
  // 既定の別名と、利用者がunaliasで解除したために追加し直さない名前。
  const defaultAliases = new Map<string, string>();
  const declinedAliases = new Set<string>();

  const doneCommand = defineCommand(DONE, async ([code]) => {
    finished = true;
    return { stdout: "", stderr: "", exitCode: Number(code) || 0 };
  });
  const statusCommand = defineCommand(STATUS, async ([code]) => ({ stdout: "", stderr: "", exitCode: Number(code) || 0 }));

  const bash = new Bash({ fs, cwd: HOME,
    env: { HOME, USER: "user", PATH: `${HOME}/bin:/usr/bin:/bin` }, customCommands: [doneCommand, statusCommand] });

  const dispatcher = (name: string) => defineCommand(name, async (args, ctx) => {
    const command = commands.get(name);
    if (!command) return { stdout: "", stderr: `bash: ${name}: command not found\n`, exitCode: 127 };
    return command.run(args, {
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
    });
  });

  function registerCommand(command: WashCommand): () => void {
    if (!NAME.test(command.name)) throw new Error(`Invalid command name: ${command.name}`);
    if (commands.has(command.name)) throw new Error(`Command already registered: ${command.name}`);
    commands.set(command.name, command);
    if (!dispatchers.has(command.name)) {
      bash.registerCommand(dispatcher(command.name));
      dispatchers.add(command.name);
    }
    return () => {
      if (commands.get(command.name) === command) commands.delete(command.name);
    };
  }
  for (const command of options.commands ?? []) registerCommand(command);

  await bash.exec(`mkdir -p /tmp /etc ${HOME}/bin`);
  let env = bash.getEnv();

  /** 行の実行で消えた既定の別名を、利用者が解除したものとして記録する。 */
  function recordUnalias(before: Record<string, string>): void {
    for (const [name, expansion] of defaultAliases) {
      const key = ALIAS_PREFIX + name;
      if (before[key] === expansion && env[key] === undefined) declinedAliases.add(name);
    }
  }

  async function commandExists(name: string): Promise<boolean> {
    if (commands.has(name) || BUILTINS.includes(name) || (getCommandNames() as string[]).includes(name)) return true;
    for (const directory of (env.PATH ?? "").split(":")) {
      if (directory && await fs.exists(fs.resolvePath(directory, name))) return true;
    }
    return false;
  }

  async function addDefaultAlias(name: string, expansion: string): Promise<() => void> {
    if (!NAME.test(name) || !expansion.trim()) throw new Error(`Invalid default alias: ${name}`);
    const key = ALIAS_PREFIX + name;
    const added = await queue(async () => {
      if (declinedAliases.has(name) || env[key] !== undefined || await commandExists(name)) return false;
      defaultAliases.set(name, expansion);
      env = { ...env, [key]: expansion };
      return true;
    });
    return () => {
      if (!added || defaultAliases.get(name) !== expansion) return;
      defaultAliases.delete(name);
      if (env[key] === expansion) {
        const { [key]: _removed, ...rest } = env;
        env = rest;
      }
    };
  }
  for (const [name, expansion] of Object.entries(options.aliases ?? {})) await addDefaultAlias(name, expansion);

  let expandAliases = true;
  if (options.cwd)
    env = (await bash.exec(`cd ${quote(options.cwd)}`, { env, replaceEnv: true, cwd: env.PWD })).env;

  /** シェルの操作を1つずつ順に実行する。 */
  function queue<T>(run: () => Promise<T>): Promise<T> {
    const result = pending.then(run);
    pending = result.catch(() => {});
    return result;
  }

  /** 補完のときに登録コマンドへ渡すコンテキスト。 */
  function completionContext(signal: AbortSignal): WashCommandContext {
    const cwd = env.PWD ?? HOME;
    return {
      fs: commandFileSystem(fs, cwd),
      async exec(line, execOptions) {
        const result = await bash.exec(line, { env, replaceEnv: true, cwd, stdin: execOptions?.stdin, signal: execOptions?.signal ?? signal });
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
      },
      cwd,
      env: { ...env },
      stdin: "",
      signal,
    };
  }

  async function commandNames(prefix: string): Promise<{ names: string[]; descriptions: Record<string, string> }> {
    const names = [
      ...BUILTINS,
      ...getCommandNames(),
      ...commands.keys(),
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
    const matched = names.filter((name) => name.startsWith(prefix) && name !== DONE && name !== STATUS);
    const descriptions: Record<string, string> = {};
    for (const name of matched) {
      const description = commands.get(name)?.description;
      if (description) descriptions[name] = description;
    }
    return { names: matched.map((name) => name + " "), descriptions };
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

  /** 登録コマンドの complete に引数の補完を委ねる。対象外、エラー、時間切れのときは undefined を返す。 */
  async function commandArguments(before: string, word: string): Promise<string[] | undefined> {
    let words = splitWords(before.slice(lastSeparator(before)));
    const alias = words.length ? env[ALIAS_PREFIX + words[0]] : undefined;
    if (alias !== undefined) words = [...splitWords(alias), ...words.slice(1)];
    const command = words.length ? commands.get(words[0]) : undefined;
    if (!command?.complete) return undefined;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(undefined);
        }, COMPLETE_TIMEOUT);
      });
      const candidates = await Promise.race([
        command.complete([...words.slice(1), unescapeWord(word)], completionContext(controller.signal)),
        timeout,
      ]);
      return candidates?.map((candidate) => escapeWord(candidate) + (candidate.endsWith("/") ? "" : " "));
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    get cwd() {
      return env.PWD ?? HOME;
    },
    get home() {
      return env.HOME ?? HOME;
    },
    exec(line, signal, terminal): Promise<ShellExecResult> {
      return queue(async () => {
        signal?.throwIfAborted();
        activeTerminal = terminal && directCommand.test(line) ? terminal : undefined;
        try {
          const marked = !continuation.test(line);
          let script = `${STATUS} ${lastStatus}\n${marked ? `${line}\n${DONE} $?` : line}`;
          // just-bash resets shopt state for each exec. Apply the terminal's setting before the input.
          if (expandAliases) script = "shopt -s expand_aliases\n" + script;
          finished = false;
          const before = env;
          const result = await bash.exec(script, { env, replaceEnv: true, cwd: env.PWD, signal });
          env = result.env;
          recordUnalias(before);
          expandAliases = env.BASHOPTS?.split(":").includes("expand_aliases") ?? false;
          // just-bashはexitで終了したことを返さないため、行の最後まで実行されたかで判断する。
          const exited = marked && !finished && !signal?.aborted && exitWord.test(line);
          lastStatus = result.exitCode;
          return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode, ...(exited ? { exited } : {}) };
        } finally {
          activeTerminal = undefined;
        }
      });
    },
    async complete(text): Promise<Completion> {
      const start = wordStart(text);
      const word = text.slice(start);
      const before = text.slice(0, start);
      if (commandPosition.test(before.trimEnd()) && !word.includes("/")) {
        const { names, descriptions } = await commandNames(word);
        return { start, candidates: [...new Set(names)].sort(), ...(Object.keys(descriptions).length ? { descriptions } : {}) };
      }
      const candidates = await commandArguments(before, word) ?? await pathNames(word);
      return { start, candidates: [...new Set(candidates)].sort() };
    },
    registerCommand,
    addDefaultAlias,
  };
}

/** 補完する単語の開始位置。引用符の外にある空白や区切り記号の直後から始まる。 */
function wordStart(text: string): number {
  let start = 0;
  scan(text, (char, index) => {
    if (/[\s;&|<>()]/.test(char)) start = index + 1;
  });
  return start;
}

/** 引用符の外にある最後のコマンド区切り（; & | ( ）の次の位置。 */
function lastSeparator(text: string): number {
  let position = 0;
  scan(text, (char, index) => {
    if (/[;&|(]/.test(char)) position = index + 1;
  });
  return position;
}

/** 引用符とバックスラッシュを考慮して、引用符の外にある文字ごとに visit を呼ぶ。 */
function scan(text: string, visit: (char: string, index: number) => void): void {
  let quoted: string | undefined;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === quoted) quoted = undefined;
    } else if (char === "\\") {
      index++;
    } else if (char === "'" || char === '"') {
      quoted = char;
    } else {
      visit(char, index);
    }
  }
}

/** 補完のために、空白で区切られた単語へ分ける。引用符とバックスラッシュは外す。 */
function splitWords(text: string): string[] {
  const words: string[] = [];
  let current = "";
  let quoted: string | undefined;
  let inWord = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === quoted) quoted = undefined;
      else current += char;
    } else if (char === "\\" && index + 1 < text.length) {
      current += text[++index];
      inWord = true;
    } else if (char === "'" || char === '"') {
      quoted = char;
      inWord = true;
    } else if (/\s/.test(char)) {
      if (inWord) words.push(current);
      current = "";
      inWord = false;
    } else {
      current += char;
      inWord = true;
    }
  }
  if (inWord) words.push(current);
  return words;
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
