import type { IFileSystem } from "just-bash";
import { WashFsError, type WashFileStat, type WashFileSystem, type WashFileType, type WashFsErrorCode } from "./fs.js";

const CODES = new Set<WashFsErrorCode>(["ENOENT", "EEXIST", "ENOTDIR", "EISDIR", "EACCES", "EROFS", "ENOTEMPTY", "EIO"]);

/** just-bashのエラーを、メッセージ先頭のコードからWashFsErrorへ変換する。 */
function toWashError(error: unknown): WashFsError {
  if (error instanceof WashFsError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code = /^([A-Z]+):/.exec(message)?.[1] as WashFsErrorCode | undefined;
  return new WashFsError(code && CODES.has(code) ? code : "EIO", message);
}

async function call<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw toWashError(error);
  }
}

/** 追加コマンドへ渡すファイルシステム。Washのパス空間を扱い、相対パスはカレントディレクトリを基準にする。 */
export function commandFileSystem(fs: IFileSystem, cwd: string): WashFileSystem {
  const resolve = (path: string) => fs.resolvePath(cwd, path);
  const type = (entry: { isDirectory: boolean }): WashFileType => entry.isDirectory ? "directory" : "file";
  return {
    stat: (path) => call(async (): Promise<WashFileStat> => {
      const stat = await fs.stat(resolve(path));
      return { type: type(stat), size: stat.size, mtime: stat.mtime, mode: stat.mode, ...(stat.identity ? { identity: stat.identity } : {}) };
    }),
    chmod: (path, mode) => call(() => fs.chmod(resolve(path), mode)),
    readFile: (path) => call(() => fs.readFileBuffer(resolve(path))),
    writeFile: (path, data) => call(() => fs.writeFile(resolve(path), data)),
    readDirectory: (path) => call(async () => {
      const directory = resolve(path);
      if (fs.readdirWithFileTypes) {
        return (await fs.readdirWithFileTypes(directory)).map((entry) => [entry.name, type(entry)] as [string, WashFileType]);
      }
      return Promise.all((await fs.readdir(directory)).map(async (name) =>
        [name, type(await fs.stat(fs.resolvePath(directory, name)))] as [string, WashFileType]));
    }),
    createDirectory: (path) => call(() => fs.mkdir(resolve(path), { recursive: true })),
    delete: (path, options) => call(() => fs.rm(resolve(path), { recursive: options.recursive })),
    rename: (from, to) => call(() => fs.mv(resolve(from), resolve(to))),
  };
}
