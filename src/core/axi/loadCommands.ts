import { LOAD_COMMAND, loadDemandSchema } from "@shared/load";
import { RESOURCE_REFRESH_MS } from "@shared/resources";
import { encode } from "@toon-format/toon";
import { AxiError } from "axi-sdk-js";
import type { LoadCancel, LoadClaim, LoadGroup, LoadPeak, LoadReceipt } from "../placed/loadLine";
import type { TaskAxiCli } from "./cli";
import type { ChannelReply, IntegrationChannelAnswer } from "./protocol";

export type LoadOp =
  | "load.claim"
  | "load.read"
  | "load.receipt"
  | "load.groups"
  | "load.cancel"
  | "load.peak"
  | "load.own";
export type LoadConnection = {
  call: (
    command: string,
    op: LoadOp,
    input: LoadClaim | LoadReceipt | { hold: string } | { caller: number } | Record<string, never>,
  ) => Promise<ChannelReply<IntegrationChannelAnswer>>;
};

function answered(reply: ChannelReply<IntegrationChannelAnswer>): unknown {
  if (reply.kind !== "answer")
    throw new AxiError("The load request has not answered. No wrapped command started.", "BUSY");
  if (reply.answer.refused)
    throw new AxiError(reply.answer.text ?? "The load request was refused.", "REFUSED");
  return reply.answer.data ?? {};
}

function output(reply: ChannelReply<IntegrationChannelAnswer>): string {
  return `${encode(answered(reply))}\n`;
}

/** The words a cancel answers with: which run stopped, as what, and how. */
function cancelled(data: LoadCancel): string {
  // i18n-exempt: a command answer served to a model in English
  const how =
    data.signal === "none"
      ? "Its group had already ended"
      : data.signal === "KILL"
        ? "Its group ignored the termination signal for 5 seconds and was killed"
        : "Its group ended on a termination signal";
  // i18n-exempt: a command answer served to a model in English
  const was = data.state === "running" ? "its program had started" : "it was waiting in line";
  // i18n-exempt: a command answer served to a model in English
  return `${encode({ cancelled: data.id, was: data.state, signal: data.signal })}\n${encode({ result: `${how}; ${was}. It left this computer's line and keeps no place in it.` })}\n`;
}

const MIB = 1024 ** 2;

/**
 * The one line a run's wrapper prints on standard error when its program ends:
 * what the line measured beside what the caller declared, in the MiB the
 * declaration names. It reports only; the app never resizes a declaration.
 */
export function peakLine(peak: LoadPeak): string {
  // i18n-exempt: part of the wrapper's answer served to a model in English
  const declared = `${Math.ceil(peak.demand.memoryBytes / MIB)} MiB declared`;
  // i18n-exempt: part of the wrapper's answer served to a model in English
  const every = `one every ${RESOURCE_REFRESH_MS / 1000} seconds`;
  // i18n-exempt: a line the crewmate's shell reads, served to a model in English
  const measured =
    peak.peakBytes === undefined || peak.readings === 0
      ? `peak memory not measured: the run ended before the line's first reading of it (${every}); ${declared}`
      : `peak memory ${Math.ceil(peak.peakBytes / MIB)} MiB measured of ${declared} (summed resident memory of the run's processes, highest of ${peak.readings} ${peak.readings === 1 ? "reading" : "readings"}, ${every})`;
  // i18n-exempt: a line the crewmate's shell reads, served to a model in English
  return peak.ended
    ? measured
    : `${measured}; processes of the run still run, so its peak may still rise`;
}

