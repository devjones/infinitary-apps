import type { AuditEvent } from "@shared/auditEvents";
import { cutText } from "@shared/textCut";
import { redactDeep, redactObserveText } from "../observe/redact";
import type { OrgComputer } from "./orgTelemetryFormats";
import { type OtlpBodies, otlpAttributes, otlpNanos, otlpResource } from "./usageReportFormats";

const SCOPE = { name: "infinitary.audit", version: "1" };

/** OTLP's severity number for INFO. */
const SEVERITY_INFO = 9;

/** One integration call's input bound as JSON, as the usage report cuts a call's arguments. */
export const AUDIT_INPUT_MAX = 2_000;

/** One event and the computer it happened on. */
export type AuditRecord = { event: AuditEvent; computer: OrgComputer };

/**
 * The audit events as log records in Claude Code's event shape (a body
 * naming the event, `event.name` and `event.timestamp`), as the
 * organization's errors go, so a collector forwards them to a SIEM by event
 * name (docs/audit-stream.md). `content` is the managed setup's tool-details
 * switch: with it on, a whole address, a downloaded file's name and an
 * integration call's input go, keys hidden; with it off, only sites and names.
 */
export function orgAuditBodies(
  records: readonly AuditRecord[],
  options: {
    resource: Record<string, string>;
    person: Record<string, string>;
    content: boolean;
  },
): OtlpBodies {
  if (records.length === 0) return {};
  const logRecords = records.map(({ event, computer }) => ({
    timeUnixNano: otlpNanos(event.at),
    observedTimeUnixNano: otlpNanos(event.at),
    severityNumber: SEVERITY_INFO,
    severityText: "INFO",
    body: { stringValue: `infinitary.${event.name}` },
    attributes: otlpAttributes({
      ...options.person,
      "event.name": event.name,
      "event.timestamp": new Date(event.at).toISOString(),
      "infinitary.audit.id": event.id,
      "infinitary.computer": computer.kind,
      "host.name": computer.name || undefined,
      "user.name": computer.account || undefined,
      "infinitary.role": event.role,
      "infinitary.task.id": event.task.id,
      "infinitary.task.key": event.task.key,
      "infinitary.harness": event.harness,
      ...eventAttributes(event, options.content),
    }),
  }));
  return {
    logs: {
      resourceLogs: [
        {
          resource: otlpResource(options.resource),
          scopeLogs: [{ scope: SCOPE, logRecords }],
        },
      ],
    },
  };
}

function eventAttributes(
  event: AuditEvent,
  content: boolean,
): Record<string, string | number | undefined> {
  switch (event.name) {
    case "browser.page":
      return {
        "url.domain": auditSite(event.url),
        ...(content ? { "url.full": auditAddress(event.url) } : {}),
        "browser.outcome": event.outcome,
        "browser.refusal": event.refusal,
      };
    case "browser.download":
      return {
        "url.domain": auditSite(event.url),
        ...(content
          ? { "url.full": auditAddress(event.url), "file.name": redactObserveText(event.file) }
          : {}),
        "download.phase": event.phase,
        "file.size": event.bytes,
        "file.hash.sha256": event.sha256,
        "download.outcome": event.outcome,
      };
    case "integration.call":
      return {
        "integration.kind": event.kind,
        "integration.connection": event.connection,
        "integration.action": event.action,
        "integration.effect": event.effect,
        "integration.caller": event.caller,
        "integration.approval": event.approval,
        "integration.outcome": event.outcome,
        ...(content ? { "integration.input": auditInput(event.input) } : {}),
      };
  }
}

/**
 * The site an address is on: a web address's host, or the scheme of one
 * only another app opens (`zoommtg:`), never its path or query.
 */
export function auditSite(address: string): string {
  const url = URL.parse(address);
  if (!url) return "";
  return /^(https?|wss?):$/.test(url.protocol) ? url.hostname : url.protocol;
}

/**
 * A whole address with its sign-in part dropped and the keys the observer's
 * redaction recognizes hidden, such as a query's `access_token=`.
 */
export function auditAddress(address: string): string {
  const url = URL.parse(address);
  if (url && (url.username || url.password)) {
    url.username = "";
    url.password = "";
    return redactObserveText(url.href);
  }
  return redactObserveText(address);
}

/** A call's input as JSON, keys hidden before the cut at `AUDIT_INPUT_MAX` characters. */
export function auditInput(input: unknown): string {
  const json = JSON.stringify(redactDeep(input ?? {})) ?? "{}";
  return cutText(json, AUDIT_INPUT_MAX);
}
