import { join } from "node:path";
import { thisDeviceUser } from "@core/devices/deviceUser";
import { systemSystemctl } from "@core/helper/background";
import {
  createVacantWorkTask,
  powerShellTaskLookup,
  type Schtasks,
} from "@core/helper/windowsTask";
import { settingFrom } from "@shared/envSettings";

/**
 * This Windows computer's own schtasks, in its system folder, or a
 * development run's stand-in (`INFINITARY_SCHTASKS`), so a test never
 * registers a real task; an installed app reads no stand-in.
 */
export function windowsSchtasks(env: NodeJS.ProcessEnv, packaged: boolean): Schtasks {
  const standIn = packaged ? undefined : settingFrom(env, "SCHTASKS")?.trim();
  if (standIn) return systemSystemctl(standIn);
  return Object.assign(
    systemSystemctl(join(env.SystemRoot?.trim() || "C:\\Windows", "System32", "schtasks.exe")),
    {
      lookup: (label: string) => powerShellTaskLookup(env, label),
      createOnly: (task: { label: string; file: string }, account: string) =>
        createVacantWorkTask(env, task, account),
      accountSid: async () => {
        const user = await thisDeviceUser({ platform: "win32" });
        return user && "sid" in user ? user.sid : null;
      },
    },
  );
}
