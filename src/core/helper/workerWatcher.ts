import { join } from "node:path";
import { shellWord as q } from "../devices/shellWord";
import { FOLDER_ADMISSION_PREFIX, shellAdmission, WORKER_FOLDER_LOCK } from "./lock";
import { workerFolderRoute } from "./packageRecoveryFiles";
import { wantedBy } from "./serviceLifecycle";
import { unsupportedWorkerEffects } from "./systemdRoute";

type Unit = { file: string; label: string };

/** A detached shell cannot decode typed routes, so an unknown or overridden loaded unit is left for local replay. */
export function systemdShellOwner(dataDir: string): string {
  const route = workerFolderRoute(dataDir);
  // i18n-exempt: shell checks against the same generated folder route used by TypeScript.
  return `definition_owned() {
    [ -f "$1" ] && [ ! -L "$1" ] &&
      [ "$(grep -E '^(ExecCondition|StandardOutput)=' -- "$1")" = ${q(route)} ] &&
      ! grep -Eq '^[[:space:]]*(${unsupportedWorkerEffects})[[:space:]]*=' -- "$1"
  }
  login_owned() {
    if [ -L "$1" ]; then [ "$(readlink -- "$1")" = "$2" ]; else [ ! -e "$1" ]; fi
  }
  loaded_state() {
    "$1" --user show --property=LoadState,FragmentPath,NeedDaemonReload,DropInPaths "$2"
  }
  loaded_at_definition() {
    definition_owned "$3" && result=$(loaded_state "$1" "$2") &&
      printf '%s\\n' "$result" | grep -Fqx 'LoadState=loaded' &&
      printf '%s\\n' "$result" | grep -Fqx -- "FragmentPath=$3" &&
      printf '%s\\n' "$result" | grep -Fqx 'DropInPaths='
  }
  loaded_owned() {
    loaded_at_definition "$1" "$2" "$3" && printf '%s\\n' "$result" | grep -Fqx 'NeedDaemonReload=no'
  }
  loaded_absent() {
    result=$(loaded_state "$1" "$2") && printf '%s\\n' "$result" | grep -Fqx 'LoadState=not-found'
  }
  absent_slot() {
    { definition_owned "$3" || { [ ! -L "$3" ] && [ ! -e "$3" ]; }; } && loaded_absent "$1" "$2"
  }
  unit_owned() {
    login_owned "$4" "$3" && { loaded_owned "$1" "$2" "$3" || absent_slot "$1" "$2" "$3"; }
  }
  reload_slot_owned() {
    login_owned "$4" "$3" && { loaded_at_definition "$1" "$2" "$3" || absent_slot "$1" "$2" "$3"; }
  }`;
}

export function shellUnitSlot(program: string, unit: Unit): string {
  return `unit_owned ${[program, unit.label, unit.file, wantedBy(unit.file)].map(q).join(" ")}`;
}

/** The shell holds the same work-folder lock as the Mac's recovery code. */
export function shellWatcherFolderLock(dataDir: string, boot: number): string {
  const lock = q(join(dataDir, WORKER_FOLDER_LOCK));
  const prefix = join(dataDir, FOLDER_ADMISSION_PREFIX);
  // i18n-exempt: the same admission tickets as lockFolder serialize inspecting and replacing a stale PID.
  return `
      ${shellAdmission(prefix, boot, false)}
      mine=$(mktemp ${lock}.XXXXXX) || exit 1
      owner=${q(prefix)}$$-\${mine##*.}.lock
      release() {
        rm -f "$owner" "$mine.ticket"
        if [ "$mine" -ef ${lock} ]; then rm -f ${lock} || return 1; fi
        rm -f "$mine"
      }
      trap release EXIT
      printf '%s\\n' "$$" > "$mine" || exit 1
      while :; do
        if claim; then
          if [ -e ${lock} ]; then
            pid=$(cat ${lock}) || exit 1
            case "$pid" in ''|*[!0-9]*|0) rm -f ${lock} || exit 1;;
              *) if ! alive ${lock} "$pid"; then rm -f ${lock} || exit 1; fi;; esac
          fi
          if ln "$mine" ${lock} 2>/dev/null; then rm -f "$owner" || exit 1; break; fi
        else
          [ "$?" -eq 2 ] || exit 1
        fi
        rm -f "$owner" || exit 1
        sleep 1
      done`;
}
