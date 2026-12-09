import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { moveLockHeld, moveLockPathFor } from "../storage/moveLock";
import { isProfileRetired } from "../storage/retiredProfile";
import { admissionTickets, claimAdmission } from "./lock";

export const workerRecoveryPath = (dataDir: string) => join(dataDir, "worker-recovery.json");
export const MAINTENANCE_PREFIX = "worker-maintenance-";

export function workerMaintenanceClaim(dataDir: string): (() => void) | null {
  const profile = dirname(dataDir);
  const moving = () => isProfileRetired(profile) || moveLockHeld(moveLockPathFor(profile));
  if (moving()) return null;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const release = claimAdmission(dataDir, MAINTENANCE_PREFIX);
  if (release && moving()) {
    release();
    return null;
  }
  return release;
}

export function workerMaintenanceActive(dataDir: string): boolean {
  if (!existsSync(dataDir)) return false;
  return admissionTickets(dataDir, MAINTENANCE_PREFIX).length > 0;
}

export function workerRecoveryPending(dataDir: string): boolean {
  return existsSync(workerRecoveryPath(dataDir));
}
