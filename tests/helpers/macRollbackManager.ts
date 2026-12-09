import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchctlAt } from "../../src/core/helper/background";
import { scratchDir } from "./scratchDirs";

/** A detached watcher must see the same launchd state as its initiating process. */
export function macRollbackManager() {
  const dir = scratchDir("infinitary-from-home-launchctl-");
  const log = join(dir, "asked.log");
  const program = join(dir, "launchctl");
  const refuse = join(dir, "refuse-once");
  const refused = join(dir, "refused");
  const refuseStop = join(dir, "refuse-stop");
  const stopRefused = join(dir, "stop-refused");
  const stopped = join(dir, "replacement-stopped");
  const retry = join(dir, "allow-retry");
  const started = join(dir, "started");
  const replacement = join(dir, "replacement-loaded");
  writeFileSync(started, "");
  writeFileSync(refuseStop, "");
  writeFileSync(refuse, "");
  writeFileSync(
    program,
    `#!/bin/sh\necho "$*" >> "${log}"
case "$1" in
  bootout)
  if [ -e "${replacement}" ] && [ -e "${started}" ] && [ -e "${refuseStop}" ]; then touch "${stopRefused}"; exit 1; fi
  rm -f "${started}"
  if [ -e "${replacement}" ]; then touch "${stopped}"; fi;;
  bootstrap)
  if [ -e "${stopped}" ] && [ ! -e "${retry}" ]; then
    if [ -e "${refuse}" ]; then mv "${refuse}" "${refused}"; fi
    exit 1
  fi
  touch "${started}" "${replacement}";;
  print)
  if [ "$2" = gui/502 ]; then exit 0; fi
  [ -e "${started}" ] || exit 113
  printf 'state = running\\nruns = 1\\npid = 61\\n';;
esac
`,
    { mode: 0o755 },
  );
  const asked = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  return {
    launchctl: launchctlAt(program),
    asked,
    stopRefused,
    refuseStop,
    stopped,
    refused,
    retry,
  };
}
