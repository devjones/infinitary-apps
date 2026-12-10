import { randomUUID } from "node:crypto";
import { type DeviceView, deviceLabel, wordedDeviceLabel } from "@shared/devices";
import { formatList } from "@shared/i18n/format";
import * as m from "@shared/i18n/messages.generated";
import { UPDATE_SAVE_LIMIT_MS } from "@shared/workUpdate";
import type { ComputersOptions, DeviceUpdateEvent } from "./computersOptions";

/**
 * How saving a computer's crew's work before its update ended (`save`):
 * `later` when Update later let it go, `letGo` when its limit passed and
 * the update was let go, naming the tasks it still waited for then.
 */
export type WorkSave = "saved" | "later" | { letGo: string[] };

/**
 * Nothing there was replaced once its crew's work was saved: Update later, or
 * the save's limit, let it go, or it already ran this Mac's version (`caught-up`).
 */
export class UpdateLetGo extends Error {
  constructor(readonly why: Exclude<WorkSave, "saved"> | "caught-up") {
    // i18n-exempt: an internal signal the update route catches, never shown; its feed line is the catalog's.
    super("The update was let go before anything was replaced.");
    this.name = "UpdateLetGo";
  }
}

export type WorkSavesHost = Pick<ComputersOptions, "pauseTasks" | "now" | "schedule"> & {
  emitUpdate?: ((event: DeviceUpdateEvent) => void) | undefined;
  /** Runs `run` once after `ms`, answering how to cancel it, when the options give no schedule. */
  timer: (ms: number, run: () => void) => () => void;
  /** The list changed. */
  changed: () => void;
  /** Whether the computer's save is for a restart, whose minute is not the limit its row names. */
  restarting: (deviceId: string) => boolean;
  /** Whether the computer is being updated from this Mac now. */
  updating: (deviceId: string) => boolean;
};

/**
 * Each computer's crew's work saved before its update (docs/devices.md,
 * "Saving work before an update"), with Update later while it saves and
 * Update now once its limit let the update go. Kept only in memory.
 */
export class ComputerWorkSaves {
  /**
   * Computers whose crew's work is being saved before their update, each
   * with Update later's control, the tasks it waits for and when its limit passes.
   */
  private readonly saving = new Map<
    string,
    { controller: AbortController; tasks: string[]; until: number }
  >();
  /**
   * Computers whose last update's save passed its limit and let the update
   * go, each with the tasks it still waited for and what that update brought
   * it to (`target`): the row offers Update now for that same target until
   * that computer's next update's save starts - an answer to a question asked
   * again (`askAgain`) never ends it - or it no longer needs that update.
   */
  private readonly letGo = new Map<string, { tasks: string[]; target: string | undefined }>();
  /**
   * The let-go each computer's last save cut for (`cut`), and the question
   * its update asked again with the cut it carries, if any (`asked`): Update
   * now cuts again only for that question's answer, never shown as an offer
   * of its own; any other update's save there drops it.
   */
  private readonly cut = new Map<string, { tasks: string[]; target: string | undefined }>();
  private readonly asked = new Map<
    string,
    { id: string; offer: { tasks: string[]; target: string | undefined } | undefined }
  >();

  constructor(private readonly host: WorkSavesHost) {}

  /**
   * Its crew's work is saved before anything there stops: once the
   * computer's own save says what it waits for, its row says Saving work,
   * naming those tasks and when the limit passes, and offers Update later.
   * One whose turns are cut instead says nothing of it. `later` once Update
   * later let the update go first. A save that could not finish - the
   * computer went out of reach and did not come back - is `lost`'s refusal.
   *
   * This computer counts the limit from the save's start, whatever version
   * the computer runs, even when it never hears its stop: an update's save
   * (`UPDATE_SAVE_LIMIT_MS`) is let go there, answering the tasks it still
   * waited for, and its row offers Update now; a restart's (`RESTART_SAVE_MS`)
   * goes on. An update's save ends the row's Update now, unless it answers a
   * question asked again (`answering`), which takes only that question's cut
   * and leaves the row's Update now offered; with `now` (Update
   * now) it cuts the turns there from here, as for a computer that does not
   * save its own work, with no wait - only when the last save let go an
   * update to this same `target`, which is taken here, past every question
   * the update asked first. Any other save waits as Update does. Once
   * `caughtUp` reads true the computer runs this Mac's version: it is saved.
   */
  async save(
    device: DeviceView,
    lost?: () => never,
    how: {
      limitMs?: number;
      atLimit?: "go-on" | "let-go";
      now?: boolean;
      caughtUp?: () => boolean;
      /** What this update brings the computer to: a let-go offers Update now for it alone. */
      target?: string | undefined;
      /** The id the question its update asked again named (`askAgain`): only its answer takes that kept cut. */
      answering?: string | undefined;
    } = {},
  ): Promise<WorkSave> {
    const pause = this.host.pauseTasks;
    if (!pause) return "saved";
    // A restart's save (`go-on`) leaves the update's offers as they stand.
    let offer: { tasks: string[]; target: string | undefined } | undefined;
    if (how.atLimit !== "go-on") {
      const asked = this.asked.get(device.id);
      // An answer to a question asked again (`answering`) takes only the cut
      // that question kept: a let-go since is no one's click yet, and stays offered.
      if (how.answering === undefined) {
        offer = this.letGo.get(device.id);
        if (this.letGo.delete(device.id)) this.host.changed();
      } else if (asked?.id === how.answering) offer = asked.offer;
      this.asked.delete(device.id);
      this.cut.delete(device.id);
    }
    // A computer that caught up meanwhile (`caughtUp`) needs no update: its turns are never cut.
    const cut =
      how.now === true && offer !== undefined && offer.target === how.target && !how.caughtUp?.()
        ? offer
        : undefined;
    if (cut) this.cut.set(device.id, cut);
    const limitMs = how.limitMs ?? UPDATE_SAVE_LIMIT_MS;
    const own = {
      controller: new AbortController(),
      tasks: [] as string[],
      until: this.host.now() + limitMs,
    };
    let open = true;
    let stopLimit = () => {};
    const limit = new Promise<"timed-out">((resolve) => {
      stopLimit = (this.host.schedule ?? this.host.timer)(limitMs, () => {
        own.controller.abort();
        resolve("timed-out");
      });
    });
    try {
      const saving = pause(device.id, {
        ...(how.caughtUp ? { caughtUp: how.caughtUp } : {}),
        signal: own.controller.signal,
        waiting: (tasks) => {
          if (!open || own.controller.signal.aborted) return;
          own.tasks = tasks;
          this.saving.set(device.id, own);
          this.host.changed();
        },
        ...(cut ? { now: true } : {}),
      });
      const outcome = await Promise.race([saving, limit]);
      if (outcome === "saved") return "saved";
      if (outcome === "withdrawn") return "later";
      saving.catch(() => {});
      if (how.atLimit === "go-on") return "saved";
      const tasks = [...own.tasks];
      this.letGo.set(device.id, { tasks, target: how.target });
      return { letGo: tasks };
    } catch (caught) {
      console.warn(`[devices] could not save the work on ${deviceLabel(device)}:`, caught);
      if (how.caughtUp?.()) return "saved";
      if (lost) return lost();
      throw caught;
    } finally {
      stopLimit();
      open = false;
      if (this.saving.get(device.id) === own) {
        this.saving.delete(device.id);
        this.host.changed();
      }
    }
  }

