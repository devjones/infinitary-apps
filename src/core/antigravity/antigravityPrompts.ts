import type { FmUsage } from "@shared/events";
import { servedTextBlocks } from "@shared/servedFrame";
import type { SessionImage } from "../session/session";
import { isRecord } from "./acpConnection";
import { type ModelChoice, modelChoiceOf } from "./acpReading";
import { withoutKeptWords } from "./seatOutsideWords";

/** A prompt's blocks: its words, then its images. */
export function promptBlocks(text: string, images?: SessionImage[]): Record<string, unknown>[] {
  return [
    // A person's typed words go as a text block of their own (`servedTextBlocks`).
    ...servedTextBlocks(text).map((block) => ({ type: "text", text: block })),
    ...(images ?? []).map((image) => ({
      type: "image",
      data: image.data,
      mimeType: image.mimeType,
    })),
  ];
}

/** A block as the seat may receive it (`withoutKeptWords`). */
export function seatBlock(
  block: Record<string, unknown>,
  labels: readonly string[],
): Record<string, unknown> {
  return typeof block.text === "string"
    ? { ...block, text: withoutKeptWords(block.text, labels) }
    : block;
}

/** Two answers' usage added up; a prompt cut short by a steer reports none. */
export function addedUsage(
  sum: FmUsage | undefined,
  more: FmUsage | undefined,
): FmUsage | undefined {
  if (!more) return sum;
  if (!sum) return more;
  const added: FmUsage = { ...sum };
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "reasoning"] as const) {
    if (more[key] !== undefined) added[key] = (sum[key] ?? 0) + more[key];
  }
  return added;
}

/** The names a command list gives, or none when it is not a list of named commands. */
export function commandNames(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const names = list.map((command) =>
    isRecord(command) && typeof command.name === "string" ? command.name : undefined,
  );
  return names.every((name) => name !== undefined) ? (names as string[]) : [];
}

/** The model choice a session update carries, when it is a model update. */
export function updatedModelChoice(update: Record<string, unknown>): ModelChoice | undefined {
  if (update.sessionUpdate === "current_model_update") {
    return modelChoiceOf({
      models: { currentModelId: update.currentModelId, availableModels: [] },
    });
  }
  if (update.sessionUpdate === "config_option_update") {
    return modelChoiceOf({ configOptions: update.configOptions });
  }
  return undefined;
}

export function currentModelOf(update: Record<string, unknown>): string | undefined {
  return updatedModelChoice(update)?.current;
}
