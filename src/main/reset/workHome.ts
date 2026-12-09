import { lstatSync } from "node:fs";
import { dialHome } from "@core/devices/dial";
import { HomeLink } from "@core/devices/homeLink";
import { JoinedHome } from "@core/devices/joinedHome";
import {
  type BackgroundContext,
  pauseInstalledWorker,
  readInstalledStrict,
  resumePausedWorker,
  type Service,
} from "@core/helper/background";
import { type CleanUpOptions, cleanUp } from "@core/helper/cleanUp";
import { homePlace } from "@core/helper/homePlace";
import { STOPPED_RUN_WAIT_MS, takeFolderWithin } from "@core/helper/lock";
import { homeDialOptions } from "@core/helper/route";
import { ownsPackageRemovalService, workerRemovalInstall } from "@core/helper/updateTrial";
import { homeLabel } from "@core/helper/words";
import { workerMaintenanceClaim, workerRecoveryPending } from "@core/helper/workerMaintenance";
import type { DeviceGrant } from "@shared/devices";

/** The part of a link to the home a leave uses. */
export type LeavingLink = {
  start(signal?: AbortSignal): void;
  connection(): unknown;
  leave(timeoutMs?: number): Promise<boolean>;
};

export type WorkHomeSeams = {
  /** A link to the home as this computer's work, dialed as the work's own run dials it. */
  link: (grant: DeviceGrant, homeNumber: number) => LeavingLink;
  /** How long the home may take to answer before the work leaves without telling it. */
  reachMs: number;
  /** Waits between looks at whether the link is open. */
  wait: (ms: number) => Promise<void>;
  now: () => number;
};

const REACH_MS = 10_000;
const LOOK_MS = 200;

export const WORK_HOME_SEAMS: Omit<WorkHomeSeams, "link"> = {
  reachMs: REACH_MS,
  wait: (ms) => new Promise((done) => setTimeout(done, ms)),
  now: Date.now,
};

/**
 * A reset leaves the home this computer runs work for (docs/reset.md,
 * "Before it quits"): the home hears Leave, as a device's own Leave sends it,
 * and takes this computer off its list instead of keeping it as out of
 * reach; then the work lets the home go and removes what was set up here
 * for it, as the home's own removal does (`removeFromHome`). The work's
 * working copies sit inside the data folder, so the next start deletes them
 * with it. The maintenance claim spans pause, departure and cleanup.
 * True once no further cleanup needs the work folder
 * here; a home out of reach still lists this computer until it is removed
 * there.
 */
export async function leaveWorkHome(
  input: {
    dataDir: string;
    background: BackgroundContext | null;
    signal?: AbortSignal;
    signOutClaude?: CleanUpOptions["signOutClaude"];
    keepPairing?: Pick<DeviceGrant, "homeKey" | "deviceId">;
  },
  seams: WorkHomeSeams = { ...WORK_HOME_SEAMS, link: workLink(input.dataDir, input.signal) },
): Promise<boolean> {
  const { dataDir, background } = input;
  if (!lstatSync(dataDir, { throwIfNoEntry: false })) return true;
  const maintenance = workerMaintenanceClaim(dataDir);
  if (!maintenance) return false;
  let resume: Service | null = null;
  const joinedHome = new JoinedHome(dataDir, () => {});
  try {
    const joined = joinedHome.readStrict();
    const departed = joinedHome.removalPending();
    const installed = workerRemovalInstall(dataDir, background);
    if (!installed) return false;
    const { service, app } = installed;
    if (!joined && !departed && !service && !app && !workerRecoveryPending(dataDir)) return true;
    if (!ownsPackageRemovalService(dataDir, background, service, !joined)) return false;
    const pause =
      service &&
      background &&
      !departed &&
      (!service.file.endsWith(".service") || lstatSync(service.file, { throwIfNoEntry: false }));
    const disposition = pause ? await pauseInstalledWorker(background, service) : "unchanged";
    if (disposition === "refused") return false;
    const release = await takeFolderWithin(dataDir, STOPPED_RUN_WAIT_MS);
    if (!release) {
      if (pause && disposition === "paused") await resumePausedWorker(background, service);
      return false;
    }
    try {
      if (!ownsPackageRemovalService(dataDir, background, service, !joined)) return false;
      if (joined && !departed) {
        const shared =
          input.keepPairing?.homeKey === joined.grant.homeKey &&
          input.keepPairing.deviceId === joined.grant.deviceId;
        const note = {
          name: homeLabel(homePlace(joined.grant), joined.name),
          reason: "left" as const,
          at: seams.now(),
        };
        if (shared) joinedHome.noteLeft(note, [], undefined, "shared-pairing");
        else {
          if (!input.signal?.aborted) {
            const link = seams.link(joined.grant, joinedHome.homeNumber());
            link.start(input.signal);
            const until = seams.now() + seams.reachMs;
            while (!input.signal?.aborted && !link.connection() && seams.now() < until)
              await seams.wait(LOOK_MS);
            if (!input.signal?.aborted) await link.leave().catch(() => false);
          }
          joinedHome.leave(note, [], undefined, false, "local");
        }
      } else if (departed) joinedHome.keepResetCleanup();
      const { unremoved, claude } = await cleanUp({
        dataDir,
        background,
        holdsMaintenance: true,
        ...(input.signOutClaude ? { signOutClaude: input.signOutClaude, retryClaude: true } : {}),
      });
      if (claude === "later" && disposition === "paused") resume = service;
      return claude !== "later" && !unremoved?.length && !readInstalledStrict(dataDir).service;
    } finally {
      release();
    }
  } finally {
    try {
      if (resume && background) {
        const { service } = readInstalledStrict(dataDir);
        if (
          service?.label === resume.label &&
          service.file === resume.file &&
          ownsPackageRemovalService(dataDir, background, resume)
        )
          await resumePausedWorker(background, resume);
      }
    } finally {
      maintenance();
    }
  }
}

function workLink(dataDir: string, signal?: AbortSignal): WorkHomeSeams["link"] {
  return (grant, homeNumber) =>
    new HomeLink({
      grant,
      as: "work",
      homeNumber,
      // A link that only leaves listens to nothing the home sends.
      onPush: () => {},
      dial: (dialing, reached) =>
        dialHome(dialing, {
          ...homeDialOptions(dataDir, dialing),
          reached,
          ...(signal ? { signal } : {}),
        }),
    });
}