  /** Whether the computer's last update save cut its turns from here (Update now), leaving nothing held there. */
  cutTurns(deviceId: string): boolean {
    return this.cut.has(deviceId);
  }

  /**
   * Update later: lets a computer's update go while its crew's work is
   * being saved, so nothing there is replaced and its work carries on.
   * False when none is being saved.
   */
  later(deviceId: string): boolean {
    const saving = this.saving.get(deviceId);
    if (!saving) return false;
    saving.controller.abort();
    this.saving.delete(deviceId);
    this.host.changed();
    return true;
  }

  /**
   * Its update asks a question again past its save (a password sudo did not
   * take, or a drop that left the computer on its old version): the answer's
   * save names the id this returns (`answering`). Past a save that cut, that
   * save cuts for the same let-go too, with no wait, as the first did, and no
   * other save takes it, not even another window's answer to a question
   * asked before; past one that did not, it waits as Update does, whatever
   * the row offers since.
   */
  askAgain(deviceId: string): string {
    const id = randomUUID();
    this.asked.set(deviceId, { id, offer: this.cut.get(deviceId) });
    return id;
  }

  /**
   * The update was let go before anything there stopped: the feed says so,
   * once, and why - Update later, or the save's limit passing, naming the
   * tasks whose work still ran there, or none when the save had named none
   * yet, as while it waited on the last save's release there.
   */
  sayLetGo(device: DeviceView, why: Exclude<WorkSave, "saved">): void {
    const shown = wordedDeviceLabel(device);
    const minutes = String(UPDATE_SAVE_LIMIT_MS / 60_000);
    this.host.emitUpdate?.({
      type: "device_update",
      deviceId: device.id,
      name: deviceLabel(device),
      stage: "done",
      text:
        why === "later"
          ? m.devicesUpdateLetGo({ device: shown })
          : why.letGo.length > 0
            ? m.devicesUpdateLetGoLimit({ device: shown, minutes, tasks: formatList(why.letGo) })
            : m.devicesUpdateLetGoLimitUnnamed({ device: shown, minutes }),
      tone: "info",
    });
    this.host.changed();
  }

  /**
   * What the crew's work is doing around the computer's update, for its row:
   * saving before it, naming the tasks it waits for, resuming after it until
   * each turn it stopped has started again, or let go at its limit - offered
   * only while it is still behind that same `target`, and retired otherwise.
   */
  workOf(
    deviceId: string,
    resuming: ReadonlyMap<string, readonly string[]>,
    target: { behind: boolean; target: string | undefined },
  ): Pick<DeviceView, "updateWork" | "updateLetGo"> {
    const saving = this.saving.get(deviceId);
    if (saving)
      return {
        updateWork: {
          state: "saving",
          tasks: saving.tasks,
          ...(this.host.restarting(deviceId) ? {} : { until: saving.until }),
        },
      };
    if (this.host.updating(deviceId)) return {};
    const kept = this.letGo.get(deviceId);
    // Caught up by other means, or behind another target: that update is not needed.
    if (kept && (!target.behind || kept.target !== target.target)) this.letGo.delete(deviceId);
    const letGo = this.letGo.get(deviceId)?.tasks;
    const tasks = resuming.get(deviceId) ?? [];
    return {
      ...(tasks.length > 0 ? { updateWork: { state: "resuming", tasks: [...tasks] } } : {}),
      ...(letGo ? { updateLetGo: { tasks: [...letGo] } } : {}),
    };
  }
}
