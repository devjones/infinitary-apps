import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { hostEnv } from "../hostEnv";
import { type LinuxInstallation, readLinuxInstallation } from "../update/linuxInstall";
import type { LinuxPackage } from "../update/releaseBuilds";
import { findOnPath } from "../userBin";
import type { Launcher } from "./serviceLifecycle";

/** The command a Linux package puts on the search path. */
const LINUX_COMMAND = "infinitary";

/**
 * How this app starts itself again from outside this run (docs/helper.md,
 * "In the background"): what the background starts at each login, and what
 * the command for another user on this computer runs. It must outlive this
 * run and the next update:
 *
 * - a Mac's app and a run from source start this run's own program (with
 *   the checkout's folder);
 * - the Ubuntu, Fedora and Arch packages start the package's launcher,
 *   which keeps Chromium's sandbox on wherever it can start and turns it
 *   off where it cannot, as in a container (docs/linux-packages.md, "The
 *   sandbox"); `program` keeps the program itself, and so does a package
 *   from before the launcher;
 * - an AppImage starts the AppImage file, never the folder its runtime
 *   mounted it at for this run, which only this run's user can enter and
 *   which goes when it ends;
 * - a Nix package starts the command its profile puts on the search path,
 *   never this version's place in the store, which a later update leaves to
 *   be collected; without one, the package's own wrapper there.
 */
export function appLauncher(options: {
  packaged: boolean;
  platform: string;
  execPath: string;
  /** The checkout's folder, which an unpackaged run loads. */
  appDir: string;
  resourcesDir: string;
  env: NodeJS.ProcessEnv;
  onPath?: (name: string) => string | undefined;
  /**
   * Start the program itself, never the package's launcher: for work from
   * another computer and the devices' commands, whose rule refuses a
   * computer without the sandbox (src/core/devices/homeAt.ts, "sandbox-off")
   * rather than run that work there.
   */
  program?: boolean;
}): Launcher {
  if (!options.packaged) return { executable: options.execPath, args: [options.appDir] };
  const own = { executable: options.execPath, args: [] };
  if (options.platform !== "linux") return own;
  const installation = readLinuxInstallation({
    chip: process.arch,
    resourcesDir: options.resourcesDir,
    execPath: options.execPath,
    env: options.env,
  });
  if (installation.package === "appimage" && installation.appImage)
    return { executable: installation.appImage, args: [] };
  if (installation.package !== "nix") {
    const launcher = options.program ? undefined : launcherOf(installation, options.resourcesDir);
    return launcher ? { executable: launcher, args: [] } : own;
  }
  const onPath = options.onPath ?? ((name: string) => findOnPath(name, hostEnv()));
  const profile = onPath(LINUX_COMMAND);
  if (profile && !profile.startsWith("/nix/store/")) return { executable: profile, args: [] };
  // The package's own wrapper, which puts its git on the search path: the
  // store keeps it until this version is collected.
  const wrapper = join(dirname(dirname(dirname(options.execPath))), "bin", LINUX_COMMAND);
  return existsSync(wrapper) ? { executable: wrapper, args: [] } : own;
}

/** The packages that install the launcher (electron-builder.linux.yml, packaging/linux/aur). */
const LAUNCHER_PACKAGES: ReadonlySet<LinuxPackage> = new Set(["deb", "rpm", "arch"]);

/**
 * The Ubuntu, Fedora and Arch packages' launcher (packaging/linux/launcher),
 * the program /usr/bin/infinitary leads to; undefined for any other
 * installation and for a package from before it. The Nix package copies the
 * Ubuntu package's folder, launcher included, but that launcher names the
 * Ubuntu package's place, so it never counts.
 */
export function packageLauncher(options: {
  resourcesDir: string;
  execPath: string;
  env: NodeJS.ProcessEnv;
}): string | undefined {
  return launcherOf(
    readLinuxInstallation({ chip: process.arch, ...options }),
    options.resourcesDir,
  );
}

function launcherOf(installation: LinuxInstallation, resourcesDir: string): string | undefined {
  if (!installation.package || !LAUNCHER_PACKAGES.has(installation.package)) return undefined;
  const launcher = join(resourcesDir, "launcher", LINUX_COMMAND);
  return existsSync(launcher) ? launcher : undefined;
}

/** Checkout Electron is only ours with that checkout's own application entry. */
export function isLinuxCheckoutLaunch(executable: string, checkout: string | undefined): boolean {
  if (!checkout || !isAbsolute(checkout) || basename(executable) !== "electron") return false;
  try {
    const manifest = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8"));
    return (
      (manifest.name === "infinitary" || manifest.name === "firstmate-3000") &&
      manifest.main === "./out/main/index.js" &&
      existsSync(join(checkout, manifest.main)) &&
      realpathSync(executable) ===
        realpathSync(join(checkout, "node_modules/electron/dist/electron"))
    );
  } catch {
    return false;
  }
}

/** `personLauncher` may exec the system package binary; do not follow arbitrary wrappers. */
export function linuxPackageRunBinary(launcher: string): string | undefined {
  const resolved = realpathSyncOrSelf(launcher);
  if (resolved === "/opt/infinitary/resources/launcher/infinitary")
    return "/opt/infinitary/infinitary";
  if (resolved.startsWith("/nix/store/") && resolved.endsWith("/bin/infinitary")) {
    const binary = join(dirname(dirname(resolved)), "lib/infinitary/infinitary");
    if (existsSync(binary)) return binary;
  }
  return undefined;
}

/** Linux reports the mounted payload as exe; APPIMAGE names the outer image, not another executable in that mount. */
export function mountedAppImageLaunch(pid: number, executable: string): string | null {
  const mount = dirname(executable);
  if (!basename(mount).startsWith(".mount_")) return null;
  const proc = `/proc/${pid}`;
  try {
    if (readlinkSync(`${proc}/exe`) !== executable) return null;
    if (
      !readFileSync(`${proc}/mountinfo`, "utf8")
        .split("\n")
        .some((line) => {
          const [location, filesystem] = line.split(" - ");
          const path = location
            ?.split(" ")[4]
            ?.replace(/\\([0-7]{3})/g, (_, octal: string) =>
              String.fromCharCode(Number.parseInt(octal, 8)),
            );
          return path === mount && /^(fuse(?:\.squashfuse|\.AppImage)?) /.test(filesystem ?? "");
        })
    )
      return null;
    const env = readFileSync(`${proc}/environ`, "utf8").split("\0");
    const path = (key: string) =>
      env.find((entry) => entry.startsWith(`${key}=`))?.slice(key.length + 1);
    const image = path("APPIMAGE");
    if (!image || !isAbsolute(image) || path("APPDIR") !== mount || !statSync(image).isFile())
      return null;
    const magic = Buffer.alloc(11);
    const fd = openSync(image, "r");
    try {
      return readSync(fd, magic, 0, magic.length, 0) === magic.length &&
        magic.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) &&
        magic.subarray(8).equals(Buffer.from([0x41, 0x49, 0x02])) &&
        readlinkSync(`${proc}/exe`) === executable
        ? realpathSync(image)
        : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function realpathSyncOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
