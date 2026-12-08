import { openCommandDoor } from "@core/axi/commandDoor";
import { type ConnectionOptions, startConnection } from "@core/connection/connection";
import type { Core } from "@core/index";

export function openHomeConnection(
  core: Core,
  nameNow: () => string | undefined,
  options: Pick<
    ConnectionOptions,
    "localDoorRun" | "protocolVersion" | "viewFloor" | "changes" | "speaks"
  >,
) {
  // The captain's own command enters at the local door, as the
  // captain, while its switch in Integrations is on (docs/axi-commands.md).
  const commandDoor = openCommandDoor(core);
  const connection = startConnection({
    dispatch: core.dispatch,
    events: core.events,
    devices: core.services.resetFarewells.answering(core.services.devices),
    policy: core.services.policy,
    localDoor: core.paths.localDoorDir,
    ...options,
    // Where devices find this computer: every address a link may carry.
    address: () => core.services.devices.listenHosts(),
    port: core.services.devices.port,
    // The name the person chose for this computer, read on each welcome (docs/devices.md, "A name the person chooses").
    name: () => core.services.devices.names.own() ?? nameNow(),
    // What a command on another Mac gets from this one, and what a
    // computer that names its system gets (docs/devices.md).
    app: () => core.services.appBundle(),
    build: (system, chip, kind) => core.services.farBuild(system, chip, kind),
    // What a computer matched to this run from source builds (docs/devices.md, "Matching the home's build").
    source: () => core.services.homeSource(),
    ...(commandDoor ? { command: commandDoor.serve } : {}),
  });
  core.services.tailscale.onIncomingSocket((socket) => connection.acceptSocket?.(socket));
  return {
    ...connection,
    close: async () => {
      await core.services.tailscale.close();
      commandDoor?.close();
      await connection.close();
    },
  };
}
