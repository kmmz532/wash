import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryFs } from "just-bash";
import { createJustBashShell, WashFsError } from "../src/index.ts";

test("keeps the working directory and exported variables between inputs", async () => {
  const shell = await createJustBashShell();
  assert.equal((await shell.exec("mkdir -p /tmp/project && cd /tmp/project && export NAME=Wash")).exitCode, 0);
  assert.equal(shell.cwd, "/tmp/project");
  assert.equal((await shell.exec('printf "%s %s" "$PWD" "$NAME"')).stdout, "/tmp/project Wash");
});

test("preserves UTF-8 through files, pipes, and custom commands", async () => {
  const shell = await createJustBashShell({
    commands: [{
      name: "inspect",
      async run(args, { stdin, cwd }) {
        return { stdout: cwd + ":" + args.join(" ") + ":" + stdin, stderr: "custom error\n", exitCode: 7 };
      },
    }],
  });
  const value = "\u65e5\u672c\u8a9e";
  const result = await shell.exec(`cd /tmp; printf '%s' '${value}' > text; cat < text | inspect '${value}'`);
  assert.deepEqual(result, { stdout: `/tmp:${value}:${value}`, stderr: "custom error\n", exitCode: 7 });
});

test("passes the cancellation signal to a running custom command", async () => {
  const controller = new AbortController();
  let signalAborted = false;
  const shell = await createJustBashShell({
    commands: [{
      name: "stop-me",
      async run(_args, { signal }) {
        const observed = new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
        controller.abort();
        await observed;
        signalAborted = signal.aborted;
        return { stdout: "", stderr: "", exitCode: 130 };
      },
    }],
  });
  const result = await shell.exec("stop-me", controller.signal);
  assert.equal(signalAborted, true);
  assert.notEqual(result.exitCode, 0);
  assert.equal((await shell.exec("echo ready")).stdout, "ready\n");
});

test("reads a read-only mount and rejects a redirected write", async () => {
  const contents = new TextEncoder().encode("read me");
  const rejectWrite = async () => { assert.fail("The read-only provider received a write."); };
  const shell = await createJustBashShell({
    mounts: {
      "/workspace": {
        readOnly: true,
        async stat(path) {
          return { type: path === "/" ? "directory" : "file", size: contents.length, mtime: new Date(0) };
        },
        async readDirectory() { return [["file", "file"]]; },
        async readFile() { return contents; },
        writeFile: rejectWrite,
        createDirectory: rejectWrite,
        rename: rejectWrite,
        delete: rejectWrite,
      },
    },
    cwd: "/workspace",
  });
  assert.equal((await shell.exec("cat file")).stdout, "read me");
  await assert.rejects(shell.exec("printf denied > file"), /^Error: EROFS:/);
  assert.equal((await shell.exec("cat file")).stdout, "read me");
});

test("expands aliases across inputs and keeps them local to their terminal", async () => {
  const shell = await createJustBashShell();
  assert.equal((await shell.exec("alias greet='echo hello'")).exitCode, 0);
  assert.equal((await shell.exec("greet world")).stdout, "hello world\n");
  const second = await createJustBashShell();
  assert.equal((await second.exec("greet world")).exitCode, 127);
  assert.equal((await shell.exec("shopt -u expand_aliases")).exitCode, 0);
  assert.equal((await shell.exec("greet world")).exitCode, 127);
  assert.equal((await shell.exec("shopt -s expand_aliases")).exitCode, 0);
  assert.equal((await shell.exec("greet world")).stdout, "hello world\n");
  assert.equal((await shell.exec("unalias greet")).exitCode, 0);
  assert.equal((await shell.exec("greet world")).exitCode, 127);
});

function mountWithModes(preserveModes) {
  const fs = new InMemoryFs();
  return {
    async stat(path) {
      if (!await fs.exists(path)) throw new WashFsError("ENOENT");
      const stat = await fs.stat(path);
      return { type: stat.isDirectory ? "directory" : "file", size: stat.size, mtime: stat.mtime, mode: stat.mode, identity: `test:${preserveModes}:${stat.identity}` };
    },
    chmod: preserveModes ? (path, mode) => fs.chmod(path, mode) : undefined,
    readFile: (path) => fs.readFileBuffer(path),
    writeFile: (path, bytes) => fs.writeFile(path, bytes),
    async readDirectory(path) {
      const names = await fs.readdir(path);
      return Promise.all(names.map(async (name) => [name, (await fs.stat(fs.resolvePath(path, name))).isDirectory ? "directory" : "file"]));
    },
    createDirectory: (path) => fs.mkdir(path, { recursive: true }),
    delete: (path, options) => fs.rm(path, options),
    rename: (from, to) => fs.mv(from, to),
  };
}

