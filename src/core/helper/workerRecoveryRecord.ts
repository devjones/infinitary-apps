import { z } from "zod";
import { installedSchema } from "./installedWorker";
import { predecessorXml } from "./windowsTask";

const serviceSchema = z.object({ label: z.string().min(1), file: z.string().min(1) });
const workerDefinitionSchema = z.object({
  service: serviceSchema,
  before: serviceSchema.nullable(),
  priorFile: z.string().nullable(),
  priorLogin: z.boolean(),
  beforeLogin: z.boolean().optional(),
  beforeUnit: z.string().optional(),
  beforeWindows: z
    .object({
      file: z.string().nullable(),
      definition: z.string().nullable(),
      enabled: z.boolean(),
    })
    .optional(),
  priorWindowsAbsent: z.literal(true).optional(),
  stagedUnit: z.string().optional(),
});
export type WorkerDefinition = z.infer<typeof workerDefinitionSchema>;
export const workerRecoverySchema = z.object({
  definition: workerDefinitionSchema.optional(),
  disposalBackup: z
    .string()
    .regex(/^\d+:\d+$/)
    .nullable()
    .optional(),
  pauseOnly: z.literal(true).optional(),
  resumePrior: z.boolean().nullable().optional(),
  priorInstall: installedSchema.omit({ version: true }).nullable().optional(),
  enrollment: z.tuple([z.string(), z.string()]).optional(),
  previous: z.string().nullable(),
  pairs: z.array(z.object({ from: z.string(), to: z.string(), copy: z.literal(true).optional() })),
  remove: z.string().nullable(),
  unpublishedApp: z
    .string()
    .regex(/^\d+:\d+$/)
    .optional(),
});
export type WorkerRecovery = z.infer<typeof workerRecoverySchema>;
export type WorkerRecoveryFiles = Omit<
  WorkerRecovery,
  "definition" | "priorInstall" | "enrollment" | "pauseOnly" | "resumePrior" | "disposalBackup"
>;

export const capturedWindowsPrior = ({ priorFile, priorWindowsAbsent }: WorkerDefinition) =>
  priorFile && !priorWindowsAbsent
    ? Buffer.from(priorFile, "base64").toString("utf16le")
    : undefined;
export const resumeDefinitions = (saved?: WorkerDefinition) =>
  saved?.beforeWindows
    ? [predecessorXml(saved.beforeWindows)]
    : saved && saved.before?.label === saved.service.label
      ? [capturedWindowsPrior(saved)]
      : undefined;
