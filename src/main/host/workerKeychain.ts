import { join } from "node:path";
import type { HostKeychain } from "@core/host";

/**
 * This Mac's saved passwords, where Claude Code keeps its login, read the way
 * the app reads its own (./keychainProcess.ts) and loaded with the first
 * read, so a computer that never signs in to Claude never loads it. It
 * offers no unlock: nothing here ever lets macOS ask (docs/helper.md, "Its
 * own sign-ins").
 */
export function workerKeychain(mainDir: string): HostKeychain {
  let loaded: Promise<HostKeychain> | undefined;
  const keychain = () =>
    (loaded ??= import("./electronKeychain").then(({ createElectronKeychain }) =>
      createElectronKeychain(join(mainDir, "keychainProcessMain.js")),
    ));
  return {
    findGenericPassword: async (query) => (await keychain()).findGenericPassword(query),
    readGenericPassword: async (query) => (await keychain()).readGenericPassword(query),
  };
}
