import type React from "react";
import { isComposing } from "./composing";

/**
 * Which field heard the key: a one-line `Input` or a many-line `TextArea`
 * (docs/personal-panels.md, "Fields that send").
 */
export type SendField = "line" | "lines";

/** The parts of an Enter keydown a field's send reads. */
export type SendKeys = {
  key: string;
  meta: boolean;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  /** The key belongs to an input method's composition (`isComposing` or keyCode 229). */
  composing: boolean;
  /** The platform repeats a held key. */
  repeat: boolean;
};

/**
 * What a keydown does in a field that sends:
 * - `send` calls the field's `onSend` and keeps the key from the field;
 * - `swallow` keeps the key from the field and sends nothing;
 * - `pass` leaves the key to the field and the page.
 *
 * ⌘Enter and Ctrl+Enter send from either field, on every system, as they do
 * from the message box (`enterAction` in `composerKeys.ts`); a one-line field
 * also sends on Enter with neither Shift nor Option held. An input method's
 * Enter confirms its candidate and is left to it. A held key sends once: its
 * repeats send nothing and are kept from the field, so a held ⌘Enter never
 * sends again into the field that a send emptied.
 */
export function sendKeyAction(keys: SendKeys, field: SendField): "send" | "swallow" | "pass" {
  if (keys.key !== "Enter" || keys.composing) return "pass";
  const sends = keys.meta || keys.ctrl || (field === "line" && !keys.shift && !keys.alt);
  if (!sends) return "pass";
  return keys.repeat ? "swallow" : "send";
}

/**
 * The keydown handler both fields share: the caller's own `onKeyDown` runs
 * first, and a key it prevented is its own.
 */
export function sendOnKey<T extends HTMLElement>(
  field: SendField,
  onSend: (() => void) | undefined,
  onKeyDown: React.KeyboardEventHandler<T> | undefined,
): React.KeyboardEventHandler<T> | undefined {
  if (!onSend) return onKeyDown;
  return (event) => {
    onKeyDown?.(event);
    if (event.defaultPrevented) return;
    const action = sendKeyAction(
      {
        key: event.key,
        meta: event.metaKey,
        ctrl: event.ctrlKey,
        shift: event.shiftKey,
        alt: event.altKey,
        composing: isComposing(event),
        repeat: event.repeat,
      },
      field,
    );
    if (action === "pass") return;
    event.preventDefault();
    if (action === "send") onSend();
  };
}
