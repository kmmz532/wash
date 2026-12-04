import type { IFileSystem } from "just-bash";
import { WashFsError, type WashFileStat, type WashFileSystem } from "./fs.js";

type FsStat = Awaited<ReturnType<IFileSystem["stat"]>>;
type FileContent = Parameters<IFileSystem["writeFile"]>[1];
type Encoding = "utf8" | "utf-8" | "ascii" | "binary" | "base64" | "hex" | "latin1";

const MESSAGES: Record<string, string> = {
  ENOENT: "no such file or directory",
  EEXIST: "file already exists",
  ENOTDIR: "not a directory",
  EISDIR: "illegal operation on a directory",
  EACCES: "permission denied",
  EROFS: "read-only file system",
  ENOTEMPTY: "directory not empty",
  ENOSYS: "function not implemented",
  EIO: "i/o error",
  EINVAL: "invalid argument",
};

function fsError(code: string, op: string, path: string): Error {
  return new Error(`${code}: ${MESSAGES[code] ?? code}, ${op} '${path}'`);
}

/** WashFileSystemをjust-bashのIFileSystemへ変換する。 */
export class JustBashFsAdapter implements IFileSystem {
  constructor(private readonly fs: WashFileSystem) {}

  get preservesModes(): boolean {
    return !this.fs.readOnly && this.fs.chmod !== undefined;
  }

  get readOnly(): boolean {
    return this.fs.readOnly === true;
  }

  private async call<T>(op: string, path: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw fsError(error instanceof WashFsError ? error.code : "EIO", op, path);
    }
  }

  private writable(op: string, path: string): void {
    if (this.fs.readOnly) throw fsError("EROFS", op, path);
  }

  private async statOrUndefined(path: string): Promise<WashFileStat | undefined> {
    try {
      return await this.fs.stat(path);
    } catch (error) {
      if (error instanceof WashFsError && error.code === "ENOENT") return undefined;
      throw error;
    }
  }

  async readFile(path: string, options?: { encoding?: Encoding | null } | Encoding): Promise<string> {
    const bytes = await this.readFileBuffer(path);
    const encoding = typeof options === "string" ? options : (options?.encoding ?? "utf8");
    return decode(bytes, encoding);
  }

  async readFileBuffer(path: string): Promise<Uint8Array> {
    return this.call("open", path, () => this.fs.readFile(path));
  }

  async writeFile(path: string, content: FileContent, options?: { encoding?: Encoding } | Encoding): Promise<void> {
    this.writable("open", path);
    const encoding = typeof options === "string" ? options : options?.encoding;
    await this.call("open", path, () => this.fs.writeFile(path, encode(content, encoding)));
  }

  async appendFile(path: string, content: FileContent, options?: { encoding?: Encoding } | Encoding): Promise<void> {
    this.writable("open", path);
    const encoding = typeof options === "string" ? options : options?.encoding;
    await this.call("open", path, async () => {
      const current = (await this.statOrUndefined(path)) ? await this.fs.readFile(path) : new Uint8Array();
      const added = encode(content, encoding);
      const merged = new Uint8Array(current.length + added.length);
      merged.set(current);
      merged.set(added, current.length);
      await this.fs.writeFile(path, merged);
    });
  }

  async exists(path: string): Promise<boolean> {
    return (await this.statOrUndefined(path).catch(() => undefined)) !== undefined;
  }

  async stat(path: string): Promise<FsStat> {
    const stat = await this.call("stat", path, () => this.fs.stat(path));
    return toFsStat(stat);
  }

  lstat(path: string): Promise<FsStat> {
    return this.stat(path);
  }

  async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
    this.writable("mkdir", path);
    const existing = await this.call("mkdir", path, () => this.statOrUndefined(path));
    if (existing) {
      if (options?.recursive && existing.type === "directory") return;
      throw fsError("EEXIST", "mkdir", path);
    }
    if (!options?.recursive && !(await this.exists(parent(path)))) throw fsError("ENOENT", "mkdir", path);
    await this.call("mkdir", path, () => this.fs.createDirectory(path));
  }

  async readdir(path: string): Promise<string[]> {
    const entries = await this.call("scandir", path, () => this.fs.readDirectory(path));
    return entries.map(([name]) => name).sort();
  }

  async readdirWithFileTypes(path: string) {
    const entries = await this.call("scandir", path, () => this.fs.readDirectory(path));
    return entries
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, type]) => ({ name, isFile: type === "file", isDirectory: type === "directory", isSymbolicLink: false }));
  }

  async rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void> {
    this.writable("rm", path);
    const stat = await this.call("rm", path, () => this.statOrUndefined(path));
    if (!stat) {
      if (options?.force) return;
      throw fsError("ENOENT", "rm", path);
    }
    if (stat.type === "directory" && !options?.recursive && (await this.readdir(path)).length > 0) {
      throw fsError("ENOTEMPTY", "rm", path);
    }
    await this.call("rm", path, () => this.fs.delete(path, { recursive: options?.recursive ?? false }));
  }

  async cp(src: string, dest: string, options?: { recursive?: boolean }): Promise<void> {
    this.writable("cp", dest);
    const stat = await this.stat(src);
    if (stat.isFile) {
      await this.writeFile(dest, await this.readFileBuffer(src));
      return;
    }
    if (!options?.recursive) throw fsError("EISDIR", "cp", src);
    const sourcePath = normalize(src);
    const destinationPath = normalize(dest);
    const sourcePrefix = sourcePath === "/" ? "/" : sourcePath + "/";
    if (destinationPath === sourcePath || destinationPath.startsWith(sourcePrefix)) {
      throw fsError("EINVAL", "cp", dest);
    }
    await this.mkdir(dest, { recursive: true });
    for (const name of await this.readdir(src)) {
      await this.cp(join(src, name), join(dest, name), options);
    }
  }

  async mv(src: string, dest: string): Promise<void> {
    this.writable("rename", dest);
    await this.call("rename", src, () => this.fs.rename(src, dest));
  }

  resolvePath(base: string, path: string): string {
    return normalize(path.startsWith("/") ? path : `${base}/${path}`);
  }

  getAllPaths(): string[] {
    return [];
  }

  async chmod(path: string, mode: number): Promise<void> {
    this.writable("chmod", path);
    const chmod = this.fs.chmod;
    if (chmod) {
      await this.call("chmod", path, () => chmod.call(this.fs, path, mode));
    } else {
      await this.stat(path);
    }
  }

  async symlink(_target: string, linkPath: string): Promise<void> {
    throw fsError("ENOSYS", "symlink", linkPath);
  }

  async link(_existingPath: string, newPath: string): Promise<void> {
    throw fsError("ENOSYS", "link", newPath);
  }

  async readlink(path: string): Promise<string> {
    throw fsError("EINVAL", "readlink", path);
  }

  async realpath(path: string): Promise<string> {
    await this.stat(path);
    return normalize(path);
  }

  async utimes(path: string): Promise<void> {
    await this.stat(path);
  }
}

