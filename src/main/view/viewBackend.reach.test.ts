import type { HomeLinkOptions } from "@core/devices/homeLink";
import { createKeyIdentity } from "@core/devices/identity";
import { JoinedHome } from "@core/devices/joinedHome";
import { ReachListener } from "@core/homeMove/reach";
import type { UpdateChecker } from "@core/update/updateChecker";
import { PROTOCOL_VERSION } from "@shared/ipc";
import { WINDOW_ASK_LIVE } from "@shared/windowAsks";
import { afterEach, expect, it } from "vitest";
import { claimedPort } from "../../../tests/helpers/claimedPort";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { ViewBackend } from "./viewBackend";

const views: ViewBackend[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.dispose();
});

const notUsed = (action: keyof UpdateChecker) => () => {
  throw new Error(`The update checker's ${action} is not used by this test.`);
};

const unusedUpdates: UpdateChecker = {
  getStatus: notUsed("getStatus"),
  checkNow: notUsed("checkNow"),
  setChannel: notUsed("setChannel"),
  openReleasePage: notUsed("openReleasePage"),
  install: notUsed("install"),
  later: notUsed("later"),
};

// Your devices check the computer a first mate moves to (outside request #386,
// the Mac's window empty after a move): this Mac's window answers the home's
// ask itself, dialing from here with a real pinned TLS dial, and never hands it
// to the first mate there as a request.
it("answers the home's reach ask from this Mac, pinned to the key it names, and asks the home nothing", async () => {
  const mini = createKeyIdentity("Mac mini");
  const [listening, closed] = await Promise.all([claimedPort(), claimedPort()]);
  const listener = new ReachListener({
    own: () => mini,
    addresses: () => [`127.0.0.1:${listening}`],
    log: () => {},
  });
  await listener.answer();
  const invoked: { channel: string; args: unknown }[] = [];
  let hear: HomeLinkOptions["onLive"];
  const view = new ViewBackend({
    joined: new JoinedHome(scratchDir("view-reach-")),
    record: {
      version: 1,
      grant: {
        at: "127.0.0.1:1",
        homeKey: "unused",
        deviceId: "view",
        kind: "view",
        key: "unused",
        cert: "unused",
      },
      name: null,
      joinedAt: 1,
    },
    broadcast: () => {},
    notifications: { supported: () => false, focused: () => true, show: () => {} },
    onThisMac: () => {},
    onRemoved: () => {},
    updates: unusedUpdates,
    link: (options) => {
      hear = options.onLive;
      return {
        start: () => {},
        state: () => ({
          contact: "in-reach",
          access: "full",
          homeVersion: PROTOCOL_VERSION,
          homeChanges: [],
          name: null,
          takesWork: null,
          onHomeMac: null,
          heardAt: null,
          removed: false,
        }),
        invoke: (async (channel: string, args: unknown) => {
          invoked.push({ channel, args });
          return { ok: true };
        }) as never,
        leave: async () => true,
        close: () => {},
      };
    },
  });
  views.push(view);
  try {
    hear?.(WINDOW_ASK_LIVE, {
      id: "ask-1",
      deviceId: "view",
      channel: "inf:devices:reach",
      args: [{ addresses: [`127.0.0.1:${listening}`, `127.0.0.1:${closed}`], pin: mini.pin }],
    });
    await expect.poll(() => invoked.length, { timeout: 4_000 }).toBe(1);
    expect(invoked).toEqual([
      {
        channel: "inf:view:answer",
        args: [
          "ask-1",
          {
            ok: true,
            result: {
              addresses: [
                { address: `127.0.0.1:${listening}` },
                { address: `127.0.0.1:${closed}`, why: "refused" },
              ],
            },
          },
        ],
      },
    ]);
  } finally {
    listener.close();
  }
});
