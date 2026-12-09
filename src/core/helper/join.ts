import { createHash } from "node:crypto";
import {
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { NetworkInterfaceInfo } from "node:os";
import { basename, join } from "node:path";
import type { DeviceUser, FoundTools } from "@shared/connection";
import {
  type DeviceGrant,
  deviceRunsWork,
  type PairingLink,
  parsePairingLink,
  splitDialAddress,
} from "@shared/devices";
import * as m from "@shared/i18n/messages.generated";
import { REMOTE_ACCESS_DISABLED_REASON } from "@shared/managedPolicy";
import type { WebSocket } from "ws";
import { isLoopback, isThisMachine, LOOPBACK_ADDRESS } from "../connection/addresses";
import {
  claimLink,
  type DialOptions,
  dialHome,
  findHomeAgain,
  HomeKeyMismatchError,
  PairRefusedError,
  probeHome,
} from "../devices/dial";
import { LINUX_APP_FILE } from "../devices/farSystems";
import { HomeLink } from "../devices/homeLink";
import { type Joined, JoinedHome } from "../devices/joinedHome";
import {
  BackgroundRestoreError,
  clearWorkerRecovery,
  keepWorkerRecovery,
  NEXT_LOGIN_APP_NAME,
  readInstalled,
  readInstalledStrict,
  stageWorkerRecovery,
  type WorkerRecoveryFiles,
  workerRecoveryPending,
  writeInstalled,
} from "./background";
import type { CleanUpResult } from "./cleanUp";
import { adoptWindowGrant } from "./fromWindow";
import { homePlace } from "./homePlace";
import {
  FolderBusyError,
  holderAlive,
  lockFolder,
  STOPPED_RUN_WAIT_MS,
  takeFolderWithin,
} from "./lock";
import { homeDialOptions } from "./route";
import type { Launcher } from "./serviceLifecycle";
import { trialInProgress } from "./updateTrial";
import {
  afterInstall,
  type HomePlace,
  helperWords,
  homeLabel,
  INSTALLED_STAYS,
  type InBackground,
} from "./words";
import { workerMaintenanceClaim } from "./workerMaintenance";

/**
 * Joining a home as a computer that runs work (docs/helper.md): read the
 * link, check that the Mac it names answers with its key, ask the person,
 * and only on their yes use the link, as this Mac's name and the macOS user
 * this runs as, saying what it found here. The grant is kept in the data
 * folder through `JoinedHome`, its one writer, private to this user. Once
 * joined, it sets itself up to run in the background (`./background.ts`).
 *
 * A command run on another Mac asks its question before it gets Firstmate
 * from the home, then starts that copy with `fetched`: the person agreed
 * already, so it is not asked again, and the copy is kept in the data folder
 * for the background to start.
 *
 * A link from the home this user already runs work for finds that home
 * where the link says it is now (docs/helper.md, "Finding the home again"):
 * the same computer on its list, with everything kept here. When that home
 * removed it while it was out of reach, the removal goes first, as it would
 * have, and the link then joins it anew. A link from another home, while
 * the one it runs work for does not answer, asks to leave that one first
 * (`leaveFor`).
 */

export type HelperIO = {
  say: (lines: readonly string[]) => void;
  /** Shows the question's lines and the prompt, and answers what was typed ("" for none). */
  ask: (lines: readonly string[], prompt: string) => Promise<string>;
};

export type JoinOptions = {
  /** The link, as the person pasted it. */
  text: string;
  /** This computer's system, which the question's words follow; a Mac's unless named. */
  platform?: string;
  dataDir: string;
  io: HelperIO;
  /** This Mac's own name, and the macOS user this runs as. */
  device: { name: string; user: DeviceUser };
  interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  timeoutMs?: number;
  now?: () => number;
  /** The contract version it speaks to the home; this build's own unless a test stands in another. */
  protocolVersion?: string;
  /**
   * The copy of Firstmate a command got from the home, which the person
   * agreed to before it was fetched: the bundle, kept in the data folder's
   * `app/` once the link is used.
   */
  fetched?: { app: string };
  /**
   * The command for another computer asked the person before it installed
   * the Ubuntu package this runs from (docs/devices.md, "Joining by a
   * command"), or the home's captain did before the home installed it over
   * Remote Login ("The Ubuntu package"), so it is not asked again.
   */
  agreed?: boolean;
  /** What it has here: git and Claude Code (`findTools`), unless a test stands in its own. */
  found?: () => Promise<FoundTools>;
  /**
   * Sets it up to run in the background as this user, from the program
   * that starts this app; nothing when absent, as in a test that runs it
   * itself.
   */
  background?: (setUp: { launcher: Launcher | null; app: string | null }) => Promise<InBackground>;
  backgroundWhileHeld?: (
    setUp: Parameters<NonNullable<JoinOptions["background"]>>[0],
    recoveryFiles?: WorkerRecoveryFiles,
  ) => Promise<InBackground>;
  /**
   * Stops the run the background started, so the folder is free to find the
   * home again, and answers how to load it again as it was; null when
   * nothing runs in the background. Nothing is stopped when absent.
   */
  recoverBackground?: () => Promise<boolean>;
  pauseBackground?: () => Promise<(() => Promise<void | boolean>) | null | false>;
  /** How long to wait for a stopped run to let the folder go. */
  lockWaitMs?: number;
  /**
   * Where the link's dials go: the private socket the home's SSH session
   * forwards here while it sets this computer up (docs/helper.md, "Started
   * by the home"); by default the link's own address. A link that reaches
   * its home only through that connection dials nothing without one.
   */
  dial?: DialOptions;
  /**
   * The captain of the home that started this over Remote Login agreed to
   * leave a home this user runs work for, should it not answer
   * (docs/helper.md, "Leaving a home that is gone"): nobody here is asked.
   */
  leave?: boolean;
  /**
   * Removes what Firstmate set up here (`cleanUp`), once a home that removed
   * this computer while it was out of reach says so; nothing is removed when
   * absent.
   */
  cleanUp?: (holdsMaintenance?: boolean) => Promise<CleanUpResult>;
};

/**
 * How the join went: joined, with the home's name and whether it runs in
 * the background now - `again` when it found the home it already ran work
 * for, and `left`, how many working copies and leftovers it kept, when it
 * left another home first - or refused, with the reason (`not-a-link`, `kind`, `busy`, `joined`,
 * `unreachable`, `not-that-mac`, `declined`, `not-kept`, or the home's own
 * refusal, such as `used` or `same-user`).
 */
export type JoinOutcome =
  | {
      ok: true;
      grant: DeviceGrant;
      name: string | null;
      background: InBackground;
      again: boolean;
      left?: { kept: number; unremoved: number };
    }
  | { ok: false; reason: string };

type Refused = { ok: false; reason: string };

/**
 * What using the link left, under the folder's lock: the grant, the home's
 * name, the copy kept, and whether it found the home it already ran work for.
 */
type Used = {
  ok: true;
  grant: DeviceGrant;
  name: string | null;
  kept: string | null;
  again: boolean;
};

/**
 * Where a grant dials its home (docs/helper.md, "Finding the home again"): a
 * grant naming one of this Mac's own network addresses dials loopback at the
 * same port, where the home listens too and which no network change moves.
 * Such a grant was kept before the command for another user here named
 * loopback, or by a user here added at its address. A grant naming another
 * Mac, a name, or loopback already dials where it did.
 */
export function homeDialAddress(
  at: string,
  interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>,
): string {
  const address = splitDialAddress(at);
  if (!address || isLoopback(address.host) || !isThisMachine(address.host, interfaces?.()))
    return at;
  return `${LOOPBACK_ADDRESS}:${address.port}`;
}

export async function joinHome(options: JoinOptions): Promise<JoinOutcome> {
  if (!options.agreed) return joinWith(options);
  // After the command installed the package this runs from, a stop leaves it installed.
  const outcome = await joinWith({ ...options, io: installedIO(options.io) });
  if (!outcome.ok) options.io.say([INSTALLED_STAYS]);
  return outcome;
}

async function joinWith(options: JoinOptions): Promise<JoinOutcome> {
  const { io, dataDir } = options;
  const refuse = refuser(io);
  if (options.dial?.signal?.aborted) return restricted(io);
  let link: PairingLink;
  try {
    link = parsePairingLink(options.text);
  } catch {
    return refuse("not-a-link", helperWords.notALink);
  }
  if (!deviceRunsWork(link.kind)) return refuse("kind", helperWords.viewLink);
  const place = homePlace(link, options.interfaces);
  if (workerRecoveryPending(dataDir) && !(await options.recoverBackground?.()))
    return refuse("busy", helperWords.busy);
  if (options.dial?.signal?.aborted) return restricted(io);
  const joinedHome = new JoinedHome(dataDir, () => {});
  const already = joinedHome.read();
  if (already?.grant.homeKey === link.key) return findAgain(options, link, place);
  if (already) return leaveFor(options, link, place, already);
  // The window here joined that home as this Mac, and its work never kept
  // the grant: the work takes the window's, and finds the home again with it.
  const maintenance = workerMaintenanceClaim(dataDir);
  if (!maintenance) return refuse("busy", helperWords.busy);
  try {
    if (trialInProgress(dataDir, true)) return refuse("busy", helperWords.busy);
    if (adoptWindowGrant(dataDir, link.key)) return findAgain(options, link, place);

    let release: () => void;
    try {
      release = lockFolder(dataDir);
    } catch (error) {
      if (error instanceof FolderBusyError) return refuse("busy", helperWords.busy);
      throw error;
    }
    let used: Used;
    try {
      // Read again under the lock: a join may have finished between.
      const raced = joinedHome.read();
      if (raced) return alreadyJoined(io, raced, options.interfaces);
      const outcome = await joinWithLink(options, link, place, { probed: false, asked: false });
      if (!outcome.ok) return outcome;
      used = outcome;
    } finally {
      release();
    }
    // Out of the folder's lock, so the run the background starts can take it.
    const background = await inBackground(options, used.kept, undefined, true);
    io.say(
      helperWords.joined(
        place,
        used.name,
        options.device.user.name,
        background,
        used.grant.kind === "mac",
        link.can,
      ),
    );
    return { ok: true, grant: used.grant, name: used.name, background, again: false };
  } finally {
    maintenance();
  }
}

/**
 * A link from the home this user already runs work for: that home is
 * looked for where the link says it is now, then the background's run is
 * stopped so the folder is free, and the link is used with the key this
 * computer was paired with. The same computer stays on the home's list and
 * every project and sign-in here stays; a copy of Firstmate the command got
 * is kept in place of the one kept here, and the background starts again.
 * Refused, nothing changed and the run starts again as it was.
 */
async function findAgain(
  options: JoinOptions,
  link: PairingLink,
  place: HomePlace,
): Promise<JoinOutcome> {
  const { io, dataDir } = options;
  const refuse = refuser(io);
  // That home must answer where the link says before anything here stops.
  try {
    await probeHome(link, link.key, linkDial(options));
  } catch (error) {
    if (options.dial?.signal?.aborted) return restricted(io);
    return error instanceof HomeKeyMismatchError
      ? refuse("not-that-mac", helperWords.notThatMac(place))
      : refuse("unreachable", helperWords.unreachable(place));
  }
  const maintenance = workerMaintenanceClaim(dataDir);
  if (!maintenance) return refuse("busy", helperWords.busy);
  try {
    if (trialInProgress(dataDir, true)) return refuse("busy", helperWords.busy);
    let resume = (await options.pauseBackground?.()) ?? null;
    if (resume === false)
      return options.dial?.signal?.aborted ? restricted(io) : refuse("busy", helperWords.busy);
    const release = await takeFolderWithin(
      dataDir,
      resume ? (options.lockWaitMs ?? STOPPED_RUN_WAIT_MS) : 0,
      options.dial?.signal,
    );
    if (!release) {
      await resume?.();
      if (options.dial?.signal?.aborted) return restricted(io);
      return refuse("busy", helperWords.busy);
    }
    const joinedHome = new JoinedHome(dataDir, () => {});
    let outcome: Used | Refused;
    try {
      outcome = await findWithLink(options, link, place, joinedHome, () => {
        // A removal takes the background away with the rest.
        resume = null;
      });
    } finally {
      release();
    }
    if (!outcome.ok) {
      await resume?.();
      return outcome;
    }
    const { again } = outcome;
    const copy = again ? stageFetchedAgain(options, dataDir) : { kept: outcome.kept };
    let mayResume = false;
    const background = copy.failed
      ? "failed"
      : await inBackground(
          options,
          copy.kept,
          (outcome, error) => {
            if (outcome === "stop-unconfirmed" || outcome === "restore-failed") {
              if (copy.saveRecovery) copy.saveRecovery(error);
              else if (error?.restore)
                keepWorkerRecovery(dataDir, {
                  definition: error.restore,
                  previous: null,
                  pairs: [],
                  remove: null,
                });
              return;
            }
            const committed = outcome === "kept" && readInstalled(dataDir).app === copy.kept;
            copy.settle?.(committed);
            mayResume = outcome === "cancelled" || (again && !committed);
          },
          true,
          copy.recoveryFiles,
        );
    if (copy.failed || mayResume) {
      const pending = workerRecoveryPending(dataDir);
      const resumed = !copy.recoveryFiles || pending ? await resume?.() : true;
      if (pending && resumed !== false) {
        clearWorkerRecovery(dataDir);
        if (copy.recoveryFiles?.previous)
          rmSync(copy.recoveryFiles.previous, { recursive: true, force: true });
      }
    }
    if (options.dial?.signal?.aborted) return restricted(io);
    const user = options.device.user.name;
    io.say(
      again
        ? helperWords.foundAgain(place, outcome.name, user, background)
        : helperWords.joined(
            place,
            outcome.name,
            user,
            background,
            outcome.grant.kind === "mac",
            link.can,
          ),
    );
    return { ok: true, grant: outcome.grant, name: outcome.name, background, again };
  } finally {
    maintenance();
  }
}

/**
 * Under the folder's lock: the link used with the key this computer was
 * paired with. The grant then dials the link's address. A home that no
 * longer lists this computer removed it while it was out of reach: it goes
 * as a removal would, then the link joins it anew.
 */
async function findWithLink(
  options: JoinOptions,
  link: PairingLink,
  place: HomePlace,
  joinedHome: JoinedHome,
  removed: () => void,
): Promise<Used | Refused> {
  const { io } = options;
  if (options.dial?.signal?.aborted) return restricted(io);
  // Read again under the lock: a removal may have finished between.
  const joined = joinedHome.read();
  if (!joined || joined.grant.homeKey !== link.key) return refuser(io)("busy", helperWords.busy);
  let grant: DeviceGrant;
  try {
    grant = await findHomeAgain(
      options.text,
      joined.grant,
      await deviceOf(options),
      linkDial(options),
    );
  } catch (error) {
    if (!(error instanceof PairRefusedError) || error.refused !== "removed")
      return linkRefused(io, error, place);
    // Noted as not finished until the removal says what it could not remove.
    joinedHome.leave(
      {
        name: homeLabel(homePlace(joined.grant, options.interfaces), joined.name),
        reason: "removed",
        at: (options.now ?? Date.now)(),
      },
      options.cleanUp ? [] : undefined,
    );
    removed();
    const cleaned = await options.cleanUp?.(true);
    io.say([
      ...helperWords.removedEarlier(place, joined.name),
      // Joining anew clears the note, so nothing tries again on its own.
      ...(cleaned
        ? helperWords.cleanedUp(cleaned.kept, cleaned.unreadable, cleaned.unremoved, {
            triesAgain: false,
            ...(cleaned.claude ? { claude: cleaned.claude } : {}),
          })
        : []),
    ]);
    return joinWithLink(options, link, place, { probed: true, asked: false });
  }
  if (options.dial?.signal?.aborted) return restricted(io);
  joinedHome.dialAt(grant.at, grant.via);
  const heard = await hearHome(grant, joinHearing(options));
  if (options.dial?.signal?.aborted) return restricted(io);
  return {
    ok: true,
    grant: keepHeard(joinedHome, grant, heard),
    name: heard?.name ?? joined.name,
    kept: null,
    again: true,
  };
}

/**
 * A link from another home while this user runs work for one
 * (docs/helper.md, "Leaving a home that is gone"). While the home it runs
 * work for answers, it stays: that home brings its unmerged work home when
 * its captain removes it. Once that home does not answer and the new one
 * does, the person is asked, and only on their yes it leaves the old home as
 * a removal would - its run stopped, what Firstmate set up for it removed,
 * work that never merged kept - then the link joins the new home with the
 * same yes. Declined, nothing changed and the run goes on as it was.
 */
async function leaveFor(
  options: JoinOptions,
  link: PairingLink,
  place: HomePlace,
  already: Joined,
): Promise<JoinOutcome> {
  const { io, dataDir } = options;
  const refuse = refuser(io);
  try {
    // Where that home answers now: its address, or the route its SSH keeps here.
    await probeHome(already.grant, already.grant.homeKey, {
      timeoutMs: options.timeoutMs,
      ...homeDialOptions(dataDir, already.grant, options.now),
      ...(options.dial?.signal ? { signal: options.dial.signal } : {}),
    });
    if (options.dial?.signal?.aborted) return restricted(io);
    return alreadyJoined(io, already, options.interfaces);
  } catch {
    if (options.dial?.signal?.aborted) return restricted(io);
    // Out of reach, or something else answers there: the person decides.
  }
  try {
    await probeHome(link, link.key, linkDial(options));
  } catch (error) {
    if (options.dial?.signal?.aborted) return restricted(io);
    return error instanceof HomeKeyMismatchError
      ? refuse("not-that-mac", helperWords.notThatMac(place))
      : refuse("unreachable", helperWords.unreachable(place));
  }
  const from = formerHome(already, place, options.interfaces);
  // One yes leaves the old home and joins the new one; a command that
  // fetched this copy asked only about joining, and the home that started
  // it over Remote Login asked its own captain.
  const answer = options.leave
    ? "yes"
    : await io.ask(
        [
          ...helperWords.askLeave(from),
          ...(options.fetched || options.agreed
            ? []
            : helperWords.ask(place, options.device.user.name, options.platform, link.can)),
        ],
        helperWords.prompt,
      );
  if (options.dial?.signal?.aborted) return restricted(io);
  if (answer.trim().toLowerCase() !== "yes") return refuse("joined", helperWords.declined);

  const maintenance = workerMaintenanceClaim(dataDir);
  if (!maintenance) return refuse("busy", helperWords.busy);
  try {
    if (trialInProgress(dataDir, true)) return refuse("busy", helperWords.busy);
    let resume = (await options.pauseBackground?.()) ?? null;
    if (resume === false)
      return options.dial?.signal?.aborted ? restricted(io) : refuse("busy", helperWords.busy);
    const release = await takeFolderWithin(
      dataDir,
      resume ? (options.lockWaitMs ?? STOPPED_RUN_WAIT_MS) : 0,
      options.dial?.signal,
    );
    if (!release) {
      await resume?.();
      if (options.dial?.signal?.aborted) return restricted(io);
      return refuse("busy", helperWords.busy);
    }
    const joinedHome = new JoinedHome(dataDir, () => {});
    let outcome: Used | Refused;
    let left = { kept: 0, unremoved: 0 };
    try {
      // Read again under the lock: a join or removal may have finished between.
      const joined = joinedHome.read();
      if (options.dial?.signal?.aborted) {
        outcome = restricted(io);
      } else if (joined?.grant.homeKey !== already.grant.homeKey) {
        outcome = refuse("busy", helperWords.busy);
      } else {
        // Noted as not finished until the removal says what it could not remove.
        joinedHome.leave(
          { name: from, reason: "left", at: (options.now ?? Date.now)() },
          options.cleanUp ? [] : undefined,
        );
        // A removal takes the background away with the rest.
        resume = null;
        const cleaned = await options.cleanUp?.(true);
        left = { kept: cleaned?.kept.length ?? 0, unremoved: cleaned?.unremoved?.length ?? 0 };
        io.say([
          ...helperWords.leftHome(from),
          // Joining anew clears the note, so nothing tries again on its own.
          ...(cleaned
            ? helperWords.cleanedUp(cleaned.kept, cleaned.unreadable, cleaned.unremoved, {
                triesAgain: false,
                ...(cleaned.claude ? { claude: cleaned.claude } : {}),
              })
            : []),
        ]);
        outcome = await joinWithLink(options, link, place, { probed: true, asked: true });
      }
    } finally {
      release();
    }
    if (!outcome.ok) {
      await resume?.();
      return outcome;
    }
    const background = await inBackground(options, outcome.kept, undefined, true);
    io.say(
      helperWords.joined(
        place,
        outcome.name,
        options.device.user.name,
        background,
        outcome.grant.kind === "mac",
      ),
    );
    return { ok: true, grant: outcome.grant, name: outcome.name, background, again: false, left };
  } finally {
    maintenance();
  }
}

/**
 * The home this user runs work for, as its question names it: by its own
 * name, or as an earlier Firstmate when the new link comes from the same
 * place, as it does from a Firstmate installed there again.
 */
function formerHome(
  already: Joined,
  place: HomePlace,
  interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>,
): string {
  const was = homePlace(already.grant, interfaces);
  if (was.thisMac && place.thisMac) return helperWords.earlierHome(was);
  if (was.host === place.host) return helperWords.earlierHome({ ...was, thisMac: false });
  return homeLabel(was, already.name);
}

/**
 * Under the folder's lock, with nothing joined: checks the home answers
 * (unless `probed`), asks the person (unless a command fetched this copy, or
 * the person said yes already, `asked`),
 * keeps the copy it fetched, uses the link, keeps the grant and hears the
 * home's name once.
 */
async function joinWithLink(
  options: JoinOptions,
  link: PairingLink,
  place: HomePlace,
  { probed, asked }: { probed: boolean; asked: boolean },
): Promise<Used | Refused> {
  const { io, dataDir } = options;
  const refuse = refuser(io);
  // The Mac the link names must answer with its own key before the person
  // is asked anything; nothing is sent to it yet.
  if (!probed) {
    try {
      await probeHome(link, link.key, linkDial(options));
    } catch (error) {
      if (options.dial?.signal?.aborted) return restricted(io);
      return error instanceof HomeKeyMismatchError
        ? refuse("not-that-mac", helperWords.notThatMac(place))
        : refuse("unreachable", helperWords.unreachable(place));
    }
  }

  if (!options.fetched && !options.agreed && !asked) {
    const answer = await io.ask(
      helperWords.ask(place, options.device.user.name, options.platform, link.can),
      helperWords.prompt,
    );
    if (options.dial?.signal?.aborted) return restricted(io);
    if (answer.trim().toLowerCase() !== "yes") return refuse("declined", helperWords.declined);
  }

  // The copy a command fetched is kept before the link is used, so a Mac
  // that joined always has the Firstmate it runs.
  let kept: string | null = null;
  let publication: string | undefined;
  if (options.fetched) {
    try {
      kept = keepApp(options.fetched.app, dataDir, {
        publication: {
          kind: "join",
          retain: (path) => {
            publication = path;
          },
        },
      });
    } catch {
      return refuse("not-kept", helperWords.notKept);
    }
  }

  let grant: DeviceGrant;
  try {
    grant = await claimLink(
      options.text,
      { kind: link.kind, ...(await deviceOf(options)) },
      linkDial(options),
    );
  } catch (error) {
    if (publication) settleAppPublication(dataDir, publication, false);
    return linkRefused(io, error, place);
  }
  if (options.dial?.signal?.aborted) {
    if (publication) settleAppPublication(dataDir, publication, false);
    return restricted(io);
  }
  const joinedHome = new JoinedHome(dataDir, () => {});
  const joinedAt = (options.now ?? Date.now)();
  if (publication)
    writeFileSync(join(publication, "enrollment"), publicationEnrollment(grant, joinedAt), {
      flag: "wx",
      mode: 0o600,
    });
  joinedHome.join(grant, joinedAt);
  if (publication) settleAppPublication(dataDir, publication, true);

  // Once, to hear the home say its own name, and where this computer runs,
  // before its background is set up.
  const heard = await hearHome(grant, joinHearing(options));
  if (options.dial?.signal?.aborted) return restricted(io);
  return {
    ok: true,
    grant: keepHeard(joinedHome, grant, heard),
    name: heard?.name ?? null,
    kept,
    again: false,
  };
}

function linkDial(options: JoinOptions): DialOptions {
  return { ...options.dial, timeoutMs: options.timeoutMs };
}

async function deviceOf(options: JoinOptions): Promise<{
  name: string;
  user: DeviceUser;
  found?: FoundTools;
}> {
  const found = options.found ? await options.found().catch(() => undefined) : undefined;
  return { name: options.device.name, user: options.device.user, ...(found ? { found } : {}) };
}

/** Keep the old executable until the service manager commits the replacement. */
function stageFetchedAgain(
  options: JoinOptions,
  dataDir: string,
): {
  kept: string | null;
  failed?: true;
  settle?: (kept: boolean) => void;
  saveRecovery?: (error?: BackgroundRestoreError) => void;
  recoveryFiles?: WorkerRecoveryFiles;
} {
  const installed = readInstalled(dataDir);
  let before = installed.app;
  if (
    !options.fetched ||
    (!options.background && installed.service) ||
    options.dial?.signal?.aborted
  )
    return { kept: before };
  let targetName: string;
  try {
    targetName = selectedAppName(dataDir, options.fetched.app, before);
  } catch {
    return { kept: before, failed: true };
  }
  const target = join(dataDir, "app", targetName);
  let stagedDir: string | undefined;
  let previous: string | undefined;
  const restore = () => {
    if (previous && existsSync(previous)) {
      rmSync(target, { recursive: true, force: true });
      cpSync(previous, target, {
        recursive: true,
        verbatimSymlinks: true,
        preserveTimestamps: true,
      });
    } else if (target !== before) rmSync(target, { recursive: true, force: true });
  };
  let staged = false;
  try {
    reclaimAppStages(dataDir, targetName, before);
    before = readInstalledStrict(dataDir).app;
    checkAppTarget(target, before);
    // The durable backup is complete before the canonical path moves.
    if (before === target && existsSync(before)) {
      stagedDir = mkdtempSync(join(dataDir, ".rejoin-"));
      previous = join(stagedDir, basename(target));
      cpSync(before, previous, {
        recursive: true,
        verbatimSymlinks: true,
        preserveTimestamps: true,
      });
    }
    const recoveryFiles: WorkerRecoveryFiles = {
      previous: stagedDir ?? null,
      pairs: previous ? [{ from: previous, to: target }] : [],
      remove: before === target ? null : target,
    };
    stageWorkerRecovery(dataDir, recoveryFiles);
    staged = true;
    const kept = keepApp(options.fetched.app, dataDir, { replacing: before, targetName });
    return {
      kept,
      recoveryFiles,
      saveRecovery: (error) => {
        keepWorkerRecovery(dataDir, { ...recoveryFiles, definition: error?.restore });
        if (error?.stopped && previous) {
          rmSync(target, { recursive: true, force: true });
          cpSync(previous, target, {
            recursive: true,
            verbatimSymlinks: true,
            preserveTimestamps: true,
          });
        }
      },
      settle: (committed) => {
        if (committed) {
          if (before && before !== kept) rmSync(before, { recursive: true, force: true });
        } else if (workerRecoveryPending(dataDir)) restore();
        if (committed) clearWorkerRecovery(dataDir);
        if (stagedDir && !workerRecoveryPending(dataDir))
          rmSync(stagedDir, { recursive: true, force: true });
      },
    };
  } catch {
    if (staged) restore();
    else if (stagedDir) rmSync(stagedDir, { recursive: true, force: true });
    return { kept: before, failed: true };
  }
}

/** Sets up the kept copy without restoring a previous service whose manager refused. */
async function inBackground(
  options: JoinOptions,
  kept: string | null,
  settle?: (
    outcome: "kept" | "unchanged" | "cancelled" | "restore-failed" | "stop-unconfirmed",
    error?: BackgroundRestoreError,
  ) => void,
  holdsMaintenance = false,
  recoveryFiles?: WorkerRecoveryFiles,
): Promise<InBackground> {
  if (options.dial?.signal?.aborted) {
    settle?.("cancelled");
    return "none";
  }
  const setup = (holdsMaintenance ? options.backgroundWhileHeld : undefined) ?? options.background;
  if (!setup) {
    const installed = readInstalled(options.dataDir);
    if (!installed.service && kept) writeInstalled(options.dataDir, { ...installed, app: kept });
    settle?.("kept");
    return "none";
  }
  let result: InBackground;
  try {
    result = await setup({ launcher: fetchedLauncher(kept), app: kept }, recoveryFiles);
  } catch (error) {
    if (error instanceof BackgroundRestoreError) {
      settle?.(error.stopped ? "restore-failed" : "stop-unconfirmed", error);
      return options.dial?.signal?.aborted ? "none" : "failed";
    }
    if (options.dial?.signal?.aborted) {
      settle?.("cancelled");
      return "none";
    }
    result = "failed";
  }
  const manual =
    (result === "unavailable" || result === "unknown") &&
    !readInstalled(options.dataDir).service &&
    readInstalled(options.dataDir).app === kept;
  settle?.(result === "running" || result === "at-login" || manual ? "kept" : "unchanged");
  if (options.dial?.signal?.aborted) return result;
  // The initial name-only welcome precedes setup. Report its outcome before a
  // command exits without a worker, without making the computer reachable.
  const joined = new JoinedHome(options.dataDir, () => {});
  const grant = joined.read()?.grant;
  if (
    grant &&
    result !== "none" &&
    (options.platform === "linux" || result === "unavailable" || result === "unknown")
  )
    await hearHome(grant, {
      ...joinHearing(options),
      automaticStartup: result === "running" ? "available" : result,
    });
  return result;
}

function restricted(io: HelperIO): Refused {
  return refuser(io)(REMOTE_ACCESS_DISABLED_REASON, [
    `${m.settingsPolicyHeading()} · ${m.settingsPolicyRemote()}: ${m.settingsPolicyRemoteOff()}`,
  ]);
}

function linkRefused(io: HelperIO, error: unknown, place: HomePlace): Refused {
  const refuse = refuser(io);
  if (error instanceof HomeKeyMismatchError)
    return refuse("not-that-mac", helperWords.notThatMac(place));
  if (!(error instanceof PairRefusedError))
    return refuse("unreachable", helperWords.unreachable(place));
  switch (error.refused) {
    case "used":
      return refuse("used", helperWords.used(place));
    case "expired":
      return refuse("expired", helperWords.expired(place));
    case "unknown":
      return refuse("unknown", helperWords.closedLink(place));
    case "same-user":
      return refuse("same-user", helperWords.sameUser);
    default:
      return refuse(error.refused, helperWords.refused(place));
  }
}

function alreadyJoined(
  io: HelperIO,
  already: Joined,
  interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>,
): Refused {
  return refuser(io)(
    "joined",
    helperWords.alreadyJoined(homeLabel(homePlace(already.grant, interfaces), already.name)),
  );
}

function installedIO(io: HelperIO): HelperIO {
  return {
    say: (lines) => io.say(afterInstall(lines)),
    ask: (lines, prompt) => io.ask(afterInstall(lines), prompt),
  };
}

function refuser(io: HelperIO) {
  return (reason: string, lines: readonly string[]): Refused => {
    io.say(lines);
    return { ok: false, reason };
  };
}

/** Refuse an occupied name unless it still belongs to the enrolled installation. */
export function selectedAppName(
  dataDir: string,
  fetched: string,
  installed: string | null,
): string {
  const name = basename(fetched);
  if (!installed || name !== LINUX_APP_FILE || !NEXT_LOGIN_APP_NAME.test(basename(installed)))
    return name;
  if (
    installed === join(dataDir, "app", basename(installed)) &&
    readInstalledStrict(dataDir).app === installed &&
    lstatSync(join(dataDir, "app"), { throwIfNoEntry: false })?.isDirectory() &&
    lstatSync(installed, { throwIfNoEntry: false })?.isFile()
  )
    return basename(installed);
  throw new Error("The selected AppImage is not a kept copy in this work folder.");
}

export function checkAppTarget(target: string, replacing: string | null): void {
  if (target !== replacing && lstatSync(target, { throwIfNoEntry: false }))
    throw new Error("The update target exists.");
}

function appFileIdentity(file: string): string | undefined {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat && !stat.isSymbolicLink()) return `${stat.dev}:${stat.ino}`;
}

