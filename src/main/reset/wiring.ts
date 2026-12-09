import { hostPlatform } from "@core/platform";
import type { FreshAuthentication } from "@core/secrets/approvals";
import type { ResetAnswer } from "@shared/reset";
import type { CommandStarter } from "../commandStarter";
import { workerKeychain } from "../host/workerKeychain";
import type { Shell } from "../shell";
import type { UserDataChoice } from "../userDataDir";
import type { WorkContext } from "../workContext";
import { couldNotStartYet } from "./couldNotStart";
import { freshAuthenticationFor } from "./freshAuthentication";
import { type ResetAsk, type ResetPlace, resetInApp, restartForReset } from "./inApp";
import { forgetOwnRunEntries } from "./ownEntries";
import { resetWatch } from "./ownReset";
import { clearStartAttempts } from "./startAttempts";
import { resetWithoutFirstMate } from "./withoutFirstMate";

/**
 * Every place a window start reaches Reset Infinitary (docs/reset.md, "Where
 * a reset can start"), sharing one folder and one restart: Infinitary could
 * not start, the screens shown when the folder cannot open, the window's own
 * row, and a computer that controls this one. A run with no window resets
 * as a window does, then ends for good instead of starting again
 * (docs/reset.md, "A first mate with no window").
 */
export function resetsFor(input: {
  dataDir: string;
  mainDir: string;
  choice: UserDataChoice;
  starter: CommandStarter | null;
  work: WorkContext;
  /** A run on a test's or another chosen isolated folder. */
  isolated: boolean;
  /** A window start on this app's own folder, which counts toward Infinitary could not start. */
  countsStarts: boolean;
  /** Starts the app again with these arguments once it quits. */
  relaunch: (args: string[]) => void;
  quit: () => void;
  /** A run with no window: ends it with 0, its own start entries taken away (`forgetOwnRunEntries`). */
  endRun?: () => void;
}) {
  const { endRun } = input;
  const restart = endRun ? async () => endRun() : restartForReset(input);
  const { work } = input;
  const spot: Omit<ResetPlace, "authentication"> = {
    dataDir: input.dataDir,
    inRun: endRun !== undefined,
    choice: input.choice,
    starter: input.starter,
    work: {
      dataDir: work.place.dataDir,
      flavor: work.place.flavor,
      spelling: work.place.folderSpelling,
      serviceManager: work.serviceManager,
      ...(!input.isolated && hostPlatform() === "darwin"
        ? { keychain: workerKeychain(input.mainDir) }
        : {}),
    },
  };
  // Made once the shell's window side is wired; a computer that controls this one asks it too.
  let here: ((ask?: ResetAsk) => Promise<ResetAnswer>) | undefined;
  const watch = resetWatch(input.dataDir);
  return {
    /** Shows Infinitary could not start instead of this start, answering true (./couldNotStart.ts). */
    couldNotStart: (hidden: boolean, window: () => Buffer | undefined): boolean =>
      input.countsStarts &&
      couldNotStartYet({
        hidden,
        restart,
        place: {
          ...spot,
          authentication: freshAuthenticationFor(input.choice, hostPlatform(), window),
        },
      }),
    /** This start got through: the count of starts that did not goes. */
    started: () => {
      if (input.countsStarts) clearStartAttempts(input.dataDir);
    },
    /**
     * Quits at a startup question the person answered Quit (Linux git or
     * sandbox, Windows Git setup): no start failed, so the count goes too.
     */
    personQuit: () => {
      if (input.countsStarts) clearStartAttempts(input.dataDir);
      input.quit();
    },
    /** The reset a screen shown when this folder cannot open offers, with no first mate running. */
    withoutFirstMate: (authentication: FreshAuthentication | undefined) =>
      resetWithoutFirstMate({ ...spot, authentication, questionConfirms: true, restart }),
    /** Whether a reset waits for the next start, other than this program's own under way (./ownReset.ts). */
    resetWaiting: watch.waiting,
    /** A run ending for good: what would start it again goes, the run left going (./ownEntries.ts). */
    forgetRunEntries: () =>
      forgetOwnRunEntries(work.place.flavor, input.dataDir, input.choice.kind === "flavor"),
    /** The window's own row's reset, also asked by a computer that controls this one. */
    inApp: (shell: Shell, authentication: FreshAuthentication | undefined) => {
      here = watch.own(resetInApp({ ...spot, authentication, shell, restart }));
      return here;
    },
    /**
     * A computer that controls this one asked: the answer goes back to it
     * first, as the reset stops the first mate that answers it.
     */
    forController: async (): Promise<void> => {
      const reset = here;
      if (!reset) throw new Error("Infinitary is still starting.");
      await new Promise<void>((resolve, reject) => {
        const committed = async () => {
          resolve();
          // Give the connection its reply before reset can stop the first mate.
          await new Promise<void>((sent) => setImmediate(sent));
        };
        void reset({ kind: "for-controller", committed }).then(
          () => reject(new Error("Infinitary could not commit its reset.")),
          (error: unknown) => {
            reject(error);
            console.warn(`[reset] the reset another computer asked failed: ${String(error)}`);
          },
        );
      });
    },
  };
}
