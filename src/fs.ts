/**
 * Washにマウントするファイルシステム。シェルエンジンにもVS Codeにも依存しない。
 * パスはマウント先を基準とした絶対パス（"/" がマウントのルート）で渡される。
 */
export interface WashFileSystem {
  readonly readOnly?: boolean;
  stat(path: string): Promise<WashFileStat>;
  chmod?(path: string, mode: number): Promise<void>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  readDirectory(path: string): Promise<[name: string, type: WashFileType][]>;
  createDirectory(path: string): Promise<void>;
  delete(path: string, options: { recursive: boolean }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

export type WashFileType = "file" | "directory";

export interface WashFileStat {
  type: WashFileType;
  size: number;
  mtime: Date;
  mode?: number;
  /** Globally unique identity, shared by paths that refer to the same file when known. */
  identity?: string;
}

export type WashFsErrorCode = "ENOENT" | "EEXIST" | "ENOTDIR" | "EISDIR" | "EACCES" | "EROFS" | "ENOTEMPTY" | "EIO";

/** WashFileSystemの実装が投げるエラー。 */
export class WashFsError extends Error {
  constructor(readonly code: WashFsErrorCode, message?: string) {
    super(message ?? code);
  }
}