test("preserves execute bits when copying or moving across mounts", async () => {
  const shell = await createJustBashShell({ mounts: { "/supported": mountWithModes(true), "/unsupported": mountWithModes(false) } });
  for (const line of [
    "printf body > /tmp/tool && chmod +x /tmp/tool",
    "cp /tmp/tool /supported/copied && test -x /supported/copied",
    "cp /supported/copied /supported/local && test -x /supported/local",
    "chmod -x /supported/copied && cp /tmp/tool /supported/copied && test ! -x /supported/copied",
    "chmod +x /supported/copied && printf plain > /tmp/plain && cp /tmp/plain /supported/copied && test -x /supported/copied",
    "mv /tmp/tool /supported/moved && test -x /supported/moved && test ! -e /tmp/tool",
    "test -x /supported/moved && test ! -e /unsupported/moved",
    "mkdir -p /supported/tree && cp /supported/moved /supported/tree/tool",
  ]) {
    if (line.startsWith("test -x /supported/moved")) {
      const denied = await shell.exec("mv /supported/moved /unsupported/moved");
      assert.notEqual(denied.exitCode, 0);
      assert.match(denied.stderr, /preserve execute permissions/);
    }
    const result = await shell.exec(line);
    assert.equal(result.exitCode, 0, JSON.stringify({ line, ...result }));
  }
  const denied = await shell.exec("mv /supported/tree /unsupported/tree");
  assert.notEqual(denied.exitCode, 0);
  assert.equal((await shell.exec("test -x /supported/tree/tool")).exitCode, 0);
  assert.equal((await shell.exec("cat /supported/tree/tool")).stdout, "body");
});

test("uses default aliases without replacing existing commands", async () => {
  const options = {
    aliases: { greet: "echo hello", echo: "false", existing: "false" },
    commands: [{ name: "existing", async run() { return { stdout: "custom", stderr: "", exitCode: 0 }; } }],
  };
  const shell = await createJustBashShell(options);
  assert.equal((await shell.exec("greet world")).stdout, "hello world\n");
  assert.equal((await shell.exec("existing")).stdout, "custom");
  assert.equal((await shell.exec("unalias greet")).exitCode, 0);
  assert.equal((await shell.exec("greet world")).exitCode, 127);
  const next = await createJustBashShell(options);
  assert.equal((await next.exec("greet again")).stdout, "hello again\n");
});

test("reports an exit inside a compound line without counting subshells", async () => {
  const shell = await createJustBashShell();
  const exited = await shell.exec("echo bye; exit 3");
  assert.deepEqual(exited, { stdout: "bye\n", stderr: "", exitCode: 3, exited: true });
  assert.equal((await shell.exec("true && exit")).exited, true);
  assert.equal((await shell.exec("(exit 4); echo sub")).exited, undefined);
  assert.equal((await shell.exec("false && exit; echo kept")).exited, undefined);
  assert.equal((await shell.exec("echo exit")).exited, undefined);
  const status = await shell.exec("false");
  assert.equal(status.exitCode, 1);
  assert.equal((await shell.exec("echo $?")).stdout, "1\n");
});

test("completes command names and paths", async () => {
  const shell = await createJustBashShell({
    commands: [{ name: "likec", async run() { return { stdout: "", stderr: "", exitCode: 0 }; } }],
  });
  await shell.exec("mkdir -p '/tmp/dir/my folder' && touch /tmp/dir/main.c /tmp/dir/.hidden && cd /tmp && alias lsx=ls");
  assert.deepEqual(await shell.complete("lik"), { start: 0, candidates: ["likec "] });
  assert.ok((await shell.complete("echo hi; ls")).candidates.includes("lsx "));
  assert.deepEqual(await shell.complete("cat dir/m"), { start: 4, candidates: ["dir/main.c ", "dir/my\\ folder/"] });
  assert.deepEqual(await shell.complete("cat dir/.h"), { start: 4, candidates: ["dir/.hidden "] });
  assert.deepEqual((await shell.complete("cd ~/b")).candidates, ["~/bin/"]);
  assert.deepEqual((await shell.complete("__wash")).candidates, []);
});

