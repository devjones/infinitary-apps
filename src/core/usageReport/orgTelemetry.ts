import { createHash } from "node:crypto";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { isAuthFailureMessage, isOutOfCreditsRefusal } from "@shared/authFailure";
import type { FmEvent } from "@shared/events";
import { MANAGED_POLICY_KEYS, type ManagedPolicy, POLICY_KEY_RULES } from "@shared/managedPolicy";
import type { UsageReporting, UsageReportingRefusalReason, UsageWorkKind } from "@shared/usage";
import { REFUSAL_LASTS_MS, truthy } from "../claude/claudeReporting";
import type { ProcessGone } from "../host";
import { redactObserveText } from "../observe/redact";
import type { ModelSession, SessionFactories, SessionFactory } from "../session/session";
import { type CollectorAnswer, CollectorConnections, hostOf } from "./collectorConnections";
import { ManagedSpool, type SpoolAnswer } from "./managedSpool";
import {
  type OrgComputer,
  type OrgError,
  orgErrorBodies,
  orgHeartbeatBodies,
} from "./orgTelemetryFormats";
import { OtlpTableError } from "./otlpProtobuf";
import type { UsageReportDestination } from "./usageReporter";
import type { OtlpSignal, UsageRole } from "./usageReportFormats";

/** The spool's folder in a computer's data folder. */
export const ORG_SPOOL_DIR = "usage-report-kept";

/** A heartbeat goes at start and this often after. */
const HEARTBEAT_MS = 5 * 60 * 1000;

/** Errors heard within this long go in one batch, as the usage report batches its rows. */
const ERROR_BATCH_MS = 5_000;

/**
 * After passes that did not get through, in a row, the next waits this
 * long, the last for every pass after: a collector back from an outage
 * gets what waited within five minutes, and one that stays away is asked
 * no more often than that.
 */
const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 240_000, 300_000];

/**
 * The ends of a process that count as a crash. A process the app stops
 * itself (each task command's utility process once it answers, a disk probe,
 * a keychain helper past its time) ends `killed`, and a finished one
 * `clean-exit`: neither is a crash.
 */
const CRASH_REASONS: ReadonlySet<string> = new Set([
  "crashed",
  "oom",
  "abnormal-exit",
  "launch-failed",
  "integrity-failure",
  "memory-eviction",
]);

/** The longest error message sent, after keys are hidden. */
const ERROR_MESSAGE_MAX = 1_000;

/**
 * The administrator's managed Claude Code reporting setup as the owner sends
 * to it: the report's destination, and whether its tool-details switch
 * (`OTEL_LOG_TOOL_DETAILS`) lets an error's message go, as it lets Claude's
 * own client send a tool's details.
 */
export type ManagedTarget = UsageReportDestination & { toolDetails: boolean };

export type OrgTelemetryOptions = {
  /** This computer's data folder: the spool is kept in a folder of its own inside it. */
  dataDir: string;
  version: string;
  /** Which computer this is, as the heartbeat and each error say. */
  computer: "home" | "work";
  /** The managed setup's destination as last read, or null where there is none. */
  managed(): ManagedTarget | null;
  /** Reads the managed setup again now. */
  refreshManaged(): Promise<void>;
  /** This computer's administrator policy (docs/managed-policy.md). */
  policy(): ManagedPolicy;
  /** The run note's answer: the previous run here ended without stopping in order. */
  lastRunEndedUnexpectedly: boolean;
  /** Who a session's owner works for: the first mate, a crewmate or other. */
  roleOf(owner: string): UsageRole;
  /** A task's saved kind of work, where this computer keeps the task's record. */
  workKindOf(owner: string): UsageWorkKind | null;
  /** A task's key, where this computer keeps the task's record. */
  taskKeyOf(owner: string): string | null;
  /** This computer's name and the account the app runs under; read from the system when absent. */
  names?: Omit<OrgComputer, "kind">;
  now?: () => number;
  log?: (line: string) => void;
};

/**
 * What an organization's collector hears from this computer beyond usage
 * (docs/usage-report.md, "Errors, the heartbeat and kept batches"): each
 * failed turn of a session this computer runs, each task that ends failed
 * where this computer keeps the record, each crash of the app's own
 * processes, and a heartbeat, all only to the administrator's managed Claude
 * Code setup; and the report's own batches to that setup, kept on disk until
 * the collector takes them. Built once on every computer by
 * `createOrgTelemetry`, which the home's `homeOrgTelemetry` and the work
 * mode's `startHelper` both call.
 */
