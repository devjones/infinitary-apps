import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { mkdir, open, rm, rmdir, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { LOCAL_DOOR_FOLDER } from "@shared/connection";
import { PAIRING_LINK_ALSO_MAX } from "@shared/devices";
import {
  HOME_ABANDON_ORDER,
  HOME_ARRIVE_ORDER,
  HOME_DIAL_ORDER,
  HOME_HOLDS_ORDER,
  HOME_LOCK_ORDER,
  HOME_MOVE_MANIFEST,
  HOME_MOVE_MANIFEST_LINES,
  HOME_PACK_ORDER,
  HOME_REACH_ORDER,
  HOME_READY_ORDER,
  HOME_RECEIVE_ORDER,
  type HomeDialAnswer,
  type HomeDialAsk,
  type HomeMoveFacts,
  type HomeMoveManifestHead,
  type HomeMoveOrderChannel,
  type HomeReachAnswer,
  homeMoveIdSchema,
  homeMoveOrders,
  type RecordFile,
} from "@shared/homeMove";
import { readLocalDoor } from "../connection/localDoor";
import { HOME_NUMBER_FILE, readHomeNumber, writeHomeNumber } from "../devices/homeNumber";
import { writePrivate } from "../devices/identity";
import { PairingAdded } from "../devices/pairingAdded";
import { ADDED_ADDRESSES_FILE } from "../devices/pairingRecords";
import { rewriteDatabases } from "../folderMove/rewrite";
import type { SecretCustody } from "../secrets/custody";
import { keepHalf, readStandbyLock, withStandbyLock } from "../standby/lock";
import { canonicalLockKey, makeLock } from "../standby/sealedSecrets";
import { git } from "../workspace/git";
import {
  type ManifestReader,
  PACK_BYTES,
  ReceivedList,
  readManifest,
  receivedBytes,
  splitPack,
  turnTaker,
  unpackBytes,
} from "./packs";
import { hashFile, landingOf, removePlaced, restoreAside, setAsideRecord } from "./record";
import { keepSignInsToAsk } from "./signInAgain";
import { type FreeBytes, freeAt, oneDisk } from "./space";

/**
 * The folder in the work folder where a move's files wait until it arrives,
 * and its arrival is kept after; a removal takes it (`cleanUp`).
 */
export const HOME_ARRIVING_DIR = "home-arriving";
const ARRIVED_FILE = "arrived.json";
/** Written before the destination changes anything of its own, and gone once the arrive finished or was undone. */
const ARRIVING_FILE = "arriving.json";
/** The lock this computer made for the move, which the move's abandon removes: its public half. */
const LOCK_MADE_FILE = "lock-made.json";

function markerPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
const ABANDONED_FILE = "abandoned.json";
/** How many files of one pack are written at once. */
const WRITES_AT_ONCE = 16;
/** What the destination kept whole of the move as it arrived (`ReceivedList`). */
const RECEIVED_FILE = "received.db";
/** What the destination's data folder holds of its own beside the record, set aside with it. */
const ALSO_ASIDE = ["joined", "default-workspace"] as const;
const ADDED_ADDRESS_PATH = `devices/${ADDED_ADDRESSES_FILE}`;

/** How far an arrive went, kept so an arrive cut short, even by a restart, is undone. */
type Arriving = {
  aside: boolean;
  homeNumber: number | null;
  clones: string[];
  /** Set before the first mate is started here: from then on it may run on the placed record. */
  starting?: boolean;
  addresses?: string[];
  addingAddress?: true;
};

export type IncomingHomeMoveOptions = {
  remoteAccessSignal?: () => AbortSignal;
  /** The data folder the first mate's record lands in: the app's own, beside the work folder. */
  homeData: string;
  /**
   * Where each move's files wait until the first mate starts here, and its
   * arrival is kept after: `HOME_ARRIVING_DIR` in the work folder, which
   * stays this computer's own, so nothing is written outside the app's folders.
   */
  arrivingDir: string;
  /** This user's home folder, where a project kept under the old one's lands at the same place. */
  homeDir: string;
  /** Claude's own folder here, where the first mate's Claude conversations land; none without one. */
  claudeDir: string | null;
  appVersion: string | null;
  /** Where a first mate here answers its devices. */
  addresses: () => string[];
  /** Whether this computer can start a first mate in the background. */
  background: boolean;
  /**
   * Listens at `addresses` for the old home's reach check
   * (`home-move-reach`), and stops before an arrive places anything.
   */
  reach: { answer: (signal?: AbortSignal) => Promise<HomeReachAnswer>; close: () => void };
  /**
   * This computer's side of your devices' check of another computer a first
   * mate moves to (`inf:home:dial`, `answerDial`); absent where it cannot dial.
   */
  dial?: (ask: HomeDialAsk, signal?: AbortSignal) => Promise<HomeDialAnswer>;
  /** Reads a disk's free space; `statfsFree` unless a test stands in a disk of known room. */
  free?: FreeBytes;
  /** Starts the first mate here in the background; answers whether it started. */
  startHome: (signal?: AbortSignal) => Promise<boolean>;
  /**
   * This computer's own lock for the first mate's Secrets, the custody a
   * copy's lock lives in (docs/devices.md, "Secrets in a move"); absent, no
   * Secrets cross to it.
   */
  lock?: SecretCustody;
  log: (line: string) => void;
};

/** Whether the data folder keeps Secrets of its own, sealed by this computer's keychain. */
function keepsSecrets(homeData: string): boolean {
  try {
    return readdirSync(join(homeData, "secrets")).length > 0;
  } catch {
    return false;
  }
}

/** As `inf:home:arrive` answers: an arrival is only kept once its first mate started. */
type Arrived = { addresses: string[]; started: true };

/**
 * A computer that runs work taking the first mate in (docs/devices.md,
 * "Moving the first mate"): it says what it has before a move, keeps each
 * piece of the record the old home sends in a folder of the move's own, and
 * at the commit checks every file, puts the record in place as its own data
 * folder's with the next home number, clones each project from its bundle,
 * and starts the first mate in the background. An order asked again after
 * it was answered answers the same.
 */
export class IncomingHomeMove {
  /** Each arrive running now, by move: asked again, it answers the same one. */
  private readonly arriving = new Map<string, Promise<Arrived>>();
  private readonly detachedOwners = new Set<string>();
  /** Each move's abandon while it runs, so a re-ask or an arrive never settles it twice. */
  private readonly abandoning = new Map<
    string,
    Promise<{ dropped: boolean; lockPending?: boolean; cleanupComplete?: true }>
  >();
  private readonly abandoningPayload = new Map<
    string,
    Promise<{ dropped: boolean; lockPending?: boolean }>
  >();
  /** The takeovers among the arrives: each project is cloned again from where it lives. */
  private readonly fromCopy = new Set<string>();
  /** Takeovers laying out their files here, which no move may take from or remove. */
  private readonly layingOut = new Set<string>();
  private readonly clearingEarlier = new Map<string, Promise<void>>();
  private readonly fileOrders = new Map<string, Set<Promise<unknown>>>();
  /** Each move's list of what arrived whole, open while its files arrive. */
  private readonly received = new Map<string, ReceivedList>();
  /** This process's own mark on what it noted arrived whole (`ReceivedList`). */
  private readonly run = randomUUID();
  /**
   * For each move asking what this computer holds, the folders earlier
   * unfinished moves left, read at its first ask, each with its list of
   * what arrived whole there, whose notes go as their files are taken or removed.
   */
  private readonly earlier = new Map<string, { dir: string; list: ReceivedList }[]>();

  private readonly lifetime = new AbortController();
  private readonly mutations = new Set<Promise<unknown>>();

  constructor(private readonly options: IncomingHomeMoveOptions) {}

  stopAccepting(): void {
    this.lifetime.abort();
  }

  async stop(): Promise<void> {
    this.stopAccepting();
    while (this.mutations.size) await Promise.allSettled([...this.mutations]);
  }

  private track<T>(work: Promise<T>): Promise<T> {
    const tracked = work.finally(() => this.mutations.delete(tracked));
    this.mutations.add(tracked);
    return tracked;
  }

  answer(channel: HomeMoveOrderChannel, args: unknown): Promise<unknown> {
    const policy = this.options.remoteAccessSignal?.();
    const signal = policy ? AbortSignal.any([this.lifetime.signal, policy]) : this.lifetime.signal;
    signal.throwIfAborted();
    const fileOrder =
      channel === HOME_PACK_ORDER || channel === HOME_RECEIVE_ORDER || channel === HOME_HOLDS_ORDER;
    const id = fileOrder && Array.isArray(args) ? homeMoveIdSchema.safeParse(args[0]?.move) : null;
    if (!id?.success) return this.track(this.answerWhile(channel, args, signal));
    if (this.abandoning.has(id.data) || this.clearingEarlier.has(id.data))
      throw new Error("Home move already abandoned");
    const work = this.answerWhile(channel, args, signal);
    const orders = this.fileOrders.get(id.data) ?? new Set<Promise<unknown>>();
    this.fileOrders.set(id.data, orders);
    const file = work.finally(() => {
      orders.delete(file);
      if (!orders.size) this.fileOrders.delete(id.data);
    });
    orders.add(file);
    return this.track(file);
  }

  private answerWhile(
    channel: HomeMoveOrderChannel,
    args: unknown,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (channel !== HOME_ABANDON_ORDER && Array.isArray(args)) {
      const move = homeMoveIdSchema.safeParse(args[0]?.move);
      if (
        move.success &&
        (this.clearingEarlier.has(move.data) ||
          markerPresent(join(this.dirOf(move.data), ABANDONED_FILE)))
      )
        throw new Error("Home move already abandoned");
    }
    switch (channel) {
      case HOME_READY_ORDER:
        homeMoveOrders[HOME_READY_ORDER].request.parse(args);
        return this.facts();
      case HOME_REACH_ORDER:
        homeMoveOrders[HOME_REACH_ORDER].request.parse(args);
        return this.options.reach.answer(signal);
      case HOME_DIAL_ORDER: {
        const [ask] = homeMoveOrders[HOME_DIAL_ORDER].request.parse(args);
        if (!this.options.dial)
          return Promise.reject(new Error("This computer cannot dial for a move's check."));
        return this.options.dial(ask, signal);
      }
      case HOME_RECEIVE_ORDER:
        return this.receive(homeMoveOrders[HOME_RECEIVE_ORDER].request.parse(args)[0], signal);
      case HOME_PACK_ORDER:
        return this.pack(homeMoveOrders[HOME_PACK_ORDER].request.parse(args)[0], signal);
      case HOME_HOLDS_ORDER:
        return this.holds(homeMoveOrders[HOME_HOLDS_ORDER].request.parse(args)[0], signal);
      case HOME_ARRIVE_ORDER:
        return this.arrive({
          ...homeMoveOrders[HOME_ARRIVE_ORDER].request.parse(args)[0],
          signal,
        });
      case HOME_ABANDON_ORDER: {
        const [{ move, cancelled }] = homeMoveOrders[HOME_ABANDON_ORDER].request.parse(args);
        return this.abandon(move, cancelled === true, signal);
      }
      case HOME_LOCK_ORDER: {
        const [{ move, hybrid, retireLock, retireLocks }] =
          homeMoveOrders[HOME_LOCK_ORDER].request.parse(args);
        return this.lock(move, hybrid === true, signal, retireLock, retireLocks);
      }
    }
  }

  /**
   * The lock the first mate's Secrets cross sealed to (docs/devices.md,
   * "Secrets in a move"): this computer's own, or one made now when it keeps
   * none, whose public half alone leaves. The person here is not asked: the
   * captain confirms on the computer the Secrets leave. A lock made for a
   * move is noted in its folder, so the move's abandon removes it. A
   * `hybrid` ask answers the lock's ML-KEM half too, kept in its own item
   * (docs/devices.md, "The post-quantum half").
   */
  private async lock(
    move: string,
    hybrid: boolean,
    signal: AbortSignal,
    retireLock?: string,
    retireLocks?: string[],
  ): Promise<{ key: string | null; pq?: string; retiredLock?: boolean; retiredLocks?: string[] }> {
    const custody = this.options.lock;
    const dir = this.dirOf(move);
    if (!custody || markerPresent(join(dir, ARRIVED_FILE))) return { key: null };
    const closed = () =>
      this.abandoning.has(move) ||
      this.clearingEarlier.has(move) ||
      [ABANDONED_FILE, ARRIVED_FILE].some((file) => markerPresent(join(dir, file)));
    if (closed()) return { key: null };
    return withStandbyLock(custody, async () => {
      signal.throwIfAborted();
      if (closed()) return { key: null };
      const retired: string[] = [];
      const acknowledged = () => ({
        ...(retireLock ? { retiredLock: retired.includes(retireLock) } : {}),
        ...(retireLocks ? { retiredLocks: retired } : {}),
      });
      const pending = new Set([...(retireLocks ?? []), ...(retireLock ? [retireLock] : [])]);
      for (const id of this.arrivingEntries(true)) {
        if (
          homeMoveIdSchema.safeParse(id).success &&
          markerPresent(join(this.dirOf(id), ABANDONED_FILE))
        )
          pending.add(id);
      }
      for (const id of pending) {
        if (id === move) continue;
        signal.throwIfAborted();
        const old = this.dirOf(id);
        if (existsSync(join(old, ARRIVED_FILE))) {
          rmSync(this.lockMadeOf(id), { force: true });
        } else if (
          this.arriving.has(id) ||
          this.abandoning.has(id) ||
          this.layingOut.has(id) ||
          markerPresent(join(old, ARRIVING_FILE))
        ) {
          if (markerPresent(this.lockMadeOf(id))) return { key: null, ...acknowledged() };
        } else if (!(await this.dropLockMade(id))) return { key: null, ...acknowledged() };
        if (retireLocks?.includes(id) || id === retireLock) retired.push(id);
      }
      signal.throwIfAborted();
      const held = await readStandbyLock(custody);
      signal.throwIfAborted();
      if (closed() || held === "unavailable") return { key: null };
      let key = held?.publicKey;
      if (!key) {
        const made = makeLock();
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writePrivate(this.lockMadeOf(move), `${JSON.stringify({ key: made.publicKey })}\n`);
        const bytes = Buffer.from(JSON.stringify(made));
        try {
          signal.throwIfAborted();
          if ((await custody.write("root", bytes)) !== "stored") return { key: null };
        } finally {
          bytes.fill(0);
        }
        key = made.publicKey;
      }
      signal.throwIfAborted();
      const half = hybrid ? await keepHalf(custody) : undefined;
      signal.throwIfAborted();
      if (closed()) return { key: null };
      this.shareLock(key, move);
      return {
        key,
        ...(half && half !== "unavailable" ? { pq: half.publicKey } : {}),
        ...acknowledged(),
      };
    });
  }

  /** Once another move or a standby copy uses the key, no earlier move may delete it. */
  shareLock(key: string, except?: string): void {
    const shared = canonicalLockKey(key);
    if (!shared) return;
    const moves = new Set(
      this.arrivingEntries(true).map((name) => /^lock-made-(.+)\.json$/.exec(name)?.[1] ?? name),
    );
    for (const move of moves) {
      if (move === except || !homeMoveIdSchema.safeParse(move).success) continue;
      const marker = this.lockMadeOf(move);
      if (!markerPresent(marker)) continue;
      const { key: owner } = JSON.parse(readFileSync(marker, "utf8")) as { key?: unknown };
      if (typeof owner === "string" && canonicalLockKey(owner) === shared) {
        rmSync(marker, { force: true });
        this.detachedOwners.delete(move);
      }
    }
  }

  private detachedLockMade(move: string): string {
    return join(this.options.arrivingDir, `lock-made-${move}.json`);
  }

  private lockMadeOf(move: string): string {
    const detached = this.detachedLockMade(move);
    return markerPresent(detached) ? detached : join(this.dirOf(move), LOCK_MADE_FILE);
  }

  /** A lock made for a move that did not finish goes, while it is still the one made then. */
  private async dropLockMade(move: string): Promise<boolean> {
    const file = this.lockMadeOf(move);
    const custody = this.options.lock;
    try {
      if (!markerPresent(file)) return true;
      if (!custody) return false;
      const { key } = JSON.parse(readFileSync(file, "utf8")) as { key?: unknown };
      const owner = typeof key === "string" && canonicalLockKey(key);
      if (!owner) return false;
      const held = await readStandbyLock(custody);
      if (held === "unavailable") return false;
      // Remove the half first: the root still identifies a partial cleanup on a later retry.
      const current = held && canonicalLockKey(held.publicKey);
      if (held && !current) return false;
      // An older standby can adopt a detached key without seeing its receipt.
      const exclusive = file !== this.detachedLockMade(move) || this.detachedOwners.has(move);
      if (current === owner && exclusive) {
        const half = await custody.remove?.("post-quantum");
        if (half !== "removed" && half !== "absent") return false;
        const root = await custody.remove?.("root");
        if (root !== "removed" && root !== "absent") return false;
      }
      rmSync(file, { force: true });
      this.detachedOwners.delete(move);
      return true;
    } catch (caught) {
      // i18n-exempt: a line of the work log, not shown
      this.options.log(`could not remove the lock made for a move: ${String(caught)}`);
      return false;
    }
  }

  /**
   * Takes over from the copy kept here (docs/devices.md, "Taking over"): an
   * arrive of files this computer laid out itself in the takeover's own
   * folder, whose projects carry no bundle and are cloned again from where
   * they live. As for a move, anything that fails is undone before it answers.
   */
  takeOver(order: {
    move: string;
    homeNumber: number;
    manifestSha256: string;
    signal?: AbortSignal;
  }): Promise<Arrived> {
    this.fromCopy.add(order.move);
    return this.arrive(order).finally(() => {
      this.fromCopy.delete(order.move);
      this.layingOut.delete(order.move);
    });
  }

  /** Whether a first mate answers at this computer's local door now. */
  firstMateRunning(): Promise<boolean> {
    return firstMateAnswers(join(this.options.homeData, LOCAL_DOOR_FOLDER));
  }

  /**
   * A takeover cut short by a restart, taken up again at start: one that
   * arrived, or whose first mate started or starts again here, answers its
   * addresses and the home number it took; any other is undone, its set-aside folders put back and its
   * files dropped, and answers null.
   */
  async recover(
    move: string,
    signal?: AbortSignal,
  ): Promise<{ addresses: string[]; homeNumber: number } | null> {
    signal?.throwIfAborted();
    const dir = this.dirOf(move);
    const arrivedFile = join(dir, ARRIVED_FILE);
    const settled = existsSync(arrivedFile)
      ? (JSON.parse(readFileSync(arrivedFile, "utf8")) as Arrived)
      : await this.settleStarting(move, signal);
    if (settled)
      return {
        addresses: settled.addresses,
        homeNumber: readHomeNumber(join(this.options.homeData, "devices")),
      };
    signal?.throwIfAborted();
    this.undo(move);
    this.closeReceived(move);
    rmSync(dir, { recursive: true, force: true });
    return null;
  }

  /**
   * Where a takeover lays out its files before it arrives; from this ask on,
   * until its arrive ends, the folder is the takeover's alone.
   */
  filesOf(move: string): string {
    this.layingOut.add(move);
    return join(this.dirOf(move), "files");
  }

  /**
   * Drops what arrived of a move that did not finish, undoing an arrive cut
   * short first. Refused while its arrive runs, and once it arrived: the
   * first mate is then in place here, and the old home must not start again.
   * An arrive cut short while the first mate started is settled first: a
   * first mate running here keeps the move.
   */
  private abandon(
    move: string,
    cancelled = false,
    signal?: AbortSignal,
  ): Promise<{ dropped: boolean; lockPending?: boolean; cleanupComplete?: true }> {
    const running = this.abandoning.get(move);
    const cleanup = async (answer: { dropped: boolean; lockPending?: boolean }) => {
      if (!answer.dropped || !cancelled) return answer;
      await this.dropUnfinished(move, signal, true);
      return { ...answer, cleanupComplete: true as const };
    };
    if (running && !cancelled) return running;
    const drained = async () => {
      if (cancelled) this.arrivingEntries(true);
      const admitted = this.fileOrders.get(move);
      if (admitted?.size) await Promise.allSettled(admitted);
      return this.abandonOnce(move, signal);
    };
    const startPayload = () => {
      const payload = drained().finally(() => this.abandoningPayload.delete(move));
      this.abandoningPayload.set(move, payload);
      return payload;
    };
    const abandoned = (running ?? startPayload()).then(cleanup).finally(() => {
      if (this.abandoning.get(move) === abandoned) this.abandoning.delete(move);
    });
    this.abandoning.set(move, abandoned);
    return abandoned;
  }

  private async abandonOnce(
    move: string,
    signal?: AbortSignal,
  ): Promise<{ dropped: boolean; lockPending?: boolean }> {
    const dir = this.dirOf(move);
    if (this.arriving.has(move) || markerPresent(join(dir, ARRIVED_FILE)))
      return { dropped: false };
    if (await this.settleStarting(move, signal)) return { dropped: false };
    signal?.throwIfAborted();
    this.undo(move);
    const custody = this.options.lock;
    const abandoned = join(dir, ABANDONED_FILE);
    const wasAbandoned = markerPresent(abandoned);
    const drop = async () => {
      signal?.throwIfAborted();
      if (markerPresent(this.lockMadeOf(move))) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writePrivate(abandoned, "{}\n");
      }
      return this.dropLockMade(move);
    };
    const lockPending = !(await (custody ? withStandbyLock(custody, drop) : drop()));
    this.closeReceived(move);
    this.closeEarlier(move);
    if (lockPending || wasAbandoned) {
      for (const file of readdirSync(dir))
        if (file !== LOCK_MADE_FILE && file !== ABANDONED_FILE)
          rmSync(join(dir, file), { recursive: true, force: true });
    } else rmSync(dir, { recursive: true, force: true });
    return lockPending ? { dropped: true, lockPending: true } : { dropped: true };
  }

  /**
   * An arrive cut short, by a restart, after it began to start the first
   * mate: a first mate already answering here is left as it is, and one not
   * answering is started again. A first mate running here is the move
   * arrived; one that cannot start is left for the undo. Answers the
   * arrival, or null.
   */
  private async settleStarting(move: string, signal?: AbortSignal): Promise<Arrived | null> {
    signal?.throwIfAborted();
    const dir = this.dirOf(move);
    const arrivingFile = join(dir, ARRIVING_FILE);
    if (!existsSync(arrivingFile)) return null;
    const state = JSON.parse(readFileSync(arrivingFile, "utf8")) as Arriving;
    if (!state.starting || !state.addresses?.length) return null;
    let started = await firstMateAnswers(join(this.options.homeData, LOCAL_DOOR_FOLDER));
    if (!started) signal?.throwIfAborted();
    try {
      if (!started) started = await this.options.startHome(signal);
    } catch (caught) {
      this.options.log(`could not start the first mate here: ${String(caught)}`);
    }
    if (!started) return null;
    return this.arrived(move, { addresses: state.addresses, started: true });
  }

  /** Keeps the arrival, which every later ask of the move answers, and drops the files that crossed. */
  private arrived(move: string, arrived: Arrived): Arrived {
    const dir = this.dirOf(move);
    writePrivate(join(dir, ARRIVED_FILE), `${JSON.stringify(arrived)}\n`);
    rmSync(join(dir, ARRIVING_FILE), { force: true });
    rmSync(this.lockMadeOf(move), { force: true });
    rmSync(join(dir, "files"), { recursive: true, force: true });
    this.closeReceived(move);
    this.closeEarlier(move);
    for (const suffix of ["", "-wal", "-shm"])
      rmSync(join(dir, `${RECEIVED_FILE}${suffix}`), { force: true });
    // The move arrived: what earlier unfinished moves left can serve no other.
    void this.track(this.dropUnfinished(move));
    return arrived;
  }

  private arrivingEntries(strict: boolean): string[] {
    try {
      return readdirSync(this.options.arrivingDir);
    } catch (error) {
      if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return [];
    }
  }

  /**
   * The moves whose folders here were left by a move that never reached the
   * stop (docs/devices.md, "What an earlier move left"): neither arrived nor
   * arriving, with no list of files, which the old home sends only after it
   * stopped, and no takeover laying
   * out its files there (`filesOf`). A move that reached
   * the stop is left for its own old home, since only this computer's answer
   * to it decides whether the first mate starts again there. Cancel also
   * selects IDs with an open file order, which it drains before deleting.
   */
  private unfinished(except: string, strict = false): string[] {
    const names = this.arrivingEntries(strict);
    return [...new Set(strict ? [...names, ...this.fileOrders.keys()] : names)].filter((name) => {
      if (name === except || !homeMoveIdSchema.safeParse(name).success) return false;
      if (
        this.arriving.has(name) ||
        this.abandoning.has(name) ||
        this.fromCopy.has(name) ||
        this.layingOut.has(name) ||
        (!strict && this.clearingEarlier.has(name))
      )
        return false;
      const dir = this.dirOf(name);
      if ([ARRIVED_FILE, ARRIVING_FILE].some((file) => markerPresent(join(dir, file))))
        return false;
      if (markerPresent(join(dir, ABANDONED_FILE))) return strict;
      const files = join(dir, "files");
      return (
        !existsSync(join(files, HOME_MOVE_MANIFEST_LINES)) &&
        !existsSync(join(files, HOME_MOVE_MANIFEST))
      );
    });
  }

  /** What earlier unfinished moves left here, by what each noted arriving whole. */
  private leftBytes(): number {
    let bytes = 0;
    for (const move of this.unfinished(""))
      bytes += receivedBytes(join(this.dirOf(move), RECEIVED_FILE));
    return bytes;
  }

  /**
   * Removes every folder an earlier unfinished move left, once `move`
   * arrived or the captain cancelled it. A lock made for such a move stays:
   * it is this computer's lock now, which a later move or the copy kept here
   * may have sealed Secrets to.
   * The files go off the event loop's thread, since a folder may hold a
   * million of them.
   */
  private async dropUnfinished(
    move: string,
    signal?: AbortSignal,
    requireCleanup = false,
  ): Promise<void> {
    const selected = this.unfinished(move, requireCleanup);
    const clearing = selected.map((earlier) => {
      const existing = this.clearingEarlier.get(earlier);
      if (existing && !requireCleanup) return existing;
      // An ordinary cleanup may skip an abandoned directory, but Cancel must check it again.
      const work = Promise.allSettled(existing ? [existing] : []).then(() =>
        this.dropEarlierPayload(earlier, requireCleanup, signal),
      );
      const tracked = work.finally(() => {
        if (this.clearingEarlier.get(earlier) === tracked) this.clearingEarlier.delete(earlier);
      });
      this.clearingEarlier.set(earlier, tracked);
      return tracked;
    });
    // Await only payload phases, never another Cancel's cleanup of earlier moves.
    const abandoning = requireCleanup
      ? [...this.abandoningPayload].filter(([id]) => id !== move).map(([, work]) => work)
      : [];
    const results = await Promise.allSettled([...clearing, ...abandoning]);
    for (const result of results) {
      if (result.status !== "rejected") continue;
      if (requireCleanup) throw result.reason;
      // i18n-exempt: a line of the work log, not shown
      this.options.log(`could not remove what an earlier move left: ${String(result.reason)}`);
    }
    signal?.throwIfAborted();
  }

  private async dropEarlierPayload(
    earlier: string,
    cancelled: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    await Promise.allSettled(this.fileOrders.get(earlier) ?? []);
    signal?.throwIfAborted();
    const abandon = this.abandoningPayload.get(earlier);
    if (cancelled && abandon) {
      await abandon;
      return;
    }
    const dir = this.dirOf(earlier);
    if (
      this.arriving.has(earlier) ||
      this.abandoning.has(earlier) ||
      this.layingOut.has(earlier) ||
      this.fromCopy.has(earlier) ||
      [ARRIVED_FILE, ARRIVING_FILE].some((file) => markerPresent(join(dir, file))) ||
      (!(cancelled && markerPresent(join(dir, ABANDONED_FILE))) &&
        [
          ABANDONED_FILE,
          join("files", HOME_MOVE_MANIFEST_LINES),
          join("files", HOME_MOVE_MANIFEST),
        ].some((file) => markerPresent(join(dir, file))))
    )
      return;
    this.closeReceived(earlier);
    for (const [asking, lists] of this.earlier)
      if (lists.some((each) => each.dir === dir)) this.closeEarlier(asking);
    for (const file of ["files", RECEIVED_FILE, `${RECEIVED_FILE}-wal`, `${RECEIVED_FILE}-shm`]) {
      signal?.throwIfAborted();
      await rm(join(dir, file), { recursive: true, force: true });
    }
    // Discarding the payload is not permission to retire its unshared key.
    const receipt = join(dir, LOCK_MADE_FILE);
    if (!markerPresent(join(dir, ABANDONED_FILE)) && markerPresent(receipt)) {
      const detached = this.detachedLockMade(earlier);
      if (markerPresent(detached)) throw new Error("Conflicting move lock receipts");
      renameSync(receipt, detached);
      this.detachedOwners.add(earlier);
    }
    await rmdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY" && error.code !== "EEXIST")
        throw error;
    });
    // i18n-exempt: a line of the work log, not shown
    this.options.log(`removed what an earlier move left: ${earlier}`);
  }

  private closeEarlier(move: string): void {
    for (const { list } of this.earlier.get(move) ?? []) list.close();
    this.earlier.delete(move);
  }

  /**
   * Which of these files this move lacks (`inf:home:holds`): one it kept
   * whole already is not lacking, nor one an earlier unfinished move left
   * with the same path, size and SHA-256, which is renamed into this move's
   * files. Any other copy an earlier move left of that path is removed, so
   * what is left there only ever counts what a later move may still use.
   */
  private async holds(
    order: { move: string; files: RecordFile[] },
    signal: AbortSignal,
  ): Promise<{ lacks: number[] }> {
    const dir = this.dirOf(order.move);
    if (existsSync(join(dir, ARRIVED_FILE))) return { lacks: [] };
    const received = this.receivedOf(order.move);
    let earlier = this.earlier.get(order.move);
    if (!earlier) {
      earlier = [];
      for (const move of this.unfinished(order.move))
        try {
          earlier.push({
            dir: this.dirOf(move),
            list: new ReceivedList(join(this.dirOf(move), RECEIVED_FILE), this.run),
          });
        } catch (caught) {
          // Its list will not open: this move takes nothing from it, and sends those files.
          // i18n-exempt: a line of the work log, not shown
          this.options.log(`could not read what an earlier move left: ${String(caught)}`);
        }
      this.earlier.set(order.move, earlier);
    }
    const left = earlier;
    const at = (root: string, path: string) => join(root, "files", ...path.split("/"));
    const sized = (file: string, size: number) => {
      try {
        return statSync(file).size === size;
      } catch {
        return false;
      }
    };
    const lacks: number[] = [];
    const holdsOne = async (file: RecordFile): Promise<boolean> => {
      signal.throwIfAborted();
      const mine = at(dir, file.path);
      if (sized(mine, file.size)) {
        if (received.holds(file)) return true;
        if ((await hashFile(mine)) === file.sha256) {
          received.keep([file]);
          return true;
        }
      }
      let taken = false;
      for (const other of left) {
        const there = at(other.dir, file.path);
        if (!existsSync(there)) continue;
        if (!taken && sized(there, file.size) && (await hashFile(there)) === file.sha256) {
          received.forget([file.path]);
          signal.throwIfAborted();
          await mkdir(dirname(mine), { recursive: true, mode: 0o700 });
          renameSync(there, mine);
          received.keep([file]);
          taken = true;
        } else await rm(there, { force: true });
        other.list.forget([file.path]);
      }
      return taken;
    };
    // A few at once: each hash waits on the disk, not the processor.
    let next = 0;
    const asker = async () => {
      for (let index = next++; index < order.files.length; index = next++)
        if (!(await holdsOne(order.files[index] as RecordFile))) lacks.push(index);
    };
    await allWrites(Array.from({ length: WRITES_AT_ONCE }, asker));
    return { lacks: lacks.sort((a, b) => a - b) };
  }

  /** Undoes an arrive that stopped part way, from what it kept of how far it went. */
  private undo(move: string): void {
    const dir = this.dirOf(move);
    const arrivingFile = join(dir, ARRIVING_FILE);
    if (!existsSync(arrivingFile)) return;
    const { homeData, homeDir, claudeDir } = this.options;
    const state = JSON.parse(readFileSync(arrivingFile, "utf8")) as Arriving;
    if (state.aside) {
      removePlaced(homeData, state.addingAddress ? [ADDED_ADDRESS_PATH] : []);
      const manifest = this.manifestOf(move);
      if (manifest) {
        for (const file of manifest.files()) {
          if (!file.path.startsWith("claude/")) continue;
          const landing = landingOf(file.path, homeData, claudeDir ?? join(homeDir, ".claude"));
          if (landing) rmSync(landing, { force: true });
        }
      }
      for (const clone of state.clones) rmSync(clone, { recursive: true, force: true });
      const numberFile = join(homeData, "devices", HOME_NUMBER_FILE);
      if (state.homeNumber === null) rmSync(numberFile, { force: true });
      else writeHomeNumber(join(homeData, "devices"), state.homeNumber);
    }
    restoreAside(homeData, move, [...ALSO_ASIDE, ADDED_ADDRESS_PATH]);
    rmSync(arrivingFile, { force: true });
    this.options.log(`undid a move that did not finish: ${move}`);
  }

  private dirOf(move: string): string {
    return join(this.options.arrivingDir, move);
  }

  /** The move's manifest, as a move sends it or as a takeover lays it out; null before it arrived. */
  private manifestOf(move: string): ManifestReader | null {
    const files = join(this.dirOf(move), "files");
    return readManifest(join(files, HOME_MOVE_MANIFEST_LINES), join(files, HOME_MOVE_MANIFEST));
  }

  private receivedOf(move: string): ReceivedList {
    let list = this.received.get(move);
    if (!list) {
      const dir = this.dirOf(move);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      list = new ReceivedList(join(dir, RECEIVED_FILE), this.run);
      this.received.set(move, list);
    }
    return list;
  }

  /** Closes the move's list before its folder goes: Windows refuses to remove an open file. */
  private closeReceived(move: string): void {
    this.received.get(move)?.close();
    this.received.delete(move);
  }

  /**
   * Bytes of the record crossing (`inf:home:pack`): whole small files, each
   * checked against its size and SHA-256 before any of them is written, or
   * one piece of a larger file, checked whole once its last piece is in.
   * Each file kept whole is noted with the hash it was checked against.
   */
  private async pack(
    order: {
      move: string;
      files?: RecordFile[];
      piece?: { path: string; size: number; offset: number; sha256?: string };
      deflated: boolean;
      data: string;
    },
    signal: AbortSignal,
  ): Promise<{ kept: number }> {
    const dir = this.dirOf(order.move);
    if (existsSync(join(dir, ARRIVED_FILE))) return { kept: order.files?.length ?? 1 };
    const bytes = await unpackBytes(order);
    signal.throwIfAborted();
    const at = (path: string) => join(dir, "files", ...path.split("/"));
    const received = this.receivedOf(order.move);
    if (order.files) {
      const parts = splitPack(order.files, bytes);
      received.forget(order.files.map((file) => file.path));
      for (const folder of new Set(order.files.map((file) => dirname(at(file.path)))))
        await mkdir(folder, { recursive: true, mode: 0o700 });
      // A few writes at once: each waits on the disk, not the processor.
      let next = 0;
      const writer = async () => {
        for (let index = next++; index < parts.length; index = next++) {
          signal.throwIfAborted();
          const file = order.files?.[index] as RecordFile;
          await writeFile(at(file.path), parts[index] as Buffer, { mode: 0o600 });
        }
      };
      await allWrites(Array.from({ length: WRITES_AT_ONCE }, writer));
      received.keep(order.files);
      return { kept: order.files.length };
    }
    const piece = order.piece as NonNullable<typeof order.piece>;
    if (bytes.length > PACK_BYTES || piece.offset + bytes.length > piece.size)
      throw new Error("The piece runs past its file.");
    const file = at(piece.path);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    if (piece.offset === 0) received.forget([piece.path]);
    // The first piece starts the file over: a file sent again after it changed is whole again.
    const handle = await open(file, piece.offset === 0 ? "w" : "r+", 0o600);
    try {
      signal.throwIfAborted();
      if (bytes.length) await handle.write(bytes, 0, bytes.length, piece.offset);
      if (piece.offset + bytes.length >= piece.size) await handle.truncate(piece.size);
    } finally {
      await handle.close();
    }
    if (piece.offset + bytes.length < piece.size) return { kept: 0 };
    if (!piece.sha256 || (await hashFile(file)) !== piece.sha256)
      throw new Error(`${piece.path} did not arrive whole.`);
    received.keep([{ path: piece.path, size: piece.size, sha256: piece.sha256 }]);
    return { kept: 1 };
  }

  /**
   * Whether a file the manifest names is here whole: by what its arrival
   * noted, with its size on disk, or read again when nothing noted it, as a
   * takeover's laid-out files are.
   */
  private async whole(move: string, files: string, file: RecordFile): Promise<boolean> {
    const at = join(files, ...file.path.split("/"));
    if (!existsSync(at) || statSync(at).size !== file.size) return false;
    if (this.received.get(move)?.holds(file)) return true;
    return (await hashFile(at)) === file.sha256;
  }

  private async facts(): Promise<HomeMoveFacts> {
    const { homeData, arrivingDir, free } = this.options;
    return {
      appVersion: this.options.appVersion,
      freeBytes: freeAt(homeData, free),
      ...(oneDisk(arrivingDir, homeData) ? {} : { holdingFreeBytes: freeAt(arrivingDir, free) }),
      addresses: this.options.addresses().slice(0, 9),
      ownRecord: existsSync(join(homeData, "firstmate.db")),
      firstMateRunning: await this.firstMateRunning(),
      background: this.options.background,
      secrets: { lock: this.options.lock !== undefined, own: keepsSecrets(homeData) },
      leftBytes: this.leftBytes(),
    };
  }

  private async receive(
    piece: {
      move: string;
      path: string;
      size: number;
      sha256: string;
      offset: number;
      data: string;
    },
    signal: AbortSignal,
  ): Promise<{ complete: boolean }> {
    const dir = this.dirOf(piece.move);
    if (existsSync(join(dir, ARRIVED_FILE))) return { complete: true };
    const file = join(dir, "files", ...piece.path.split("/"));
    const bytes = Buffer.from(piece.data, "base64");
    if (piece.offset + bytes.length > piece.size) throw new Error("The piece runs past its file.");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    // The first piece starts the file over: a file sent again after it changed is whole again.
    const handle = await open(file, piece.offset === 0 ? "w" : "r+", 0o600);
    try {
      signal.throwIfAborted();
      if (bytes.length) await handle.write(bytes, 0, bytes.length, piece.offset);
      if (piece.offset + bytes.length >= piece.size) await handle.truncate(piece.size);
    } finally {
      await handle.close();
    }
    if (piece.offset + bytes.length < piece.size) return { complete: false };
    const sha = await hashFile(file);
    if (sha !== piece.sha256) throw new Error(`${piece.path} did not arrive whole.`);
    return { complete: true };
  }

  private arrive(order: {
    move: string;
    homeNumber: number;
    manifestSha256: string;
    signal?: AbortSignal;
  }): Promise<Arrived> {
    if (this.clearingEarlier.has(order.move))
      return Promise.reject(new Error("Home move already abandoned"));
    const running = this.arriving.get(order.move);
    if (running) return running;
    // The first mate started here listens at the same addresses.
    this.options.reach.close();
    // An arrive asked while its abandon runs waits for it, and then answers from what it left.
    const abandoning = this.abandoning.get(order.move);
    const arrived = (abandoning ? abandoning.catch(() => {}) : Promise.resolve())
      .then(() => {
        if (existsSync(join(this.dirOf(order.move), ABANDONED_FILE)))
          throw new Error("Home move already abandoned");
        return this.arriveOnce(order);
      })
      .finally(() => this.arriving.delete(order.move));
    this.arriving.set(order.move, arrived);
    return arrived;
  }

  /**
   * Puts the record in place and starts the first mate, or leaves this
   * computer as it was: anything that fails after its own record went aside
   * is undone before the refusal answers, and an arrive cut short by a
   * restart is undone when the old home asks again.
   */
  private async arriveOnce(order: {
    move: string;
    homeNumber: number;
    manifestSha256: string;
    signal?: AbortSignal;
  }): Promise<Arrived> {
    const signal = order.signal;
    signal?.throwIfAborted();
    const dir = this.dirOf(order.move);
    const arrivedFile = join(dir, ARRIVED_FILE);
    if (existsSync(arrivedFile)) return JSON.parse(readFileSync(arrivedFile, "utf8")) as Arrived;
    if (existsSync(join(dir, ARRIVING_FILE))) {
      const settled = await this.settleStarting(order.move, signal);
      if (settled) return settled;
      signal?.throwIfAborted();
      this.undo(order.move);
      throw new Error("The move was cut short here and is undone. Move your first mate again.");
    }
    const files = join(dir, "files");
    const linesFile = join(files, HOME_MOVE_MANIFEST_LINES);
    const manifestFile = existsSync(linesFile) ? linesFile : join(files, HOME_MOVE_MANIFEST);
    if (!existsSync(manifestFile) || (await hashFile(manifestFile)) !== order.manifestSha256)
      throw new Error("The move's list of files did not arrive whole.");
    const reader = this.manifestOf(order.move) as ManifestReader;
    const manifest = reader.head;
    // A takeover's files were laid out here, and a move's noted as they arrived.
    if (existsSync(join(dir, RECEIVED_FILE))) this.receivedOf(order.move);
    const turn = turnTaker();
    for (const file of reader.files()) {
      if (!(await this.whole(order.move, files, file)))
        throw new Error(`${file.path} did not arrive whole.`);
      await turn();
      signal?.throwIfAborted();
    }
    const { homeData, homeDir, claudeDir } = this.options;
    const ownAddresses = this.options.addresses();
    const checked = manifest.checkedAddress;
    const addresses = [...new Set(checked ? [checked.at, ...ownAddresses] : ownAddresses)].slice(
      0,
      PAIRING_LINK_ALSO_MAX + 1,
    );
    if (!addresses.length) throw new Error("This computer has no address its devices could reach.");
    const state: Arriving = {
      aside: false,
      homeNumber: existsSync(join(homeData, "devices", HOME_NUMBER_FILE))
        ? readHomeNumber(join(homeData, "devices"))
        : null,
      clones: [],
      addresses,
    };
    const keep = () => writePrivate(join(dir, ARRIVING_FILE), `${JSON.stringify(state)}\n`);
    keep();
    let started = false;
    try {
      // What this data folder held of a first mate of its own, the window's
      // own grant to another home and its local-only repository go aside:
      // nothing here is deleted.
      signal?.throwIfAborted();
      setAsideRecord(
        homeData,
        order.move,
        checked ? [...ALSO_ASIDE, ADDED_ADDRESS_PATH] : ALSO_ASIDE,
      );
      state.aside = true;
      keep();
      for (const file of reader.files()) {
        const landing = landingOf(file.path, homeData, claudeDir ?? join(homeDir, ".claude"));
        if (!landing || (file.path.startsWith("claude/") && !claudeDir)) continue;
        place(join(files, ...file.path.split("/")), landing);
        await turn();
        signal?.throwIfAborted();
      }
      rewriteDatabases(homeData, [manifest.from.userData], homeData);
      // The new home asks for each sign-in the old one had: none crossed.
      if (manifest.signIns) keepSignInsToAsk(homeData, manifest.name, manifest.signIns);
      for (const project of manifest.projects) {
        signal?.throwIfAborted();
        const to = await this.cloneProject(
          project,
          manifest,
          files,
          (clone) => {
            state.clones.push(clone);
            keep();
          },
          this.fromCopy.has(order.move),
          signal,
        );
        if (to !== project.path) rewriteDatabases(homeData, [project.path], to);
      }
      signal?.throwIfAborted();
      const devices = join(homeData, "devices");
      writeHomeNumber(devices, order.homeNumber);
      if (checked && !ownAddresses.includes(checked.at)) {
        state.addingAddress = true;
        keep();
        // Install the route before the new first mate reads its pairing records. The old home
        // checked it with our joined key before handing over its first mate key.
        const added = new PairingAdded(
          devices,
          (file, value) => writePrivate(join(devices, file), `${JSON.stringify(value, null, 2)}\n`),
          this.options.log,
        );
        added.add(checked.at, checked.by, Date.now(), ownAddresses);
      }
      state.starting = true;
      keep();
      try {
        started = await this.options.startHome(signal);
      } catch (caught) {
        this.options.log(`could not start the first mate here: ${String(caught)}`);
      }
      if (!started) throw new Error("This computer could not start the first mate.");
    } catch (caught) {
      this.undo(order.move);
      throw caught;
    }
    this.options.log(`the first mate moved here from ${manifest.name}`);
    return this.arrived(order.move, { addresses, started: true });
  }

  /** Where a project lands here: the same place under this home folder or data folder, else beside the others. */
  private landingOfProject(path: string, manifest: HomeMoveManifestHead): string {
    const { homeData, homeDir } = this.options;
    const inside = (root: string) => {
      const rel = relative(root, path);
      return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : null;
    };
    const underData = inside(manifest.from.userData);
    if (underData) return join(homeData, ...underData.split(sep));
    const underHome = inside(manifest.from.homeDir);
    if (underHome) return join(homeDir, ...underHome.split(sep));
    return join(homeData, "fleet", basename(path));
  }

  private async cloneProject(
    project: HomeMoveManifestHead["projects"][number],
    manifest: HomeMoveManifestHead,
    files: string,
    made: (clone: string) => void,
    fromRemotes: boolean,
    signal?: AbortSignal,
  ): Promise<string> {
    let to = this.landingOfProject(project.path, manifest);
    // A folder already there is never written over: the project lands beside it.
    for (let n = 2; existsSync(to); n++)
      to = `${this.landingOfProject(project.path, manifest)}-${n}`;
    made(to);
    mkdirSync(dirname(to), { recursive: true });
    const options = signal ? { signal } : {};
    const ignoreGitFailure = () => signal?.throwIfAborted();
    if (project.bundle) {
      const bundle = join(files, ...project.bundle.split("/"));
      await git(dirname(to), ["clone", bundle, to], { timeoutMs: 30 * 60_000, ...options });
      // Every branch and tag as the old home kept it, not only the one checked out.
      await git(
        to,
        [
          "fetch",
          "--update-head-ok",
          bundle,
          "+refs/heads/*:refs/heads/*",
          "+refs/tags/*:refs/tags/*",
        ],
        options,
      );
      await git(to, ["remote", "remove", "origin"], options).catch(ignoreGitFailure);
    } else if (
      fromRemotes &&
      project.remotes[0] &&
      (await cloned(project.remotes[0], to, signal))
    ) {
      // Taking over: cloned again from where it lives, with this computer's own sign-in.
    } else {
      if (fromRemotes && project.remotes.length)
        this.options.log(`could not clone ${project.path} again; it starts empty`);
      mkdirSync(to, { recursive: true });
      if (project.remotes.length) await git(to, ["init"], options);
    }
    for (const remote of project.remotes)
      await git(to, ["remote", "add", remote.name, remote.url], options).catch(() =>
        git(to, ["remote", "set-url", remote.name, remote.url], options),
      );
    // What the old home last fetched from each remote, so its branches compare as they did there.
    if (project.bundle && project.remotes.length)
      await git(
        to,
        ["fetch", join(files, ...project.bundle.split("/")), "+refs/remotes/*:refs/remotes/*"],
        options,
      ).catch(ignoreGitFailure);
    return to;
  }
}