export function loadAxi(
  version: string,
  connect: () => Promise<LoadConnection>,
): TaskAxiCli<LoadConnection> {
  return {
    name: LOAD_COMMAND,
    // i18n-exempt: command help served to a model in English
    description:
      "This task's declared heavy runs, in this computer's line. The line never kills, pauses or slows running work; only cancel stops a run, and only one of this task's own.",
    version,
    connect,
    // i18n-exempt: served to the crew in English
    bare: "this task's declared runs with each run's id, command and folder",
    // i18n-exempt: command help served to a model in English
    home: async (connection) =>
      `${output(await connection.call("load", "load.read", {}))}${encode({ help: [`Use ${LOAD_COMMAND} run --processors <number> --memory-mib <number> -- <program> [arguments]`, "The caller declares the whole run's needs, including processes it starts outside its tree.", `Use ${LOAD_COMMAND} cancel <id> to stop one of this task's runs, waiting or running; never stop a run by its command text or a process number.`] })}\n`,
    commands: {
      // i18n-exempt: command help served to a model in English
      cancel: {
        usage: "cancel <id>",
        description:
          "Stop one of this task's own runs, waiting or running, by the id the bare command lists: its whole process group takes a termination signal, and a kill if it is still there 5 seconds later. A run of another task reads as no run at all.",
        flags: {},
        run: async (args, connection) => {
          const [hold, ...rest] = args.positional;
          if (!hold || rest.length)
            throw new AxiError(
              `Name one run by its id; ${LOAD_COMMAND} lists this task's runs.`,
              "VALIDATION_ERROR",
            );
          return cancelled(
            answered(
              await connection.call(`cancel:${hold}`, "load.cancel", { hold }),
            ) as LoadCancel,
          );
        },
      },
      // i18n-exempt: command help served to a model in English
      peak: {
        usage: "peak --caller <pid>",
        description:
          "The run wrapper's request, once its program ends, for the run's measured peak memory beside its declaration, which it prints as its last line.",
        flags: { "--caller": "value" },
        run: async (args, connection) => {
          const caller = Number(args.flags["--caller"]);
          if (args.positional.length || !Number.isSafeInteger(caller) || caller <= 0)
            throw new AxiError(
              "Name the run's caller by its positive process number.",
              "VALIDATION_ERROR",
            );
          return `${peakLine(
            answered(await connection.call(`peak:${caller}`, "load.peak", { caller })) as LoadPeak,
          )}\n`;
        },
      },
      // i18n-exempt: command help served to a model in English
      own: {
        usage: "own",
        description:
          "The run wrapper's request, before it asks the line, for the commands the working copy's .infinitary/settings.json lists as taking their own place (ownPlaceCommands), one per line, its words joined by single spaces. The wrapper starts a program whose leading words match one at once, with no hold.",
        flags: {},
        run: async (args, connection) => {
          if (args.positional.length)
            throw new AxiError("own takes no arguments.", "VALIDATION_ERROR");
          const { commands } = answered(await connection.call("own", "load.own", {})) as {
            commands: string[];
          };
          return commands.map((command) => `${command}\n`).join("");
        },
      },
      // i18n-exempt: command help served to a model in English
      groups: {
        usage: "groups",
        description:
          "The bare command's request for this task's runs and their group leaders, one per line: id, state, process number.",
        flags: {},
        run: async (args, connection) => {
          if (args.positional.length)
            throw new AxiError("groups takes no arguments.", "VALIDATION_ERROR");
          const { groups } = answered(await connection.call("groups", "load.groups", {})) as {
            groups: LoadGroup[];
          };
          return groups.map((group) => `${group.id} ${group.state} ${group.pid}\n`).join("");
        },
      },
      receipt: {
        usage: "receipt --hold <hold> --pid <supervisor> --payload <child> --started <birth>",
        description: "Verify this hold's one payload launch. Repeating it never launches work.",
        flags: { "--hold": "value", "--pid": "value", "--payload": "value", "--started": "value" },
        run: async (args, connection) => {
          const pid = Number(args.flags["--pid"]);
          const payload = Number(args.flags["--payload"]);
          const hold = args.flags["--hold"];
          const started = args.flags["--started"];
          if (
            args.positional.length ||
            !Number.isSafeInteger(pid) ||
            pid <= 0 ||
            !Number.isSafeInteger(payload) ||
            payload <= 0 ||
            typeof hold !== "string" ||
            !hold ||
            typeof started !== "string" ||
            !started
          )
            throw new AxiError(
              "Name the hold and both live process identities.",
              "VALIDATION_ERROR",
            );
          return output(
            await connection.call(`receipt:${hold}:${pid}:${payload}:${started}`, "load.receipt", {
              hold,
              pid,
              payload,
              started,
            }),
          );
        },
      },
      run: {
        usage: "run --processors <number> --memory-mib <number> -- <program> [arguments]",
        description:
          "Wait in this computer's line, which this task shows, then run the program with its original input, output, environment and exit status. Processors stay reserved until a complete reading covers verified launch, then measured load counts instead; memory growth stays reserved until the group exits. When the program ends, the wrapper's last line on standard error names the run's peak memory as the line measured it beside the declaration; a later declaration of the same work may use it.",
        flags: { "--processors": "value", "--memory-mib": "value" },
        run: async () => {
          throw new AxiError(
            "Run this through the supplied infinitary-load-axi launcher.",
            "REFUSED",
          );
        },
      },
      claim: {
        usage:
          "claim --pid <group> --processors <number> --memory-mib <number> [--parent <hold>] [--caller <pid>]",
        description:
          "The run wrapper's admission request. It registers only its live process group; it cannot release a running hold.",
        flags: {
          "--pid": "value",
          "--processors": "value",
          "--memory-mib": "value",
          "--parent": "value",
          "--caller": "value",
        },
        run: async (args, connection) => {
          const pid = Number(args.flags["--pid"]);
          const parsed = loadDemandSchema.safeParse({
            cpu: Number(args.flags["--processors"]),
            memoryBytes: Number(args.flags["--memory-mib"]) * 1024 ** 2,
          });
          if (args.positional.length || !Number.isSafeInteger(pid) || pid <= 0 || !parsed.success)
            throw new AxiError(
              "Name a positive processor count and memory amount in MiB for this run.",
              "VALIDATION_ERROR",
            );
          const parent = args.flags["--parent"];
          const caller =
            args.flags["--caller"] === undefined ? undefined : Number(args.flags["--caller"]);
          if (caller !== undefined && (!Number.isSafeInteger(caller) || caller <= 0))
            throw new AxiError(
              "Name the caller by its positive process number.",
              "VALIDATION_ERROR",
            );
          const reply = await connection.call(`claim:${pid}:${parent ?? ""}`, "load.claim", {
            pid,
            demand: parsed.data,
            ...(typeof parent === "string" ? { parent } : {}),
            ...(caller !== undefined ? { caller } : {}),
          });
          return `${output(reply)}retrySeconds: ${RESOURCE_REFRESH_MS / 1000}\n`;
        },
      },
    },
  };
}
