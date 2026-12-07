import type { AbilityAnswer, DeviceAbility } from "@shared/deviceAbilities";
import type { MoveLeave } from "@shared/firstMateRoles";
import { keepCopyOnLeaving } from "../standby/stream";

/**
 * What the computer a move leaves keeps on (docs/devices.md, "Moving the
 * first mate"; `MoveLeave`): written at the stop into the record that
 * crosses, on the Mac entry `addMovedHome` made for it. It keeps a copy,
 * so it can run the first mate again, unless the captain turned Can run off
 * to start the move; and it keeps Can control unless that was the switch.
 */
export function leaveBehind(
  userData: string,
  devices: { setAbility(deviceId: string, ability: DeviceAbility, on: boolean): AbilityAnswer },
  deviceId: string,
  leave: MoveLeave,
): void {
  if (leave.run) keepCopyOnLeaving(userData, deviceId);
  if (!leave.control) devices.setAbility(deviceId, "control", false);
}