export class OrgTelemetry {
  readonly spool: ManagedSpool;
  private readonly connections: CollectorConnections;
  private pending: OrgError[] = [];
  private errorTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private retries = 0;
  private sending = false;
  private again = false;
  private stopped = false;
  private names: Omit<OrgComputer, "kind"> | undefined;
  /** The run of failed sends since the last one the collector took. */
  private failures:
    | { since: number; latest: number; reason: UsageReportingRefusalReason; host: string }
    | undefined;

  constructor(private readonly options: OrgTelemetryOptions) {
    this.spool = new ManagedSpool(join(options.dataDir, ORG_SPOOL_DIR), {
      now: () => this.now(),
      log: (line) => this.log(line),
    });
    this.connections = new CollectorConnections((line) => this.log(line));
  }

  /** Reads the setup, sends the first heartbeat and what the last run left, and keeps beating. */
  async start(): Promise<void> {
    await this.options.refreshManaged().catch(() => undefined);
    if (this.stopped) return;
    if (this.options.lastRunEndedUnexpectedly)
      this.addError({
        source: "process",
        kind: "ended_without_stop",
        process: { type: "main" },
      });
    this.beat();
    this.heartbeat = setInterval(() => {
      void this.options
        .refreshManaged()
        .catch(() => undefined)
        .then(() => this.beat());
    }, HEARTBEAT_MS);
    this.heartbeat.unref?.();
    this.send();
  }

  /**
   * One signal's batch of the usage report for the managed setup: kept on
   * disk, then sent. A signal the setup takes no address for is not kept.
   */
  keep(signal: OtlpSignal, body: unknown): void {
    if (!this.options.managed()?.endpoints[signal]) return;
    this.spool.put(signal, body);
    this.send();
  }

  /** A broadcast event: a task that ends failed where this computer keeps its record. */
  heard(event: FmEvent): void {
    if (event.type !== "task_finished" || event.status !== "failed") return;
    this.addError({
      source: "task",
      kind: "task_failed",
      role: this.options.roleOf(event.taskId),
      workKind: this.options.workKindOf(event.taskId),
      task: this.taskOf(event.taskId),
      ...(event.error ? { message: event.error } : {}),
    });
  }

  /** A process of the app's own ended; only a crash is sent, and nothing once the app stops. */
  processGone(gone: ProcessGone): void {
    if (this.stopped || !CRASH_REASONS.has(gone.reason)) return;
    this.addError({
      source: "process",
      kind: "process_gone",
      process: {
        type: gone.type.toLowerCase(),
        reason: gone.reason,
        ...(gone.name ? { name: gone.name } : {}),
        ...(gone.exitCode !== undefined ? { exitCode: gone.exitCode } : {}),
      },
    });
  }

  /**
   * This computer's own session factories, each session's failed turns heard
   * as they happen. A session another computer runs for this one comes from
   * other factories, so a turn failure is sent once, by the computer it ran on.
   */
  factories<F extends Partial<SessionFactories>>(factories: F): F {
    const watched = { ...factories };
    for (const backend of ["pi", "claude", "antigravity"] as const) {
      const factory = factories[backend];
      if (factory) (watched as Partial<SessionFactories>)[backend] = this.watch(factory);
    }
    return watched;
  }

  /**
   * Settings → Usage's warning: the managed collector whose failures have
   * gone on for `REFUSAL_LASTS_MS` or more with nothing taken between them,
   * as the person's own setup's line reads (`lastingRefusal`).
   */
  refusal(): UsageReporting["refusal"] {
    const run = this.failures;
    if (!run || run.latest - run.since < REFUSAL_LASTS_MS) return undefined;
    return { host: run.host, reason: run.reason };
  }

  /**
   * Keeps the errors heard so far on disk and runs one pass over what waits
   * now, after any pass already running, which began without them.
   */
  async flush(): Promise<void> {
    this.flushErrors();
    await this.spool.running()?.catch(() => undefined);
    await this.spool.drain((signal, body) => this.post(signal, body)).catch(() => undefined);
  }

