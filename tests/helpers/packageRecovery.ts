import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { BackgroundContext } from "@core/helper/background";
import { routeInUnit } from "@core/helper/systemdRoute";
import { recoverPackageTrial } from "@core/helper/updateTrial";
import { execStart } from "./unitExecStart";

type LinuxBackground = Extract<BackgroundContext, { systemctl: unknown }>;

/** Keeps the last loaded route until the manager accepts its second reload. */
export function pendingPackageReload(context: LinuxBackground, file: string, loaded: string) {
  const reloads: string[] = [];
  const pending = () => reloads.length < 2;
  const background: LinuxBackground = {
    ...context,
    readRoute: async () => routeInUnit(pending() ? loaded : readFileSync(file, "utf8")),
    systemctl: Object.assign(
      async (args: readonly string[]) => {
        if (args[1] === "daemon-reload") {
          reloads.push(execStart(readFileSync(file, "utf8"))[0] ?? "");
          if (pending()) return { ok: false, output: "Operation refused" };
        }
        const result = await context.systemctl(args);
        return pending()
          ? {
              ...result,
              output: result.output.replace("NeedDaemonReload=no", "NeedDaemonReload=yes"),
            }
          : result;
      },
      { program: context.systemctl.program },
    ),
  };
  return { background, reloads, pending };
}

/** A user's systemd manager, with an injectable answer at the reload boundary. */
export function recoverPackageFixture(
  dataDir: string,
  unit: string,
  reload: () => Promise<boolean>,
  abandoned = false,
): Promise<boolean> {
  return recoverPackageTrial(
    {
      dataDir,
      flavor: "release",
      uid: 1000,
      homeDir: dirname(unit),
      configHome: dirname(unit),
      systemctl: Object.assign(
        async (args: readonly string[]) => {
          if (args.includes("daemon-reload")) return { ok: await reload(), output: "" };
          if (args.includes("--property=LoadState,FragmentPath,NeedDaemonReload,DropInPaths")) {
            return {
              ok: true,
              output: existsSync(unit)
                ? `LoadState=loaded\nFragmentPath=${unit}\nNeedDaemonReload=no\nDropInPaths=\n`
                : "LoadState=not-found\n",
            };
          }
          if (args.includes("--property=ActiveState")) return { ok: true, output: "inactive" };
          throw new Error(`Unexpected systemctl request: ${args.join(" ")}`);
        },
        { program: "/usr/bin/systemctl" },
      ),
    },
    unit,
    abandoned,
  );
}
