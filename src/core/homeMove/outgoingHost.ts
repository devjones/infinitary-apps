import type { DeviceGrant, SteppedDown } from "@shared/devices";
import type { MoveLeave } from "@shared/firstMateRoles";
import type { HomeDialAsk, HomeMoved, HomeMoveProgress } from "@shared/homeMove";
import type { DialFound } from "./devicesReach";
import type { ReachDial } from "./reach";
import type { FreeBytes } from "./space";

/** A started task on this computer, as the move reads it. */
export type LocalTask = {
  id: string;
  /** Its key and title, as a line names it. */
  handle: string;
  /** Whether it moves to the move's destination now; otherwise `refusal` says why, naming it. */
  movable: boolean;
  refusal?: string;
  /**
   * Its refusal is that the destination stopped answering while it was read,
   * which says nothing of the task: the Ready list names the computer once.
   */
  unanswered?: true;
  /** Its own move, while one stands: where to, and why it waits when it cannot go on, naming it. */
  moving?: { to: string; problem?: string };
};

/**
 * The captain's Look for space to free under a space line, as the first mate
 * hears it (docs/devices.md, "The Ready list"): the computer short of space,
 * null for the one the first mate lives on, and that disk's figures in bytes.
 */
export type MoveSpaceLook = {
  computerId: string | null;
  label: string;
  line: MoveSpaceLine;
  freeBytes: number;
  needBytes: number;
};

/** The Ready list's lines that can lack disk space: the destination's, and this computer's own. */
export type MoveSpaceLine = "space" | "space-here";

