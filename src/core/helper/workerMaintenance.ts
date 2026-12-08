import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { moveLockHeld, moveLockPathFor } from "../storage/moveLock";
import { isProfileRetired } from "../storage/retiredProfile";
import { FolderBusyError, folderHolder, lockFolder } from "./lock";

export const workerRecoveryPath = (dataDir: string) => join(dataDir, "worker-recovery.json");
const claimPath = (dataDir: string) => join(dataDir, "worker-maintenance");

export function workerMaintenanceClaim(dataDir: string): (() => void) | null {
  try {
    const profile = dirname(dataDir);
    const moving = () => isProfileRetired(profile) || moveLockHeld(moveLockPathFor(profile));
    if (moving()) return null;
    const release = lockFolder(claimPath(dataDir));
    if (!moving()) return release;
    release();
    return null;
  } catch (error) {
    if (error instanceof FolderBusyError) return null;
    throw error;
  }
}

export function workerMaintenanceActive(dataDir: string): boolean {
  return folderHolder(claimPath(dataDir)) !== null;
}

export function workerRecoveryPending(dataDir: string): boolean {
  return existsSync(workerRecoveryPath(dataDir));
}
