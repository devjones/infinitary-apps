import { dirname, join } from "node:path";
import { shellWord as q } from "../devices/shellWord";
import type { Launcher } from "./serviceLifecycle";

/** Read the exact first-copy launcher written before the trial start receipt existed. */
export function legacyPackageLauncher(at: {
  trial: string;
  id: string;
  previous: string;
  app: string;
  systemctl: string;
  label: string;
  restore: readonly { from: string; to: string }[];
}): Launcher {
  const claim = `${at.trial}.${at.id}`;
  const going = `${claim}.going`;
  // i18n-exempt: the shipped shell script is reconstructed for comparison, never executed here.
  const recovery = [
    "i=0",
    `while [ -e ${q(claim)} ] && [ "$i" -lt 0 ]; do sleep 1; i=$((i+1)); done`,
    `[ -e ${q(going)} ] || mv ${q(claim)} ${q(going)} 2>/dev/null || mv ${q(`${claim}.switching`)} ${q(going)} 2>/dev/null || exit 0`,
    ...at.restore.flatMap(({ from, to }) => [
      `if [ -e ${q(from)} ]; then`,
      `  tmp=$(mktemp ${q(join(dirname(to), ".infinitary-restore.XXXXXX"))}) || exit 1`,
      `  if ! cp -p ${q(from)} "$tmp" || ! mv -f "$tmp" ${q(to)}; then rm -f "$tmp"; exit 1; fi`,
      "fi",
    ]),
    `rm -rf ${q(at.app)}`,
    `rm -rf ${q(at.previous)}`,
    `rm -f ${q(at.trial)}`,
    `mv ${q(going)} ${q(join(dirname(at.trial), "went-back.json"))}`,
    "trap - EXIT",
    [at.systemctl, "--user", "daemon-reload"].map(q).join(" "),
    [at.systemctl, "--user", "--no-block", "restart", at.label].map(q).join(" "),
  ].join("\n");
  // i18n-exempt: compare the guard and its full argument vector, not just its AppImage tail.
  const guard = `if [ -e "$1" ] || [ -e "$1.switching" ] || [ -e "$1.going" ]; then if ! "$2" --user --quiet is-active "$3"; then /bin/sh -c "$(printf '%b' "$4")"; exit 1; fi; if [ -e "$1.going" ]; then exit 1; fi; fi; shift 4;`;
  return {
    executable: "/bin/sh",
    // i18n-exempt: the systemd launcher's shell command.
    args: [
      "-c",
      `${guard} unshare -Ur true >/dev/null 2>&1 || exit 1; exec "$@"`,
      "infinitary",
      claim,
      at.systemctl,
      `infinitary-update-${at.id}.service`,
      recovery.replace(/\\/g, "\\\\").replace(/\n/g, "\\n"),
      at.app,
    ],
  };
}