/** What the old home's side of a move needs from the core. */
export type OutgoingHost = {
  userData: string;
  homeDir: string;
  claudeDir: string | null;
  appVersion: string | null;
  ownName: () => Promise<string>;
  /** A computer on the list that runs work, by id: its name, or undefined when none. */
  computer: (deviceId: string) => { name: string; runsWork: boolean } | undefined;
  ask: (deviceId: string, channel: string, args: unknown) => Promise<unknown>;
  /** The computer is connected and its version lists the move's contract change. */
  speaksMove: (deviceId: string) => boolean;
  speaksAddedAddress?: (deviceId: string) => boolean;
  /**
   * Its version lists `home-move-resume`: it answers what an earlier
   * unfinished move left there, and drops that once a move is cancelled.
   */
  speaksResume?: (deviceId: string) => boolean;
  inReach: (deviceId: string) => boolean;
  /** The pin of the key this home keeps for that computer, which its reach answer must show; undefined when none. */
  pinOf: (deviceId: string) => string | undefined;
  /** Dials an address pinned to a key (`probeHome`), for the reach check before Move now and before the stop. */
  dial: ReachDial;
  /**
   * The same pinned dial through this computer's built-in Tailscale while it
   * runs (`pinnedReachThrough`), null while it is off; absent where it has none.
   */
  dialTailscale?: () => ReachDial | null;
  /**
   * Asks your other devices to dial the destination's addresses pinned to
   * its key (`devicesReach`), for the Ready list; absent where none can be asked.
   */
  devicesReach?: (to: string, ask: HomeDialAsk) => Promise<DialFound[]>;
  /**
   * Whether macOS keeps this app off the local network (`localNetworkRefused`
   * in `../devices/nearby.ts`); absent on a computer that cannot tell.
   */
  localNetworkRefused?: (signal?: AbortSignal) => Promise<boolean>;
  remoteAccessSignal?: () => AbortSignal;
  homeNumber: () => number;
  /** Takes a higher home number, which every device follows and every lower home is refused by. */
  raiseHomeNumber: (homeNumber: number) => void;
  now?: () => number;
  /** How long the destination stays out of reach before Start here is offered; `START_HERE_OFFER_MS` unless a development run stands in a shorter wait. */
  offerMs?: number;
  homeKey: () => string;
  /** Adds this home's own entry, by its own name, and hands `destinationId`'s chosen name to the new home. */
  addMovedHome: (
    name: string,
    destinationId: string,
  ) => { deviceId: string; key: string; cert: string };
  removeMovedHome: (deviceId: string) => void;
  /**
   * What the window `addMovedHome` added keeps on once the first mate runs
   * at the destination (`MoveLeave`, `src/shared/firstMateRoles.ts`): named
   * to keep a copy when `run`, and its Can control off when not `control`.
   * Written at the stop, before the record's last files cross.
   */
  leaveBehind?: (deviceId: string, leave: MoveLeave) => void;
  /** The started tasks on this computer, each read against moving to `to`. */
  localTasks: (to: string, signal?: AbortSignal) => Promise<LocalTask[]>;
  moveTask: (
    taskId: string,
    to: string,
    signal?: AbortSignal,
  ) => Promise<{ ok: boolean; text: string; at?: number }>;
  cancelTask: (taskId: string, to: string, at?: number) => void;
  /** The project folders the first mate keeps, but the personal workspace, which is in the record. */
  projects: () => { id: string; path: string }[];
  /** This home's subscriptions, by provider, and the hosts where projects live it is signed in to. */
  providers: () => { id: string; name: string }[];
  forges: () => { host: string; name: string }[];
  /** The computers that reach this home only through its own SSH connection. */
  sshComputers: () => { id: string; name: string }[];
  secretsKept: () => boolean;
  /**
   * Whether the record carries the Secrets sealed to that computer's own
   * lock (docs/devices.md, "Secrets on a computer that keeps a copy"), so
   * they go along with the move.
   */
  secretsGoTo?: (deviceId: string) => boolean;
  /**
   * Secrets crossing in a move (docs/devices.md, "Secrets in a move"):
   * whether that computer's version takes them (`home-move-secrets`),
   * whether Secrets here are open to seal now and this computer can confirm
   * the captain, the captain's fresh confirmation here that gives the
   * protected owner its one pass, the seal that spends it, and a move that
   * did not happen ending its pass and taking its key out. `approvers` says
   * what goes along of who may approve a use (docs/devices.md, "Approving
   * devices in a move"): the approving devices, or those and this computer
   * too. The seal names this computer's
   * name and its window's device id on the new home, for its own entry.
   */
  moveSecrets?: {
    speaks: (deviceId: string) => boolean;
    /** Whether the destination lists `standby-secrets-hybrid`, so its lock answers its ML-KEM half. */
    hybrid?: (deviceId: string) => boolean;
    approvers: MoveApproversRoute;
    ready: () => Promise<"ready" | "closed" | "no-confirm">;
    confirm: (
      move: string,
      lock: { device: string; key: string; pq?: string },
      name: string,
    ) => Promise<"confirmed" | "refused" | "unavailable">;
    /** `self` absent: this computer is not named among the approving devices. */
    seal: (move: string, self?: { label: string; paired: string }) => Promise<boolean>;
    drop: (move: string, deviceId: string) => void;
  };
  /**
   * The integrations signed in here, each with the host where projects live
   * whose own sign-in it is (`forgeSignInHost`, `src/shared/integrations.ts`),
   * such as GitHub's row, which is the github.com sign-in.
   */
  integrationsSignedIn: () => { name: string; forgeHost?: string; inSecrets?: boolean }[];
  dictationOn: () => boolean;
  /** Stops everything the first mate does but its connection to its devices. */
  quiesce: () => Promise<void>;
  /** Refuses each change a device asks, with these words, or takes them again with null. */
  hold: (why: string | null) => void;
  tellMoved: (moved: HomeMoved) => Promise<void>;
  /** The move is done: this computer becomes a Mac of the new home, controlling it and running its work. */
  onMoved: (handOver: HomeHandOver) => void;
  /** The move failed after the first mate stopped: it starts again whole, here. */
  onStopped: () => void;
  emit: (progress: HomeMoveProgress) => void;
  /** Reads a disk's free space; `statfsFree` unless a test stands in a disk of known room. */
  free?: FreeBytes;
  /** Whether an enabled runbook offers a disk look (`CLEANUP_LOOK_OFFER`). */
  cleanupOffered?: () => boolean;
  /** Tells the first mate the captain asked for a look on a computer short of space. */
  askLook?: (look: MoveSpaceLook) => void;
  /** Where to stage a database's consistent copy before it crosses. */
  stagingDir: string;
  /** How long the record's walk works before it gives the turn back; `WALK_SLICE_MS` unless a test stands in a shorter one. */
  walkSliceMs?: number;
};

/** What this computer keeps to start again as a Mac of the new home. */
export type HomeHandOver = {
  move: string;
  grant: DeviceGrant;
  homeNumber: number;
  name: string;
  /** A home that stepped down for a takeover: what it saved after that copy (docs/devices.md, "An old home that returns"). */
  steppedDown?: SteppedDown;
};

/** What goes along of who may approve a use, with Secrets sealed for the move. */
export type MoveApproversRoute = "devices" | "here";
