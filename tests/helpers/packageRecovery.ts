import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { recoverPackageTrial } from "@core/helper/updateTrial";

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