  /**
   * Stops beating and retrying and keeps the errors heard so far on disk,
   * sending nothing more: the next start sends what waits, so quitting never
   * waits on the collector. A send already under way ends after its batch.
   */
  stop(): void {
    this.stopped = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.retry) clearTimeout(this.retry);
    this.flushErrors();
  }

  private watch(inner: SessionFactory): SessionFactory {
    return {
      backend: inner.backend,
      controlProfile: inner.controlProfile,
      open: async (spec) => {
        const session = await inner.open(spec);
        this.hear(session, spec.owner, spec.model, inner.backend);
        return session;
      },
    };
  }

  private hear(
    session: ModelSession,
    owner: string,
    asked: { provider: string; id: string } | undefined,
    harness: string,
  ): void {
    const unsubscribe = session.subscribe((event) => {
      if (event.type !== "turn_failed") return;
      const model = session.modelRef() ?? asked;
      this.addError({
        source: "turn",
        kind: turnFailureKind(event, model?.provider),
        role: this.options.roleOf(owner),
        workKind: this.options.workKindOf(owner),
        ...(this.options.roleOf(owner) === "firstmate" ? {} : { task: this.taskOf(owner) }),
        harness,
        ...(model ? { provider: model.provider, model: model.id } : {}),
        message: event.error,
      });
    });
    void session.closed().then(unsubscribe, unsubscribe);
  }

  private taskOf(id: string): { id: string; key?: string } {
    const key = this.options.taskKeyOf(id);
    return key ? { id, key } : { id };
  }

  private computer(): OrgComputer {
    this.names ??= this.options.names ?? { name: hostname(), account: accountName() };
    return { kind: this.options.computer, ...this.names };
  }

  private addError(error: OrgError): void {
    if (this.stopped) return;
    this.pending.push({ ...error, at: error.at ?? this.now() });
    this.errorTimer ??= setTimeout(() => {
      this.errorTimer = undefined;
      this.flushErrors();
      this.send();
    }, ERROR_BATCH_MS);
    this.errorTimer.unref?.();
  }

  /** The waiting errors as one logs batch for the managed setup, kept on disk; none without one. */
  private flushErrors(): void {
    if (this.errorTimer) clearTimeout(this.errorTimer);
    this.errorTimer = undefined;
    const errors = this.pending;
    this.pending = [];
    const target = this.options.managed();
    if (errors.length === 0 || !target?.endpoints.logs) return;
    const bodies = orgErrorBodies(errors, {
      resource: target.resource,
      person: target.person ?? {},
      computer: this.computer(),
      withMessage: target.toolDetails,
      message: (text) => redactObserveText(text).slice(0, ERROR_MESSAGE_MAX),
    });
    if (bodies.logs) this.spool.put("logs", bodies.logs);
  }

  private beat(): void {
    const target = this.options.managed();
    if (this.stopped || !target?.endpoints.metrics) return;
    const policy = this.options.policy();
    const bodies = orgHeartbeatBodies({
      at: this.now(),
      resource: target.resource,
      person: target.person ?? {},
      computer: this.computer(),
      version: this.options.version,
      policyDigest: policyDigest(policy),
      switchesOn: MANAGED_POLICY_KEYS.filter(
        (key) => POLICY_KEY_RULES[key].kind === "switch" && policy.effective[key] === true,
      ),
      waiting: this.spool.waiting(),
    });
    if (bodies.metrics) this.spool.put("metrics", bodies.metrics);
    this.send();
  }

  /**
   * One pass over what waits, then another if more came meanwhile. A pass
   * that does not get through tries again after a while, longer each time;
   * one that does sends the count of batches dropped meanwhile.
   */
  private send(): void {
    if (this.stopped) return;
    if (this.sending) {
      this.again = true;
      return;
    }
    if (this.retry) return;
    this.sending = true;
    void this.spool
      .drain((signal, body) => this.post(signal, body))
      .then((last) => {
        if (last === "accepted") {
          this.retries = 0;
          const dropped = this.spool.takeDropped();
          if (dropped > 0) {
            this.addError({ source: "report", kind: "report_dropped", droppedCount: dropped });
            this.flushErrors();
            this.again = true;
          }
        } else if (last !== "empty") {
          this.retry = setTimeout(
            () => {
              this.retry = undefined;
              this.send();
            },
            RETRY_DELAYS_MS[Math.min(this.retries, RETRY_DELAYS_MS.length - 1)],
          );
          this.retry.unref?.();
          this.retries += 1;
        }
      })
      .catch((caught: unknown) =>
        // i18n-exempt: a log line, never shown to a person
        this.log(`a send pass failed (${caught instanceof Error ? caught.name : "error"})`),
      )
      .finally(() => {
        this.sending = false;
        if (this.again && !this.retry) {
          this.again = false;
          this.send();
        }
      });
  }

  /**
   * One kept batch to the managed setup as it is now, in the protocol its
   * setup names for the signal; a setup with no address for it keeps it
   * waiting.
   */
  private async post(signal: OtlpSignal, body: string): Promise<SpoolAnswer> {
    if (this.stopped) return "unreachable";
    const target = this.options.managed();
    const url = target?.endpoints[signal];
    if (!target || !url) return "unreachable";
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      // A kept file cut short, as a power loss can leave one, is a fault in
      // the batch, never in the collector: it waits out its days behind the
      // rest rather than holding them at the head of every pass.
      // i18n-exempt: a log line, never shown to a person
      this.log(`a kept ${signal} batch could not be read; kept`);
      return "refused";
    }
    let answer: CollectorAnswer;
    try {
      answer = await this.connections.send(
        `${target.id} ${signal}`,
        {
          url,
          protocol: target.protocols?.[signal],
          timeoutMs: target.timeoutsMs?.[signal],
          certificates: target.certificates?.[signal],
          headers: await target.headers(signal).catch(() => ({})),
        },
        signal,
        parsed,
      );
    } catch (caught) {
      if (caught instanceof OtlpTableError) {
        // A body the protobuf table cannot write never goes out; it waits out
        // its days behind every other batch rather than going out wrong.
        // i18n-exempt: a log line, never shown to a person
        this.log(`a kept ${signal} batch could not be written (${caught.name}); kept`);
        return "refused";
      }
      // Any other throw from the send is the connection failing, such as a
      // gRPC client that cannot load: it counts toward the failures
      // Settings → Usage warns of, as the reporter counts it.
      answer = {
        failure: "unreachable",
        status: caught instanceof Error ? caught.name : "error",
        protocol: target.protocols?.[signal] ?? "http/json",
      };
    }
    const now = this.now();
    if (!answer.failure) {
      this.failures = undefined;
      return "accepted";
    }
    if (!this.failures)
      // i18n-exempt: a log line, never shown to a person
      this.log(
        `${hostOf(url)} did not take a kept ${signal} batch (${answer.failure}, ${answer.status}); kept`,
      );
    this.failures = {
      since: this.failures?.since ?? now,
      latest: now,
      reason: answer.failure,
      host: hostOf(url),
    };
    return answer.failure === "refused" ? "refused" : "unreachable";
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private log(line: string): void {
    // i18n-exempt: a log line, never shown to a person
    (this.options.log ?? ((text) => console.warn(`[usage report] ${text}`)))(line);
  }
}

