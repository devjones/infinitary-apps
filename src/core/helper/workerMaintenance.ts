import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { writePrivate } from "../devices/identity";
import { moveLockHeld, moveLockPathFor } from "../storage/moveLock";
import { isProfileRetired } from "../storage/retiredProfile";
import { holderAlive } from "./lock";

export const workerRecoveryPath = (dataDir: string) => join(dataDir, "worker-recovery.json");
const CLAIM_FILE = /^worker-maintenance-(\d+)-[a-f\d-]{36}\.lock$/;

function competitors(dataDir: string, own?: string) {
  return readdirSync(dataDir).flatMap((name) => {
    if (name === own) return [];
    const matched = CLAIM_FILE.exec(name);
    if (!matched) return [];
    const path = join(dataDir, name);
    if (!holderAlive(path, Number(matched[1]))) {
      // An immutable per-attempt name can never become a new owner's lock.
      rmSync(path, { force: true });
      return [];
    }
    try {
      const ticket = Number(readFileSync(path, "utf8"));
      return [{ name, ticket: Number.isSafeInteger(ticket) && ticket > 0 ? ticket : 0 }];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  });
}

export function workerMaintenanceClaim(dataDir: string): (() => void) | null {
  const profile = dirname(dataDir);
  const moving = () => isProfileRetired(profile) || moveLockHeld(moveLockPathFor(profile));
  if (moving()) return null;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const own = `worker-maintenance-${process.pid}-${randomUUID()}.lock`;
  const path = join(dataDir, own);
  const release = () => rmSync(path, { force: true });
  // Publish "choosing" before reading numbers. A contender that overlaps
  // selection either sees this state and backs off or sees our final number.
  writePrivate(path, "0\n");
  let held = false;
  try {
    const ticket = Math.max(0, ...competitors(dataDir, own).map(({ ticket }) => ticket)) + 1;
    if (!Number.isSafeInteger(ticket)) return null;
    writePrivate(path, `${ticket}\n`);
    if (
      competitors(dataDir, own).some(
        (other) => other.ticket < ticket || (other.ticket === ticket && other.name < own),
      )
    )
      return null;
    if (moving()) return null;
    held = true;
    return release;
  } finally {
    if (!held) release();
  }
}

export function workerMaintenanceActive(dataDir: string): boolean {
  if (!existsSync(dataDir)) return false;
  return competitors(dataDir).length > 0;
}

export function workerRecoveryPending(dataDir: string): boolean {
  return existsSync(workerRecoveryPath(dataDir));
}
