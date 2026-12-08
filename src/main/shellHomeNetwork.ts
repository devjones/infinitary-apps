import type { CoreServices } from "@core/coreServices";
export function followHomeNetwork(
  services: Pick<CoreServices, "policy" | "devices" | "sshConnections" | "resetFarewells">,
): () => Promise<void> {
  // It listens where this Mac is now, and Devices says it, as the network
  // moves (docs/devices.md).
  let stopRemote: (() => Promise<void>) | undefined;
  const stopCurrent = () => {
    const stop = stopRemote;
    stopRemote = undefined;
    return stop?.() ?? Promise.resolve();
  };
  const followRemote = () => {
    if (services.policy.current().effective.disableRemoteAccess) {
      void stopCurrent();
      return;
    }
    if (stopRemote) return;
    const unfollow = services.devices.followNetwork();
    const stopConnections = services.sshConnections.start();
    const stopFarewells = services.resetFarewells.start();
    stopRemote = () => {
      unfollow();
      stopFarewells();
      return stopConnections();
    };
  };
  const stopFollowingPolicy = services.policy.subscribe(followRemote);
  followRemote();
  return () => {
    stopFollowingPolicy();
    return stopCurrent();
  };
}

/**
 * Closes a home in order - its connection, then its SSH connections, through
 * which devices hear it quit, then its core - running every step even when an
 * earlier one fails, and rejecting with the first failure once all have run.
 */
export async function closeHome(mode: {
  connection: { close: () => Promise<void> };
  stopSsh: () => Promise<void>;
  core: { dispose: () => Promise<void> };
}): Promise<void> {
  let failed: { error: unknown } | undefined;
  for (const step of [
    () => mode.connection.close(),
    () => mode.stopSsh(),
    () => mode.core.dispose(),
  ]) {
    try {
      await step();
    } catch (error) {
      failed ??= { error };
    }
  }
  if (failed) throw failed.error;
}
