import type { FmEvent } from "@shared/events";
import type { computerPortOf } from "../computers/computers";
import type { DeviceSetup } from "../devices/deviceSetup";
import type { HomeDevices } from "../devices/homeDevices";
import type { CrewSupervisor } from "../orchestrator/crewSupervisor";
import type { FirstmateAgent } from "../orchestrator/firstmateAgent";
import type { OfferAnswers } from "../orchestrator/offerAnswers";
import type { Ticker } from "../orchestrator/ticker";
import type { AccountVault } from "../pi/accountVault";
import { accountKey } from "../placed/placedAccounts";
import type { PlacedSessions } from "../placed/placedSessions";
import type { HomeQuota } from "../quota/homeQuota";
import { syncSignInAgainCards } from "../quota/needsReauth";
import type { HomeRouting } from "../routing/homeRouting";
import type { PlacedWorkScores } from "../routing/placedWork";
import type { TaskService } from "../tasks/taskService";
import { startHomeClaudeCards } from "./homeClaudeCards";

/**
 * The home's account cards on every computer - the Claude account cards and
 * the sign-in-again card (docs/claude-client.md, docs/quota.md) - and what a
 * cut-off, a changed login or a computer's own sign-ins set off as they change.
 */
export function startHomeAccountCards({
  deviceSignIns,
  computerPort,
  homeRouting,
  tasks,
  placed,
  supervisor,
  ticker,
  router,
  broadcastEvent,
  offerAnswers,
  vault,
  homeQuota,
  firstmate,
  scheduleWorkPresentation,
  placedWork,
  onDeviceCredits,
  deviceSetup,
  homeDevices,
}: {
  deviceSignIns: Pick<HomeDevices["signIns"], "view" | "lastSaid">;
  computerPort: ReturnType<typeof computerPortOf>;
  homeRouting: Pick<HomeRouting, "selectors">;
  tasks: TaskService;
  placed: Pick<PlacedSessions, "accountOf">;
  supervisor: Pick<CrewSupervisor, "moves" | "cards" | "facts" | "reconcileCutOffs" | "placement">;
  ticker: Ticker;
  router: HomeRouting["router"];
  broadcastEvent: (event: FmEvent) => void;
  offerAnswers: OfferAnswers;
  vault: Pick<
    AccountVault,
    "onCutOffChange" | "onLoginChange" | "onAllowanceReaderChange" | "onCustomLimitRefused"
  >;
  homeQuota: Pick<HomeQuota, "forgetLogin" | "readerChanged" | "limitRefused">;
  firstmate: Pick<FirstmateAgent, "onCutOffChanged">;
  scheduleWorkPresentation: (trigger?: string) => void;
  placedWork: Pick<PlacedWorkScores, "observe">;
  onDeviceCredits: (deviceId: string) => void;
  deviceSetup: Pick<DeviceSetup, "signInsChanged">;
  homeDevices: Pick<HomeDevices, "attachSignIns">;
}) {
  const claudeCardIds = () => deviceSignIns.view().map((computer) => computer.deviceId);
  const claudeCards = startHomeClaudeCards({
    computerIds: () => claudeCardIds(),
    computers: () => computerPort,
    selectors: () => homeRouting.selectors,
    tasks,
    boundAccount: (record) =>
      record.deviceId
        ? placed.accountOf(record.deviceId, record.id)
        : (record.accountId ?? undefined),
    waitsToRun: (taskId) => supervisor.facts.servesTurn(taskId, ticker.now()),
    router,
    supervisor,
    ticker,
    broadcastEvent,
    offerAnswers,
  });
  const syncClaudeCards = claudeCards.sync;
  // The sign-in-again card, only from proof, on every computer (needsReauth.ts).
  const syncSignInAgain = () =>
    syncSignInAgainCards(claudeCardIds(), computerPort, supervisor.cards);
  // A cut-off recorded or cleared is heard now, not at the next tick: a
  // held lane goes on the moment its account serves again, and so does a
  // paused seat.
  vault.onCutOffChange(() => {
    scheduleWorkPresentation("cutoff");
    supervisor.reconcileCutOffs();
    firstmate.onCutOffChanged();
    syncClaudeCards();
  });
  // A changed login (the machine's Claude login switched, say): what the old
  // login was refused or read is not this account's any more, so its saved
  // refusals and last reading go and a new reading is taken now
  // (docs/quota.md "A changed login"). Health and allowance share the
  // same store reader; there is no separate focus-time identity check.
  vault.onLoginChange((accountId) => homeQuota.forgetLogin(accountId));
  vault.onAllowanceReaderChange((accountId) => homeQuota.readerChanged(accountId));
  vault.onCustomLimitRefused((accountId) => homeQuota.limitRefused(accountId));
  // So is one a computer that runs work names on its own sign-ins; its
  // setup card reads them too, and a task waiting for a sign-in there
  // starts now rather than at the next tick.
  homeDevices.attachSignIns(
    (deviceId) => {
      const reading = deviceSignIns.lastSaid(deviceId)?.quota;
      if (reading) placedWork.observe(deviceId, reading);
      onDeviceCredits(deviceId);
      scheduleWorkPresentation("device-sign-ins");
      supervisor.reconcileCutOffs();
      deviceSetup.signInsChanged(deviceId);
      supervisor.placement.deviceSignInsChanged(deviceId);
      syncClaudeCards();
      syncSignInAgain();
    },
    (deviceId, accountId) => claudeCards.signInEnded(accountKey(deviceId, accountId)),
  );
  return { claudeCards, syncClaudeCards, syncSignInAgain };
}
