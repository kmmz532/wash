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