test("reads and writes base64 and hex encodings", async () => {
  const { JustBashFsAdapter } = await import("../src/just-bash-fs.ts");
  const files = new Map();
  const adapter = new JustBashFsAdapter({
    async stat(path) { if (!files.has(path)) throw new WashFsError("ENOENT"); return { type: "file", size: files.get(path).length, mtime: new Date() }; },
    async readFile(path) { return files.get(path); },
    async writeFile(path, data) { files.set(path, data); },
    async readDirectory() { return []; },
    async createDirectory() {},
    async delete() {},
    async rename() {},
  });
  await adapter.writeFile("/a", "AAEC/w==", "base64");
  assert.deepEqual([...files.get("/a")], [0, 1, 2, 255]);
  assert.equal(await adapter.readFile("/a", "base64"), "AAEC/w==");
  assert.equal(await adapter.readFile("/a", "hex"), "000102ff");
  await adapter.writeFile("/b", "48690a", { encoding: "hex" });
  assert.equal(await adapter.readFile("/b"), "Hi\n");
});

test("accepts default aliases whose names contain a plus sign", async () => {
  const shell = await createJustBashShell({ aliases: { "g++": "echo cpp" } });
  assert.equal((await shell.exec("g++ main.cpp")).stdout, "cpp main.cpp\n");
});

test("gives custom commands the shell file system relative to the working directory", async () => {
  const text = "日本語";
  const shell = await createJustBashShell({
    commands: [{
      name: "fs-check",
      async run(_args, { fs }) {
        await fs.createDirectory("dir/sub");
        await fs.writeFile("dir/sub/a.txt", new TextEncoder().encode(text));
        await fs.rename("dir/sub/a.txt", "dir/b.txt");
        const stat = await fs.stat("/tmp/work/dir/b.txt");
        const entries = await fs.readDirectory("dir");
        const read = new TextDecoder().decode(await fs.readFile("dir/b.txt"));
        const missing = await fs.stat("nothing").then(() => "", (error) => error instanceof WashFsError ? error.code : "other");
        await fs.delete("dir/sub", { recursive: true });
        return { stdout: JSON.stringify({ type: stat.type, size: stat.size, mtime: stat.mtime instanceof Date, entries, read, missing }), stderr: "", exitCode: 0 };
      },
    }],
  });
  const result = await shell.exec("mkdir -p /tmp/work && cd /tmp/work && fs-check");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    type: "file", size: 9, mtime: true, entries: [["b.txt", "file"], ["sub", "directory"]], read: text, missing: "ENOENT",
  });
  assert.equal((await shell.exec("ls /tmp/work/dir")).stdout, "b.txt\n");
});

test("rejects writes through the command file system on a read-only mount", async () => {
  const rejectWrite = async () => { assert.fail("The read-only provider received a write."); };
  const shell = await createJustBashShell({
    mounts: {
      "/workspace": {
        readOnly: true,
        async stat() { return { type: "directory", size: 0, mtime: new Date(0) }; },
        async readDirectory() { return []; },
        async readFile() { return new Uint8Array(); },
        writeFile: rejectWrite,
        createDirectory: rejectWrite,
        rename: rejectWrite,
        delete: rejectWrite,
      },
    },
    commands: [{
      name: "write-ro",
      async run(_args, { fs }) {
        const code = await fs.writeFile("/workspace/file", new Uint8Array([1])).then(() => "", (error) => error.code);
        return { stdout: code, stderr: "", exitCode: 0 };
      },
    }],
  });
  assert.equal((await shell.exec("write-ro")).stdout, "EROFS");
});

test("lets custom commands run a line in the same shell", async () => {
  const text = "日本語";
  const shell = await createJustBashShell({
    commands: [{
      name: "run-line",
      async run(args, { exec }) {
        const first = await exec(args[0], { stdin: text });
        const second = await exec("exit 3");
        return { stdout: first.stdout + "|" + second.exitCode, stderr: "", exitCode: 0 };
      },
    }],
  });
  const result = await shell.exec("mkdir -p /tmp/x && cd /tmp/x && export NAME=Wash && run-line 'cat; printf \" %s %s\" \"$PWD\" \"$NAME\"; cd /'");
  assert.equal(result.stdout, `${text} /tmp/x Wash|3`);
  assert.equal(shell.cwd, "/tmp/x");
});

const ok = (stdout) => ({ stdout, stderr: "", exitCode: 0 });

test("registers and unregisters commands on an open shell", async () => {
  const shell = await createJustBashShell();
  assert.equal((await shell.exec("late")).exitCode, 127);
  const dispose = shell.registerCommand({ name: "late", async run(args) { return ok(`late ${args.join(" ")}\n`); } });
  assert.throws(() => shell.registerCommand({ name: "late", async run() { return ok(""); } }), /already registered/);
  assert.equal((await shell.exec("late now")).stdout, "late now\n");
  dispose();
  const removed = await shell.exec("late again");
  assert.equal(removed.exitCode, 127);
  assert.match(removed.stderr, /late: command not found/);
  shell.registerCommand({ name: "late", async run() { return ok("back\n"); } });
  assert.equal((await shell.exec("late")).stdout, "back\n");
});

