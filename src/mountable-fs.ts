import { MountableFs } from "just-bash";
import { JustBashFsAdapter } from "./just-bash-fs.js";

const EXECUTE = 0o111;

export class WashMountableFs extends MountableFs {
  override async cp(
    src: string,
    dest: string,
    options?: Parameters<MountableFs["cp"]>[2],
  ): Promise<void> {
    await this.transfer(this.resolvePath("/", src), this.resolvePath("/", dest), options?.recursive ?? false, false);
  }

  override async mv(src: string, dest: string): Promise<void> {
    const from = this.resolvePath("/", src);
    const to = this.resolvePath("/", dest);
    const origin = this.adapter(from);
    if (origin === this.adapter(to) || this.isMountPoint(from)) {
      return super.mv(from, to);
    }
    if (origin?.readOnly) throw new Error(`EROFS: cannot move '${from}' from a read-only mount`);
    await this.transfer(from, to, true, true);
    await this.rm(from, { recursive: true });
  }

  private adapter(path: string): JustBashFsAdapter | undefined {
    const mount = this.getMounts().find(({ mountPoint }) => path === mountPoint || path.startsWith(mountPoint + "/"));
    return mount?.filesystem instanceof JustBashFsAdapter ? mount.filesystem : undefined;
  }

  private async transfer(src: string, dest: string, recursive: boolean, moving: boolean): Promise<void> {
    const stat = await this.lstat(src);
    if (stat.isDirectory) {
      if (!recursive) throw new Error(`EISDIR: is a directory, cp '${src}'`);
      if (src === dest || dest.startsWith(src === "/" ? "/" : src + "/")) {
        throw new Error(`EINVAL: cannot copy '${src}' into itself, '${dest}'`);
      }
      await this.mkdir(dest, { recursive: true });
      for (const name of await this.readdir(src)) {
        await this.transfer(this.resolvePath(src, name), this.resolvePath(dest, name), true, moving);
      }
      return;
    }
    if (!stat.isFile) return super.cp(src, dest, { recursive });
    if (src === dest) throw new Error(`EINVAL: '${src}' and '${dest}' are the same file`);

    const previous = await this.exists(dest) ? await this.stat(dest) : undefined;
    const mode = previous?.mode ?? 0o644;
    const execute = (moving || !previous ? stat.mode : mode) & EXECUTE;
    const target = this.adapter(dest);
    const canSetMode = !target || target.preservesModes;
    if (moving && !canSetMode && (mode & EXECUTE) !== execute) {
      throw new Error(`ENOSYS: cannot preserve execute permissions on '${dest}'`);
    }
    await this.writeFile(dest, await this.readFileBuffer(src));
    const nextMode = (mode & ~EXECUTE) | execute;
    if (canSetMode && (await this.stat(dest)).mode !== nextMode) await this.chmod(dest, nextMode);
    if (moving && ((await this.stat(dest)).mode & EXECUTE) !== execute) {
      throw new Error(`EIO: destination did not preserve execute permissions on '${dest}'`);
    }
  }
}