function toFsStat(stat: WashFileStat): FsStat {
  const isDirectory = stat.type === "directory";
  return {
    isFile: !isDirectory,
    isDirectory,
    isSymbolicLink: false,
    mode: stat.mode ?? (isDirectory ? 0o755 : 0o644),
    identity: stat.identity,
    size: stat.size,
    mtime: stat.mtime,
  };
}

function encode(content: FileContent, encoding?: Encoding): Uint8Array {
  if (typeof content !== "string") return content;
  if (encoding === "binary" || encoding === "latin1") return Uint8Array.from(content, (c) => c.charCodeAt(0));
  if (encoding === "ascii") return Uint8Array.from(content, (c) => c.charCodeAt(0) & 0x7f);
  if (encoding === "base64") return Uint8Array.from(atob(content.replace(/[^A-Za-z0-9+/]/g, "")), (c) => c.charCodeAt(0));
  if (encoding === "hex") {
    const digits = content.match(/^(?:[0-9a-fA-F]{2})*/)![0];
    return Uint8Array.from({ length: digits.length / 2 }, (_, i) => parseInt(digits.slice(i * 2, i * 2 + 2), 16));
  }
  return new TextEncoder().encode(content);
}

function decode(bytes: Uint8Array, encoding: Encoding | null): string {
  if (encoding === "binary" || encoding === "latin1" || encoding === "ascii" || encoding === "base64") {
    let text = "";
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    if (encoding === "ascii") return text.replace(/[\x80-\xff]/g, (c) => String.fromCharCode(c.charCodeAt(0) & 0x7f));
    return encoding === "base64" ? btoa(text) : text;
  }
  if (encoding === "hex") return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return new TextDecoder().decode(bytes);
}

function normalize(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

function parent(path: string): string {
  return normalize(`${path}/..`);
}

function join(base: string, name: string): string {
  return normalize(`${base}/${name}`);
}
