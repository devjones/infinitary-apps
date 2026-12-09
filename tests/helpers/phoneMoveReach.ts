import { createKeyIdentity } from "@core/devices/identity";
import { DEVICE_REACH_WAIT_MS, devicesReach } from "@core/homeMove/devicesReach";
import { ReachListener } from "@core/homeMove/reach";
import { homeViewWindows } from "@core/viewWindows";
import { isPhone } from "@shared/devices";
import { HOME_MOVE_REACH_PHONE_CHANGE } from "@shared/homeMove";
import { claimedPort } from "./claimedPort";

/**
 * The move-reach part (scripts/phone-test-plan.ts) on the test home: the computer a move goes to, standing in as the
 * core's own reach listener with a key of its own (`ReachListener`), which the home asks the phone to check through the
 * core's own window ask (`devicesReach`, `ViewWindows`); and the home answering at another port while the phone keeps
 * the old one, with another computer's key and a closed port beside it for Try it.
 */
export type PhoneMoveReachHome = {
  workDevices: Parameters<typeof homeViewWindows>[0] & {
    phoneSupports(device: string, change: string): boolean;
  };
  computers: () => ReturnType<Parameters<typeof devicesReach>[0]["devices"]>;
  /** Ends the home's connection and opens it again at `port`. */
  listenAt: (port: number) => Promise<void>;
};

export function phoneMoveReachControls(home: PhoneMoveReachHome) {
  // The core's window asks are its own; the phone's answers to these asks are handed here (`heard`).
  const windows = homeViewWindows(home.workDevices);
  const listeners: ReachListener[] = [];
  const given: string[] = [];
  let onGiven: (() => void) | null = null;
  const listening = (port: number) => {
    const own = createKeyIdentity("Test Mac Studio");
    const listener = new ReachListener({
      own: () => own,
      addresses: () => [`127.0.0.1:${port}`],
      log: () => {},
    });
    listeners.push(listener);
    return { listener, pin: own.pin };
  };
  const phone = () => {
    const found = home.computers().find((device) => isPhone(device));
    if (!found) throw new Error("No phone is paired with the test home");
    return found;
  };
  return {
    /**
     * Hands the phone's `inf:view:answer` to these asks too; the core's own window asks hold none of their ids, and
     * answer it as they answer any other. Notes each address the phone gave the home, which the core keeps or not.
     */
    heard(channel: string, args: unknown, actor: unknown): void {
      if (channel === "inf:devices:added-address:add" && Array.isArray(args)) {
        given.push(String(args[0]));
        onGiven?.();
      }
      if (channel !== "inf:view:answer" || !Array.isArray(args)) return;
      const [id, answer] = args as [unknown, unknown];
      if (typeof id === "string")
        windows.answered(id, answer, actor as Parameters<typeof windows.answered>[2]);
    },
    async command(command: string): Promise<unknown> {
      switch (command) {
        // A move's reach check: the computer it goes to listens at one address with its own key, and the home asks
        // the phone to dial that address and a port nothing listens on, as it asks every device before a move.
        case "POST move-reach-ask": {
          const to = await claimedPort();
          const closed = await claimedPort();
          const { listener, pin } = listening(to);
          const listened = await listener.answer();
          if (listened.addresses.some((each) => "failure" in each))
            throw new Error(
              `The computer a move goes to could not listen: ${JSON.stringify(listened)}`,
            );
          const ask = { addresses: [`127.0.0.1:${to}`, `127.0.0.1:${closed}`], pin };
          const { id } = phone();
          let answer: unknown = null;
          const found = await devicesReach(
            {
              devices: home.computers,
              work: { speaks: () => false, ask: async () => null },
              window: { speaks: () => false, ask: async () => null },
              phone: {
                speaks: (deviceId) =>
                  home.workDevices.phoneSupports(deviceId, HOME_MOVE_REACH_PHONE_CHANGE),
                ask: async (deviceId, name, dialAsk) => {
                  const asked = await windows.ask(
                    { deviceId, name },
                    "inf:devices:reach",
                    [dialAsk],
                    undefined,
                    { change: HOME_MOVE_REACH_PHONE_CHANGE, waitMs: DEVICE_REACH_WAIT_MS },
                  );
                  answer = asked.result;
                  return asked.result;
                },
              },
            },
            "test-mac-studio",
            ask,
          );
          return { asked: ask.addresses, found: found.find((each) => each.id === id), answer };
        }
        // The home now answers at another port the phone does not keep; another computer's key answers at a third, and
        // nothing at a fourth.
        case "POST reach-another-start": {
          const otherPort = await claimedPort();
          const { listener } = listening(otherPort);
          await listener.answer();
          const closed = await claimedPort();
          const moved = await claimedPort();
          await home.listenAt(moved);
          return {
            otherKey: `127.0.0.1:${otherPort}`,
            closed: `127.0.0.1:${closed}`,
            moved: `127.0.0.1:${moved}`,
          };
        }
        // The phone gives the address once its connection there is in reach, which may come after the page shows it.
        case "GET reach-another-given": {
          if (given.length === 0)
            await new Promise<void>((resolve) => {
              const limit = setTimeout(resolve, 20_000);
              onGiven = () => {
                clearTimeout(limit);
                resolve();
              };
            });
          onGiven = null;
          return { given };
        }
        default:
          return undefined;
      }
    },
    stop(): void {
      for (const listener of listeners) listener.close();
    },
  };
}
