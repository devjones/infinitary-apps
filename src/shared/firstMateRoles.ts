import { z } from "zod";
import { type AbilityFixed, fixedFor, kindHasWork } from "./deviceAbilities";
import { type DeviceView, isPhone } from "./devices";
import { runsForAnotherFirstmate } from "./sshConnection";

/**
 * The four switches each computer's row shows (docs/devices.md, "What a
 * computer can do"): Can control your first mate and Can take work, which
 * `deviceAbilities.ts` keeps, then Can run your first mate, which is the
 * live copy the first mate keeps there (`devices/standbys.json`), and Runs
 * your first mate, which is where the first mate runs now. Runs is on for
 * exactly one computer, and that computer has Can run and Can control on.
 * This file is the one rule both Settings, to know what a click does, and
 * the move, to know what the computer it leaves keeps, read.
 */

export const firstMateRoleSchema = z.enum(["control", "work", "run", "runs"]);
export type FirstMateRole = z.infer<typeof firstMateRoleSchema>;

/** The four switches of one computer, as on or off. */
export type RoleSwitches = Record<FirstMateRole, boolean>;

/**
 * What the computer a move leaves keeps on (docs/devices.md, "Moving the
 * first mate"): it keeps taking work, and keeps Can control and Can run
 * unless the captain turned that one off there to start the move.
 */
export const moveLeaveSchema = z.strictObject({ control: z.boolean(), run: z.boolean() });
export type MoveLeave = z.infer<typeof moveLeaveSchema>;

/** A move the captain started with Runs on another computer: the one it leaves keeps both. */
export const KEEP_BOTH: MoveLeave = { control: true, run: true };

/**
 * The computer the first mate runs on: every switch on. It controls and
 * takes work as part 1 fixed them, and it runs the first mate it would keep
 * a copy of, so Can run is on there too.
 */
export const RUNNER_ROLES: RoleSwitches = { control: true, work: true, run: true, runs: true };

/**
 * What one click on a switch does (design skill `components/devices/DevicesTab`,
 * "What a computer can do"):
 *
 * - `turn`: the switch turns in place, as any switch of a computer that
 *   does not run the first mate does.
 * - `move`: Runs turned on for another computer is a move there, with its
 *   Ready list; once the first mate runs there that computer has every
 *   switch on, and the computer it left keeps what `leave` says.
 * - `ask-where`: on the computer that runs the first mate, turning off Runs,
 *   Can run or Can control asks which computer the first mate moves to,
 *   and the move leaves that one switch off there.
 * - `none`: nothing to turn, such as Runs turned off where it is already off
 *   or Can take work on the computer that runs the first mate, which part 1
 *   fixed on.
 */
export type SwitchStep =
  | { kind: "turn"; role: Exclude<FirstMateRole, "runs">; on: boolean }
  | { kind: "move"; to: string; leave: MoveLeave }
  | { kind: "ask-where"; leave: MoveLeave }
  | { kind: "none" };

export function switchStep(
  computer: { id: string; runs: boolean },
  role: FirstMateRole,
  on: boolean,
): SwitchStep {
  if (computer.runs) {
    if (on || role === "work") return { kind: "none" };
    return { kind: "ask-where", leave: { control: role !== "control", run: role !== "run" } };
  }
  if (role === "runs")
    return on ? { kind: "move", to: computer.id, leave: KEEP_BOTH } : { kind: "none" };
  return { kind: "turn", role, on };
}

/**
 * The switches of the computer a move or a takeover left, once the first
 * mate runs elsewhere: it keeps taking work, and Can control and Can run as
 * `leave` says. An old home that returns after a takeover keeps both, as a
 * computer that runs work and keeps a copy from then on.
 */
export function leftBehind(leave: MoveLeave): RoleSwitches {
  return { control: leave.control, work: true, run: leave.run, runs: false };
}

/**
 * Why Can run your first mate cannot turn on a computer, or undefined when
 * it can: only a computer with the part that runs work keeps a copy, and a
 * computer that left for another first mate keeps none of this one.
 */
export function runFixedFor(
  device: Pick<DeviceView, "kind" | "system" | "onThisMac" | "ssh"> & { ownFirstMate?: boolean },
): AbilityFixed | undefined {
  if (runsForAnotherFirstmate(device.ssh)) return "own-first-mate";
  if (kindHasWork(device.kind)) return undefined;
  return fixedFor("work", {
    kind: device.kind,
    phone: isPhone(device),
    onThisMac: device.onThisMac,
    ...(device.ownFirstMate ? { ownFirstMate: true } : {}),
  });
}

/**
 * The computers the first mate could move to from the one it runs on, in
 * the list's order: each that could run it and is not being removed. The
 * Ready list there says what still blocks it, such as being out of reach.
 */
export function moveCandidates<
  T extends Parameters<typeof runFixedFor>[0] & { id: string; removal?: unknown },
>(devices: readonly T[]): T[] {
  return devices.filter(
    (device) => device.removal === undefined && runFixedFor(device) === undefined,
  );
}

/**
 * Whether a computer offers Take over (docs/devices.md, "Taking over"): it
 * can run the first mate, so it keeps a copy, and the computer that runs it
 * is out of reach. Whether it can control the first mate does not matter.
 */
export function offersTakeOver(
  computer: { run: boolean; runs: boolean },
  runnerInReach: boolean,
): boolean {
  return computer.run && !computer.runs && !runnerInReach;
}