test("adds default aliases to an open shell and respects unalias", async () => {
  const shell = await createJustBashShell({ commands: [{ name: "likec", async run(args) { return ok(`likec ${args.join(" ")}\n`); } }] });
  const remove = await shell.addDefaultAlias("cc", "likec cc");
  assert.equal((await shell.exec("cc main.c")).stdout, "likec cc main.c\n");
  assert.equal((await shell.exec("unalias cc")).exitCode, 0);
  await shell.addDefaultAlias("cc", "likec cc");
  assert.equal((await shell.exec("cc main.c")).exitCode, 127);
  remove();

  const other = await createJustBashShell();
  const removeLs = await other.addDefaultAlias("ls", "echo replaced");
  assert.notEqual((await other.exec("ls /")).stdout, "replaced /\n");
  removeLs();
  const removeHello = await other.addDefaultAlias("hello", "echo hi");
  assert.equal((await other.exec("hello")).stdout, "hi\n");
  removeHello();
  assert.equal((await other.exec("hello")).exitCode, 127);
});

test("delegates argument completion to registered commands", async () => {
  const seen = [];
  const shell = await createJustBashShell({
    commands: [
      {
        name: "tool",
        description: "A tool",
        async complete(args, ctx) {
          seen.push({ args, cwd: ctx.cwd });
          return ["build", "bad name", "dir/"].filter((item) => item.startsWith(args.at(-1)));
        },
        async run() { return ok(""); },
      },
      { name: "slow", complete: () => new Promise(() => {}), async run() { return ok(""); } },
      { name: "broken", async complete() { throw new Error("no"); }, async run() { return ok(""); } },
    ],
  });
  await shell.exec("mkdir -p /tmp/c && touch /tmp/c/file.txt && cd /tmp/c && alias t='tool sub'");
  assert.deepEqual(await shell.complete("tool b"), { start: 5, candidates: ["bad\\ name ", "build "] });
  assert.deepEqual(seen.at(-1), { args: ["b"], cwd: "/tmp/c" });
  assert.deepEqual((await shell.complete("echo x; tool ")).candidates, ["bad\\ name ", "build ", "dir/"]);
  await shell.complete("t 'a b' bu");
  assert.deepEqual(seen.at(-1).args, ["sub", "a b", "bu"]);
  assert.deepEqual((await shell.complete("slow fi")).candidates, ["file.txt "]);
  assert.deepEqual((await shell.complete("broken fi")).candidates, ["file.txt "]);
  assert.deepEqual((await shell.complete("too")).descriptions, { tool: "A tool" });
});

test("reads terminal lines with wide characters and typeahead", async () => {
  const { TerminalLineInput } = await import("../src/terminal.ts");
  let echoed = "";
  const input = new TerminalLineInput((text) => { echoed += text; });
  input.accept("あい\x7fう\r");
  assert.equal(await input.readLine(), "あう\n");
  assert.equal(echoed, "あい\b\b  \b\bう\n");
  input.accept("\x04");
  assert.equal(await input.readLine(), null);

  const held = new TerminalLineInput(() => {}, { holdTypeahead: true });
  held.accept("ls\r");
  assert.equal(held.end(), "ls\r");
  const read = new TerminalLineInput(() => {}, { holdTypeahead: true });
  read.accept("42\r");
  assert.equal(await read.readLine(), "42\n");
  assert.equal(read.end(), "");
});

test("passes the terminal size to a command connected to the terminal", async () => {
  const { TerminalLineInput } = await import("../src/terminal.ts");
  const shell = await createJustBashShell({
    commands: [{
      name: "size",
      async run(_args, { terminal }) {
        return { stdout: `${terminal?.columns}x${terminal?.rows}`, stderr: "", exitCode: 0 };
      },
    }],
  });
  const input = new TerminalLineInput(() => {}, { columns: 80, rows: 24 });
  assert.equal((await shell.exec("size", undefined, input)).stdout, "80x24");
  input.columns = 120;
  assert.equal((await shell.exec("size", undefined, input)).stdout, "120x24");
  assert.equal((await shell.exec("size | cat", undefined, input)).stdout, "undefinedxundefined");
});

test("reports the home directory, following changes to HOME", async () => {
  const shell = await createJustBashShell();
  assert.equal(shell.home, "/home/user");
  await shell.exec("export HOME=/tmp");
  assert.equal(shell.home, "/tmp");
});
