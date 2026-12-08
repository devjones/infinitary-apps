import { splitDialAddress } from "@shared/devices";
import type { CoreInvokeChannel, InvokeRequest, InvokeResponse } from "@shared/ipc";
import { REMOTE_ACCESS_DISABLED } from "@shared/managedPolicy";
import { reachedNetwork } from "../connection/addresses";
import type { Standbys } from "./wiring";
import { STANDBY_WORDS } from "./words";

type StandbyHandlers = {
  [C in Extract<CoreInvokeChannel, `inf:standby:${string}`>]: (
    ...args: InvokeRequest<C>
  ) => Promise<InvokeResponse<C>> | InvokeResponse<C>;
};

/** Settings -> Devices' requests about the copies on other computers (docs/devices.md, "Keeping a copy on another computer"). */
export function standbyHandlers(
  read: (() => Standbys | undefined) | undefined,
  remoteOff: () => boolean,
): StandbyHandlers {
  const refuse = () => ({
    ok: false,
    text: remoteOff() ? REMOTE_ACCESS_DISABLED : STANDBY_WORDS.noCopies,
  });
  return {
    "inf:standby:list": () => read?.()?.views() ?? { standbys: [] },
    "inf:standby:saved-addresses": (id) =>
      (
        read?.()
          ?.stream.kept()
          .find((entry) => entry.deviceId === id)?.addresses ?? []
      ).map((address) => ({
        address,
        network: reachedNetwork(splitDialAddress(address)?.host ?? ""),
      })),
    "inf:standby:name": (deviceId, on) =>
      remoteOff() ? refuse() : (read?.()?.name(deviceId, on) ?? refuse()),
    "inf:standby:keep-secrets": (deviceId) =>
      remoteOff() ? refuse() : (read?.()?.keepSecrets(deviceId) ?? refuse()),
    "inf:standby:ready": (deviceId) => {
      const standbys = read?.();
      if (!standbys || remoteOff()) throw new Error(refuse().text);
      return standbys.ready(deviceId);
    },
    "inf:standby:other-home": (other) => ({
      ok: !remoteOff() && (read?.()?.otherHome(other).ok ?? false),
    }),
    "inf:standby:keep-home": (choice) =>
      remoteOff() && choice !== "here" ? refuse() : (read?.()?.keepHome(choice) ?? refuse()),
  };
}