/**
 * The kind of a failed turn, from the typed facts its event carries and the
 * sign-in rules of `authFailure.ts`, so a collector groups failures without
 * reading their words.
 */
export function turnFailureKind(
  event: Extract<FmEvent, { type: "turn_failed" }>,
  provider: string | undefined,
): string {
  if (event.cutOff) return event.cutOff.class;
  if (event.contextOverflow) return "context_overflow";
  if (event.refused) return "refused";
  if (event.bypassWithheld) return "bypass_withheld";
  if (event.cut) return event.unexpected ? "computer_ended" : "computer_stopped";
  if (isAuthFailureMessage(event.error)) return "signed_out";
  if (isOutOfCreditsRefusal(provider, event.error)) return "no_headroom";
  return "provider_error";
}

/**
 * A short digest of the policy as this computer read it, sources and all,
 * so a collector tells computers on the same policy from one that differs;
 * `none` for a computer no source manages. A policy address's `answeredAt`
 * is left out: it moves with every answer and differs between computers on
 * the same signed copy, whose serial already says which copy it is.
 */
export function policyDigest(policy: ManagedPolicy): string {
  if (policy.sources.length === 0) return "none";
  const addresses = policy.addresses?.map(({ answeredAt: _, ...address }) => address);
  const read = addresses ? { ...policy, addresses } : policy;
  return createHash("sha256").update(JSON.stringify(read)).digest("hex").slice(0, 16);
}

/** The account the app runs under; `userInfo` throws where the system has no entry for it. */
function accountName(): string {
  try {
    return userInfo().username;
  } catch {
    return "";
  }
}

/** Whether a managed setup's own keys let a tool's details, and so an error's message, go. */
export function toolDetailsOn(clientEnv: Record<string, string>): boolean {
  return truthy(clientEnv.OTEL_LOG_TOOL_DETAILS);
}
