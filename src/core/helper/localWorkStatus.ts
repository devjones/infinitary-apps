import type { NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { formatDateTime } from "@shared/i18n/format";
import * as m from "@shared/i18n/messages.generated";
import { JoinedHome } from "../devices/joinedHome";
import { readStandbyState } from "../standby/keeper";
import { readCopyPeers } from "../standby/peers";
import { type CleanUpResult, LEFT_CLAUDE_ACCOUNTS } from "./cleanUp";
import { homePlace } from "./homePlace";
import { FolderBusyError, folderHolder, lockFolder } from "./lock";
import { helperWords } from "./words";

/**
 * A removal an earlier run could not finish (docs/helper.md, "Removed"): its
 * home let it go, so this run finishes it instead of dialing, and says what
 * is still left. Null when no removal waits here, `busy` while another
 * process holds the folder.
 */
export async function finishRemoval(options: {
  dataDir: string;
  say: (lines: readonly string[]) => void;
  cleanUp: () => Promise<CleanUpResult>;
}): Promise<CleanUpResult | "busy" | null> {
  const { dataDir, say } = options;
  const joinedHome = new JoinedHome(dataDir, () => {});
  if (joinedHome.savedByNewer() || !joinedHome.removalPending()) return null;
  let release: () => void;
  try {
    release = lockFolder(dataDir);
  } catch (error) {
    if (!(error instanceof FolderBusyError)) throw error;
    say(helperWords.busy);
    return "busy";
  }
  try {
    // Read again under the lock: another run may have finished it, or a join begun.
    if (joinedHome.savedByNewer() || !joinedHome.removalPending()) return null;
    const result = await options.cleanUp();
    say(
      helperWords.cleanedUp(
        result.kept,
        result.unreadable,
        result.unremoved,
        result.claude ? { claude: result.claude } : {},
      ),
    );
    return result;
  } finally {
    release();
  }
}

/** What this user has joined, in words, without dialing or taking the folder. */
export function helperStatus(
  dataDir: string,
  options: {
    interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
    formatTime?: (ms: number) => string;
  } = {},
): readonly string[] {
  const joinedHome = new JoinedHome(dataDir, () => {});
  const joined = joinedHome.read();
  if (!joined && joinedHome.savedByNewer()) return [m.devicesWorkSavedByNewer()];
  if (!joined) {
    const left = joinedHome.left();
    return left
      ? leftWords(dataDir, left.name, joinedHome.unfinished(), left.reason)
      : helperWords.notJoined;
  }
  const format = options.formatTime ?? ((ms: number) => formatDateTime(ms));
  const copy = readStandbyState(dataDir);
  const running = folderHolder(dataDir) !== null;
  return [
    ...helperWords.status(
      homePlace(joined.grant, options.interfaces),
      joined.name,
      joined.grant.at,
      format(joined.joinedAt),
      running,
    ),
    ...(copy.stream && copy.at !== null ? [helperWords.standby(format(copy.at))] : []),
    // Whether its run reaches each other copy now, as the run last saw it.
    ...(running
      ? readCopyPeers(dataDir).map((peer) => helperWords.copyPeer(peer.name, peer.state))
      : []),
  ];
}

/**
 * What a removal left, in words: the Claude logins Firstmate made here, whose
 * records the note keeps beside the paths for the work's own run, said as
 * that and never as a path.
 */
function leftWords(
  dataDir: string,
  name: string,
  unfinished: readonly string[] | null,
  reason: Parameters<typeof helperWords.left>[2],
): readonly string[] {
  const record = join(dataDir, LEFT_CLAUDE_ACCOUNTS);
  const paths = unfinished?.filter((path) => path !== record) ?? null;
  return helperWords.left(name, paths, reason, paths?.length !== unfinished?.length);
}
