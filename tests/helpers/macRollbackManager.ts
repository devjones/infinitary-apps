import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { launchctlAt } from "../../src/core/helper/background";
import { SETTING_PREFIXES } from "../../src/shared/envSettings";
import { scratchDir } from "./scratchDirs";

export const launchdPrintShell = `
print_job() {
  printf 'path = %s\\n' "$1"
  total=$(/usr/bin/plutil -extract ProgramArguments raw -expect array -o - "$2") || return 1
  printf 'program = '
  /usr/bin/plutil -extract ProgramArguments.0 raw -expect string -o - "$2" || return 1
  printf 'arguments = {\\n'
  index=0
  while [ "$index" -lt "$total" ]; do
    printf '\\t'
    /usr/bin/plutil -extract "ProgramArguments.$index" raw -expect string -o - "$2" || return 1
    index=$((index+1))
  done
  printf '}\\nstate = running\\nruns = 1\\npid = 61\\n'
}`;

/** Snapshot loaded definitions separately from the files the updater can replace. */
export function updateLaunchd() {
  const dir = scratchDir("infinitary-update-launchctl-");
  const log = join(dir, "asked.log");
  const program = join(dir, "launchctl");
  const away = join(dir, "logged-out");
  writeFileSync(
    program,
    `#!/bin/sh
${launchdPrintShell}
if [ "$1" != print ]; then echo "$*" >> "${log}"; fi
if [ -e "${away}" ]; then case "$1" in bootstrap|print) exit 113;; esac; fi
case "$1" in
  print)
    case "$2" in */*) ;; *) exit 0;; esac
    job="${dir}/\${2##*/}.plist"
    [ -f "$job" ] || exit 113
    print_job "$(cat "$job.path")" "$job" || exit 1
    for key in ${SETTING_PREFIXES.map((prefix) => `${prefix}HELPER_DATA_DIR`).join(" ")}; do
      value=$(/usr/bin/plutil -extract "EnvironmentVariables.$key" raw -expect string -o - "$job" 2>/dev/null) || continue
      printf '\t%s => %s\n' "$key" "$value"
    done;;
  bootout)
    rm -f "${dir}/\${2##*/}.plist";;
  bootstrap)
    job="${dir}/\${3##*/}"
    cp "$3" "$job" && printf '%s' "$3" > "$job.path";;
esac
`,
    { mode: 0o755 },
  );
  return {
    launchctl: launchctlAt(program),
    asked: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
    loggedOut: () => writeFileSync(away, ""),
    load: (file: string) => {
      const job = join(dir, basename(file));
      writeFileSync(job, readFileSync(file));
      writeFileSync(`${job}.path`, file);
    },
  };
}

/** A detached watcher must see the same launchd state as its initiating process. */
export function macRollbackManager(file: string) {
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
  const definition = join(dir, "loaded.plist");
  writeFileSync(definition, readFileSync(file));
  writeFileSync(started, "");
  writeFileSync(refuseStop, "");
  writeFileSync(refuse, "");
  writeFileSync(
    program,
    `#!/bin/sh\necho "$*" >> "${log}"
${launchdPrintShell}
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
  cp "$3" "${definition}"
  touch "${started}" "${replacement}";;
  print)
  if [ "$2" = gui/502 ]; then exit 0; fi
  [ -e "${started}" ] || exit 113
  print_job "${file}" "${definition}";;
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
    definition,
  };
}