function publicationEnrollment(grant: DeviceGrant, joinedAt: number): string {
  return createHash("sha256")
    .update(JSON.stringify([grant.homeKey, grant.deviceId, joinedAt]))
    .digest("hex");
}

function readStageFile(stage: string, file: string): string | undefined {
  try {
    return readFileSync(join(stage, file), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function settleAppPublication(dataDir: string, stage: string, committed: boolean): void {
  const name = readFileSync(join(stage, "target"), "utf8");
  const publication = readStageFile(stage, "publication");
  if (basename(name) !== name || !/\.(?:app|AppImage)$/.test(name) || !publication)
    throw new Error("Invalid app publication record.");
  const target = join(dataDir, "app", name);
  const [kind, identity] = publication.split(" ");
  if ((kind !== "join" && kind !== "rename") || !identity || !/^\d+:\d+$/.test(identity))
    throw new Error("Invalid app publication identity.");
  if (appFileIdentity(target) === identity) {
    const installed = readInstalledStrict(dataDir);
    if (kind === "join" && committed && !installed.app && !installed.service)
      writeInstalled(dataDir, { ...installed, app: target });
    if (!committed && installed.app !== target) rmSync(target, { recursive: true, force: true });
  }
  rmSync(stage, { recursive: true, force: true });
}

export function reclaimAppStages(dataDir: string, name: string, replacing: string | null): void {
  const dir = join(dataDir, "app");
  if (!existsSync(dir)) return;
  const target = join(dir, name);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const pid = /^\.keep-app-(\d+)-[A-Za-z0-9]{6}$/.exec(entry.name)?.[1];
    if (!pid || !entry.isDirectory()) continue;
    const abandoned = join(dir, entry.name);
    if (holderAlive(abandoned, Number(pid))) continue;
    let owner: string;
    try {
      owner = readFileSync(join(abandoned, "target"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (owner !== name) continue;
    const publication = readStageFile(abandoned, "publication");
    if (publication) {
      const joined = publication.startsWith("join ")
        ? new JoinedHome(dataDir, () => {}).readStrict()
        : null;
      const enrollment = readStageFile(abandoned, "enrollment");
      settleAppPublication(
        dataDir,
        abandoned,
        Boolean(joined && enrollment === publicationEnrollment(joined.grant, joined.joinedAt)),
      );
      continue;
    }
    const previous = join(abandoned, "previous");
    if (lstatSync(previous, { throwIfNoEntry: false })) {
      if (target !== replacing) continue;
      if (!lstatSync(target, { throwIfNoEntry: false })) renameSync(previous, target);
    }
    rmSync(abandoned, { recursive: true, force: true });
  }
}

/**
 * Keeps the copy of Firstmate a command fetched in the data folder's
 * `app/` - a Mac's bundle, or a Linux AppImage file - cloned where the disk
 * can (APFS), replacing only the caller's enrolled copy. An interrupted
 * attempt can leave its old directory beside the destination until retry.
 */
export function keepApp(
  bundle: string,
  dataDir: string,
  options: {
    beforePublish?: (identity: string) => void;
    replacing?: string | null;
    targetName?: string;
    publication?: { kind: "join" | "rename"; retain: (stage: string) => void };
  } = {},
): string {
  const dir = join(dataDir, "app");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = basename(options.targetName ?? bundle);
  const target = join(dir, name);
  const replacing = options.replacing ?? null;
  reclaimAppStages(dataDir, name, replacing);
  checkAppTarget(target, replacing);
  const stage = mkdtempSync(join(dir, `.keep-app-${process.pid}-`));
  const next = join(stage, "next");
  const previous = join(stage, "previous");
  let displaced = false;
  let published = false;
  try {
    writeFileSync(join(stage, "target"), name, { flag: "wx", mode: 0o600 });
    cpSync(bundle, next, {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      mode: constants.COPYFILE_FICLONE,
    });
    checkAppTarget(target, replacing);
    if (lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) {
      renameSync(target, previous);
      displaced = true;
    }
    if (options.publication || options.beforePublish) {
      const identity = appFileIdentity(next);
      if (!identity) throw new Error("App publication requires an owned file.");
      if (options.publication)
        writeFileSync(join(stage, "publication"), `${options.publication.kind} ${identity}`, {
          flag: "wx",
          mode: 0o600,
        });
      options.beforePublish?.(identity);
    }
    renameSync(next, target);
    displaced = false;
    published = Boolean(options.publication);
    options.publication?.retain(stage);
    return target;
  } catch (error) {
    if (displaced && !lstatSync(target, { throwIfNoEntry: false })) {
      renameSync(previous, target);
      displaced = false;
    }
    throw error;
  } finally {
    if (!displaced && !published) rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * The kept copy's own program, which the background starts; null to start
 * this one. A Linux AppImage is its own program.
 */
export function fetchedLauncher(kept: string | null): Launcher | null {
  if (!kept) return null;
  if (kept.endsWith(".AppImage")) return { executable: kept, args: [] };
  return { executable: join(kept, "Contents", "MacOS", basename(kept, ".app")), args: [] };
}

/**
 * What the home's welcome says to a computer that runs work: its own name,
 * and whether this computer runs on the home's own Mac; null for what it
 * did not say.
 */
export type HomeHeard = { name: string | null; onHomeMac: boolean | null };

export type Hearing = {
  signal?: AbortSignal;
  dial: (grant: DeviceGrant) => Promise<WebSocket>;
  protocolVersion?: string;
  timeoutMs?: number;
  automaticStartup?: import("@shared/devices").AutomaticStartup;
};

function joinHearing(options: JoinOptions): Hearing {
  return {
    dial: (dialed) => dialHome(dialed, linkDial(options)),
    ...(options.dial?.signal ? { signal: options.dial.signal } : {}),
    ...(options.protocolVersion ? { protocolVersion: options.protocolVersion } : {}),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  };
}

/**
 * Dials the home once with `grant`, only to hear its welcome, and answers
 * what it said; null when it did not answer. Its hello says so, and the home
 * counts the dial as nothing of the work here in reach.
 */
export async function hearHome(grant: DeviceGrant, hearing: Hearing): Promise<HomeHeard | null> {
  return new Promise((resolve) => {
    let settled = false;
    const abort = () => resolve(null);
    if (hearing.signal?.aborted) return resolve(null);
    hearing.signal?.addEventListener("abort", abort, { once: true });
    const link = new HomeLink({
      grant,
      as: "work",
      dial: hearing.dial,
      ...(hearing.protocolVersion ? { protocolVersion: hearing.protocolVersion } : {}),
      onPush: () => {},
      ...(hearing.timeoutMs === undefined ? {} : { welcomeTimeoutMs: hearing.timeoutMs }),
      nameOnly: true,
      ...(hearing.automaticStartup ? { automaticStartup: hearing.automaticStartup } : {}),
      onState: (state) => {
        if (settled || state.contact === "reaching") return;
        settled = true;
        hearing.signal?.removeEventListener("abort", abort);
        link.close();
        resolve(
          state.contact === "in-reach" ? { name: state.name, onHomeMac: state.onHomeMac } : null,
        );
      },
    });
    link.start(hearing.signal);
  });
}

/**
 * Keeps what the home's welcome said - its name, and where this computer
 * runs - and answers `grant` as kept.
 */
export function keepHeard(
  joinedHome: JoinedHome,
  grant: DeviceGrant,
  heard: HomeHeard | null,
): DeviceGrant {
  // One write for both: Windows refuses a second while anything holds the record open.
  joinedHome.heard({
    ...(heard?.name ? { name: heard.name } : {}),
    ...(heard?.onHomeMac == null ? {} : { onHomeMac: heard.onHomeMac }),
  });
  if (heard?.onHomeMac == null) return grant;
  return { ...grant, onHomeMac: heard.onHomeMac };
}