/** Clones a project again from one of its remotes; false when it could not, leaving nothing. */
async function cloned(
  remote: { name: string; url: string },
  to: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await git(dirname(to), ["clone", "--origin", remote.name, remote.url, to], {
      timeoutMs: 30 * 60_000,
      ...(signal ? { signal } : {}),
    });
    return true;
  } catch {
    rmSync(to, { recursive: true, force: true });
    signal?.throwIfAborted();
    return false;
  }
}

/** A rejected write cannot leave other writers running behind the order's answer. */
async function allWrites(work: Promise<void>[]): Promise<void> {
  const answers = await Promise.allSettled(work);
  const failed = answers.find((answer) => answer.status === "rejected");
  if (failed) throw failed.reason;
}

/** Puts one arrived file in place, across disks when it must. */
function place(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  try {
    renameSync(from, to);
  } catch {
    copyFileSync(from, to);
  }
}

/** Whether a first mate answers at this data folder's local door now. */
async function firstMateAnswers(doorDir: string): Promise<boolean> {
  const door = readLocalDoor(doorDir);
  if (!door) return false;
  const [host, port] = door.address.split(":");
  return new Promise((resolve) => {
    const socket = connect({ host, port: Number(port) });
    const done = (answers: boolean) => {
      socket.destroy();
      resolve(answers);
    };
    socket.setTimeout(1_000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}
