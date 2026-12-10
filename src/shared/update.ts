import { z } from "zod";
import { updateChannelSchema } from "./updateChannel";
import { UPDATE_PROBLEMS } from "./updateWords";

/** Which updates an installation is offered, in a module of its own the release's feed writer loads. */
export { type UpdateChannel, updateChannelSchema } from "./updateChannel";

/**
 * What the crew's work is doing around this computer's own update
 * (docs/alpha.md, "Saving work before an update"): `saving` while running
 * work stops where nothing is lost, before the copy is replaced; `resuming`
 * after the restart, until each turn the update stopped has started again.
 */
export const updateWorkSchema = z.object({
  state: z.enum(["saving", "resuming"]),
  /**
   * Saving: each task whose running work the update waits for, by its
   * title. Resuming: each task whose work has not started again.
   */
  tasks: z.array(z.string()),
  /**
   * Saving: when the save's limit passes (`UPDATE_SAVE_LIMIT_MS`), in
   * milliseconds since the epoch, after which the update is let go.
   * Absent from an older core, and from a save with no limit.
   */
  until: z.number().optional(),
});
export type UpdateWork = z.infer<typeof updateWorkSchema>;

/**
 * An update its save let go at its limit (`UPDATE_SAVE_LIMIT_MS`; docs/alpha.md,
 * "Saving work before an update"): nothing was replaced, and each task whose
 * running work it still waited for then, by its title. Update now updates with
 * no wait, cutting that work, which carries on after the update.
 */
export const updateLetGoSchema = z.object({ tasks: z.array(z.string()) });
export type UpdateLetGo = z.infer<typeof updateLetGoSchema>;

/** How an install is asked: `now`, Update now, cuts running work instead of waiting for it. */
export const updateInstallOptionsSchema = z.strictObject({ now: z.literal(true).optional() });
export type UpdateInstallOptions = z.infer<typeof updateInstallOptionsSchema>;

export const updateStatusSchema = z.object({
  currentVersion: z.string(),
  /** The subscription the status was read for. */
  channel: updateChannelSchema,
  latestVersion: z.string().nullable(),
  updateAvailable: z.boolean(),
  releaseUrl: z.string().nullable(),
  /**
   * The command that installs the offered version by hand, shown selectable
   * in the panel: the installed channel's cask upgrade on a Mac, the package
   * manager's on Arch or NixOS, or the system installer's when installing
   * from the app could not finish. Empty when there is none.
   */
  upgradeCommand: z.string(),
  /**
   * Present when the app installs the offered version itself (a deb, an rpm
   * or an AppImage on Linux; docs/alpha.md "Updates on Linux").
   */
  install: z
    .object({
      /** The system asks for the person's password before it installs. */
      asksPassword: z.boolean(),
      /** A Mac update downloads, verifies and restarts only after consent. */
      restarts: z.boolean().optional(),
    })
    .optional(),
  /** The local app owns a persistent choice, independently of the installed version. */
  channelChoice: z.boolean().optional(),
  phase: z.enum(["idle", "checking", "downloading", "installing", "ready", "error"]).optional(),
  percent: z.number().min(0).max(100).optional(),
  problem: z.string().optional(),
  notice: z.string().optional(),
  /**
   * When the release source last answered a check, in milliseconds since the
   * epoch: the up-to-date line says how long ago (docs/alpha.md "Update
   * channels"). Absent before a first answer, and from an older core.
   */
  checkedAt: z.number().optional(),
  /** The crew's work around this update, while there is any to save or resume. */
  work: updateWorkSchema.optional(),
  /** The last update's save passed its limit and let it go, until the next install. */
  letGo: updateLetGoSchema.optional(),
  /**
   * A copy run from source by `pnpm dev`'s starter (docs/alpha.md, "Updates
   * from source"): the branch it follows where the project lives, how many
   * commits that branch has that this copy lacks, and, when it has some,
   * why the copy cannot move forward to them. Its versions are short
   * commits. Absent for an installed copy, and from an older core.
   */
  source: z
    .object({
      branch: z.string(),
      behind: z.number().int().min(0),
      held: z.enum(["edited", "ahead"]).optional(),
    })
    .optional(),
  /**
   * The paired phone or Mac, by its name, that started the update under way
   * (`home-update.md`): the notice says so, beside Update later.
   */
  askedFrom: z.string().optional(),
  /**
   * The channel is set by this computer's administrator policy
   * (`updateChannel`, docs/managed-policy.md; `policy-locked-values.md`):
   * `channel` is the policy's, no choice changes it, and `sources` are the
   * policy's sources that set it, each by its kind and where it lives, its
   * policy addresses among them.
   * `cask` is the Homebrew cask a Homebrew copy follows. Absent with no
   * such policy, and from an older core.
   */
  channelLock: z
    .object({
      sources: z
        .array(z.object({ kind: z.string().max(64), location: z.string().max(4096) }))
        // POLICY_SOURCES_MAX plus POLICY_ADDRESSES_MAX, typed here because
        // importing ./managedPolicy carries its runbook schemas into the
        // phone's bundles; channelLock.test.ts holds the two equal.
        .max(144),
      cask: z.string().max(256).optional(),
    })
    .optional(),
});
export type UpdateStatus = z.infer<typeof updateStatusSchema>;

/** How installing the offered version ended, when the app is still running to say. */
export const updateInstallResultSchema = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({
    ok: z.literal(false),
    /** What happened and what to do, in the panel's own words. */
    problem: z.string(),
    /**
     * The person chose Update later while work was saved: nothing went
     * wrong, the update waits and the work carries on.
     */
    later: z.literal(true).optional(),
  }),
]);
export type UpdateInstallResult = z.infer<typeof updateInstallResultSchema>;

export const presenceSettingsSchema = z.object({
  startAtLogin: z.boolean(),
  showInDock: z.boolean(),
});
export type PresenceSettings = z.infer<typeof presenceSettingsSchema>;

/**
 * A copy whose installation the app could not confirm cannot check for
 * updates: it keeps its explanation and the releases page, and the app
 * menu's Check for Updates… is greyed out.
 */
export const checksUpdates = (status: UpdateStatus | null): boolean =>
  status?.problem !== UPDATE_PROBLEMS.unknownInstallation;
