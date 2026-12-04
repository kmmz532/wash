import { Bash, defineCommand, InMemoryFs } from "just-bash";
import type { WashFileSystem } from "./fs";
import { JustBashFsAdapter } from "./just-bash-fs";
import { WashMountableFs } from "./mountable-fs";
import type { ExecResult, WashCommand, WashShell, WashTerminal } from "./shell";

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

/** just-bashを利用したWashShellの実装。just-bashへの依存はこのファイルに閉じ込める。 */
export async function createJustBashShell(options: JustBashShellOptions = {}): Promise<WashShell> {
  const fs = new WashMountableFs({ base: new InMemoryFs() });
  for (const [path, mounted] of Object.entries(options.mounts ?? {})) {
    fs.mount(path, new JustBashFsAdapter(mounted));
  }

  let activeTerminal: WashTerminal | undefined;
  let pending: Promise<unknown> = Promise.resolve();

  const customCommands = (options.commands ?? []).map((command) =>
    defineCommand(command.name, (args, ctx) =>
      command.run(args, {
        cwd: ctx.cwd,
        env: Object.fromEntries(ctx.env),
        stdin: decodeLatin1Bytes(ctx.stdin as unknown as string),
        signal: ctx.signal,
        terminal: ctx.stdinProvided || ctx.stdinUnavailable ? undefined : activeTerminal,
      }),
    ),
  );

  const bash = new Bash({ fs, cwd: HOME, 
    env: { HOME, USER: "user", PATH: `${HOME}/bin:/usr/bin:/bin` }, customCommands });

  await bash.exec(`mkdir -p /tmp /etc ${HOME}/bin`);

  let env = bash.getEnv();
  for (const [name, expansion] of Object.entries(options.aliases ?? {})) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(name) || !expansion.trim()) {
      throw new Error(`Invalid default alias: ${name}`);
    }
    const result = await bash.exec(`if ! command -v ${name} >/dev/null; then alias ${quote(name + "=" + expansion)}; fi`, { env, replaceEnv: true });
    env = result.env;
  }

  let expandAliases = true;
  if (options.cwd)
    env = (await bash.exec(`cd ${quote(options.cwd)}`, { env, replaceEnv: true, cwd: env.PWD })).env;

  return {
    get cwd() {
      return env.PWD ?? HOME;
    },
    exec(line, signal, terminal): Promise<ExecResult> {
      const result = pending.then(async () => {
        signal?.throwIfAborted();
        activeTerminal = terminal && directCommand.test(line) ? terminal : undefined;
        try {
          // just-bash resets shopt state for each exec. Apply the terminal's setting before the input.
          const script = expandAliases ? "shopt -s expand_aliases\n" + line : line;
          const result = await bash.exec(script, { env, replaceEnv: true, cwd: env.PWD, signal });
          env = result.env;
          expandAliases = env.BASHOPTS?.split(":").includes("expand_aliases") ?? false;
          return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
        } finally {
          activeTerminal = undefined;
        }
      });
      pending = result.catch(() => {});
      return result;
    },
  };
}

/** just-bashのstdin（1文字1バイトの文字列）をUTF-8として復号する。 */
function decodeLatin1Bytes(bytes: string): string {
  return new TextDecoder().decode(Uint8Array.from(bytes, (c) => c.charCodeAt(0)));
}

function quote(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`;
}
