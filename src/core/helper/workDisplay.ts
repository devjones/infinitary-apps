/**
 * The display the work mode drew for itself on Linux, an Xvfb nobody sees
 * (src/main/ownDisplay.ts), or undefined when it uses none. A program that
 * must reach the person, such as their terminal for a step (docs/required-actions.md,
 * "A step that runs in your terminal"), never opens there. `startOwnDisplay` is its one writer.
 */
let workDisplay: string | undefined;

export function setWorkDisplay(display: string | undefined): void {
  workDisplay = display;
}

export function getWorkDisplay(): string | undefined {
  return workDisplay;
}
