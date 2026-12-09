import { lstatSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { workLabels } from "@shared/codeNames";
import { z } from "zod";
import { LINUX_APP_FILE } from "../devices/farSystems";
import { writePrivate } from "../devices/identity";
import type { BackgroundContext } from "./background";
import {
  type Installed,
  NEXT_LOGIN_APP_NAME,
  readInstalledStrict,
  type Service,
} from "./installedWorker";
import { unitStartsApp } from "./packageRecoveryFiles";
import {
  effectiveLinuxUnit,
  systemdLifecycle,
  systemdUserUnits,
  wantedBy,
} from "./serviceLifecycle";
import { trialInProgress } from "./updateTrial";
import { workerMaintenanceClaim } from "./workerMaintenance";
import { effectiveWorkerRoute, linuxMainPid } from "./workerService";

const record = (dataDir: string) => join(dataDir, "retained-app-images.json");
const imageName = (name: string) => name === LINUX_APP_FILE || NEXT_LOGIN_APP_NAME.test(name);
const entries = z.strictObject({
  version: z.literal(1),
  images: z.array(
    z.strictObject({ name: z.string().refine(imageName), identity: z.string(), label: z.string() }),
  ),
});
type Image = z.infer<typeof entries>["images"][number];
type Linux = Extract<BackgroundContext, { systemctl: unknown }>;
const entry = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const identity = (file: ReturnType<typeof entry>) =>
  file?.isFile() ? `${file.dev}:${file.ino}:${file.ctimeNs}` : null;

function imagesAt(dataDir: string): Image[] {
  const file = record(dataDir);
  const stat = entry(file);
  if (!stat) return [];
  if (!stat.isFile()) throw new Error("The AppImage retention record is not a regular file.");
  return entries.parse(JSON.parse(readFileSync(file, "utf8"))).images;
}

function keep(dataDir: string, images: Image[]) {
  if (images.length) writePrivate(record(dataDir), JSON.stringify({ version: 1, images }));
  else rmSync(record(dataDir), { force: true });
}

function serviceFor(context: Linux, label: string): Service | null {
  if (!workLabels(context.flavor).some((name) => `${name}.service` === label)) return null;
  return { label, file: join(systemdUserUnits(context.configHome), label) };
}

/** Publishing a different next-login image does not prove that the previous unit let go of these bytes. */
export function retainOfflineAppImage(context: Linux, before: Installed): void {
  if (!before.app || !before.service) return;
  const { dataDir } = context;
  const appDir = join(dataDir, "app");
  const name = basename(before.app);
  if (!imageName(name)) return;
  const owned = serviceFor(context, before.service.label);
  const image =
    isAbsolute(before.app) && dirname(before.app) === appDir && entry(appDir)?.isDirectory()
      ? identity(entry(before.app))
      : null;
  if (
    !image ||
    owned?.file !== before.service.file ||
    !unitStartsApp(dataDir, owned.file, before.app)
  )
    throw new Error("Cannot verify the AppImage selected before the offline update.");
  const images = imagesAt(dataDir).filter((saved) => saved.name !== name);
  keep(dataDir, [...images, { name, identity: image, label: owned.label }]);
}

async function noLongerLoaded(context: Linux, service: Service): Promise<boolean> {
  const unwritten = () => !entry(service.file) && !entry(wantedBy(service.file));
  if (!unwritten()) return false;
  const systemd = systemdLifecycle(context.systemctl, context.uid, context.runtime);
  const state = await effectiveLinuxUnit(context.systemctl, service);
  return (
    (state
      ? state.absent && (await systemd.activity(service.label)) === "stopped"
      : (await systemd.readiness()) === "at-login") && unwritten()
  );
}

async function retire(
  context: Linux,
  installed: Installed,
  selectedIsRunning: (() => Promise<boolean>) | null,
  stillAllowed: () => boolean,
): Promise<boolean> {
  const { dataDir } = context;
  const images = imagesAt(dataDir);
  if (!images.length) return true;
  const appDir = join(dataDir, "app");
  const initialDir = entry(appDir);
  if (!initialDir?.isDirectory()) return false;
  const remaining: Image[] = [];
  for (const image of images) {
    const path = join(appDir, image.name);
    const service = serviceFor(context, image.label);
    const selected = service?.file === installed.service?.file;
    const canRemove =
      service &&
      (selectedIsRunning && selected
        ? path !== installed.app && (await selectedIsRunning())
        : (!selectedIsRunning || path !== installed.app) &&
          (await noLongerLoaded(context, service)));
    const currentDir = entry(appDir);
    if (
      !canRemove ||
      !stillAllowed() ||
      !currentDir?.isDirectory() ||
      currentDir.dev !== initialDir.dev ||
      currentDir.ino !== initialDir.ino ||
      JSON.stringify(readInstalledStrict(dataDir)) !== JSON.stringify(installed)
    ) {
      remaining.push(image);
      continue;
    }
    const target = entry(path);
    if (path !== installed.app && identity(target) === image.identity) rmSync(path);
  }
  if (remaining.length !== images.length) keep(dataDir, remaining);
  return remaining.length === 0;
}

/** After the selected worker reaches its home, verify it is the run systemd starts for this folder. */
export async function retireAcknowledgedAppImages(
  context: BackgroundContext,
  allowed: () => boolean,
): Promise<void> {
  if (!("systemctl" in context)) return;
  const { dataDir } = context;
  const release = workerMaintenanceClaim(dataDir);
  if (!release) return;
  try {
    const ready = () => allowed() && !trialInProgress(dataDir, true);
    if (!ready() || !entry(record(dataDir))) return;
    const installed = readInstalledStrict(dataDir);
    const { app, service } = installed;
    if (
      !app ||
      !service ||
      context.workLauncher?.executable !== app ||
      serviceFor(context, service.label)?.file !== service.file
    )
      return;
    const running = async () =>
      (await linuxMainPid(context, service)) === process.pid &&
      (await effectiveWorkerRoute(context, service)) === "owned" &&
      unitStartsApp(dataDir, service.file, app);
    await retire(context, installed, running, ready);
  } finally {
    release();
  }
}

export async function retireRemovedAppImages(
  context: BackgroundContext | null,
  installed: Installed,
): Promise<boolean> {
  if (!context || !("systemctl" in context)) return true;
  return retire(context, installed, null, () => true);
}
