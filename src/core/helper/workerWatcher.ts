import { spawn } from "node:child_process";
import { cpSync, linkSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { shellWord as q } from "../devices/shellWord";
import { WORKER_HANDOVER } from "../folderMove/record";
import { hostEnv } from "../hostEnv";
import { moveLockPathFor } from "../storage/moveLock";
import { RETIRED_PROFILE_MARKER } from "../storage/retiredProfile";
import type { BackgroundContext, Service } from "./background";
import { bootedAt, FOLDER_ADMISSION_PREFIX, shellAdmission, WORKER_FOLDER_LOCK } from "./lock";
import {
  ownedWorkerFolderEnvironment,
  workerFolderEnvironment,
  workerFolderRoute,
} from "./packageRecoveryFiles";
import { runManager, wantedBy } from "./serviceLifecycle";
import { unsupportedWorkerEffects } from "./systemdRoute";
import type { TrialRestore } from "./updateTrial";
import { MAINTENANCE_PREFIX, workerRecoveryPath } from "./workerMaintenance";

type Unit = { file: string; label: string };

export function withoutUnowedRestart(
  restore: TrialRestore,
  resumePrior: boolean | undefined,
): TrialRestore {
  if (resumePrior !== false) return restore;
  return {
    ...restore,
    commands: restore.commands.filter(
      (command) =>
        command[1] !== "bootstrap" && !(command[1] === "--user" && command[2] === "restart"),
    ),
  };
}

/** A detached shell accepts only drop-ins whose whole contents are resource controls. */
export function systemdShellOwner(dataDir: string): string {
  const route = workerFolderRoute(dataDir);
  const allowedEnvironment = ownedWorkerFolderEnvironment(dataDir).map((line) => `-e ${q(line)}`);
  // i18n-exempt: shell checks against the same generated folder route used by TypeScript.
  return `folder_environment_owned() {
    assignments=$(grep -E ${q(`${workerFolderEnvironment}|^[[:space:]]*UnsetEnvironment[[:space:]]*=`)} -- "$1") || [ "$?" -eq 1 ] || return 1
    [ -z "$assignments" ] && return 0
    printf '%s\\n' "$assignments" | grep -Fvx ${allowedEnvironment.join(" ")} -e UnsetEnvironment=WAYLAND_DISPLAY >/dev/null
    [ "$?" -eq 1 ]
  }
  definition_owned() {
    [ -f "$1" ] && [ ! -L "$1" ] &&
      [ "$(grep -E '^(ExecCondition|StandardOutput)=' -- "$1")" = ${q(route)} ] &&
      folder_environment_owned "$1" &&
      ! grep -Eq '^[[:space:]]*(${unsupportedWorkerEffects})[[:space:]]*=' -- "$1"
  }
  login_owned() {
    if [ -L "$1" ]; then [ "$(readlink -- "$1")" = "$2" ]; else [ ! -e "$1" ]; fi
  }
  loaded_state() {
    "$1" --user show --property=LoadState,FragmentPath,NeedDaemonReload,DropInPaths "$2"
  }
  resource_dropins() (
    paths=$(printf '%s\\n' "$1" | sed -n 's/^DropInPaths=//p')
    [ -n "$paths" ] || { printf '%s\\n' "$1" | grep -Fqx 'DropInPaths='; exit $?; }
    printf '%s\\n' "$paths" | LC_ALL=C awk 'NR != 1 || /[^a-zA-Z0-9_.\\/ -]/ { exit 1 }' || exit 1
    set -f
    for file in $paths; do
      case "$file" in /*.conf) ;; *) exit 1;; esac
      [ -f "$file" ] && [ ! -L "$file" ] || exit 1
      LC_ALL=C awk '
        /^[[:space:]]*$/ || /^[[:space:]]*[#;]/ { next }
        /^[[:space:]]*\\[Service\\][[:space:]]*$/ { service=1; next }
        service && /^[[:space:]]*(CPUQuota|CPUWeight|MemoryHigh|MemoryMax|MemorySwapMax|TasksMax|IOWeight)[[:space:]]*=[[:space:]]*([0-9]+([.][0-9]+)?[%KMGTPE]?|infinity)[[:space:]]*$/ { next }
        service && /^[[:space:]]*LimitNOFILE[[:space:]]*=[[:space:]]*([0-9]+|infinity)(:([0-9]+|infinity))?[[:space:]]*$/ { next }
        { exit 1 }
      ' "$file" || exit 1
    done
  )
  loaded_at_definition() {
    definition_owned "$3" && result=$(loaded_state "$1" "$2") &&
      printf '%s\\n' "$result" | grep -Fqx 'LoadState=loaded' &&
      printf '%s\\n' "$result" | grep -Fqx -- "FragmentPath=$3" &&
      resource_dropins "$result"
  }
  loaded_owned() {
    loaded_at_definition "$1" "$2" "$3" && printf '%s\\n' "$result" | grep -Fqx 'NeedDaemonReload=no'
  }
  loaded_absent() {
    result=$(loaded_state "$1" "$2") && printf '%s\\n' "$result" | grep -Fqx 'LoadState=not-found' &&
      activity=$("$1" --user show --property=ActiveState --value "$2") &&
      { [ "$activity" = inactive ] || [ "$activity" = failed ]; }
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

/** Eligibility and detached recovery must accept the same service-manager readback. */
export async function detachedWorkerCanRestore(
  context: Extract<BackgroundContext, { systemctl: unknown }>,
  unit: Service,
): Promise<boolean> {
  const program = context.systemctl.program;
  if (!program) return false;
  return (
    await runManager("/bin/sh", [
      "-c",
      `${systemdShellOwner(context.dataDir)}\n${shellUnitSlot(program, unit, true)}`,
      "worker-watch",
    ])
  ).ok;
}

export function shellUnitSlot(program: string, unit: Unit, loaded = false): string {
  const [manager, label, file, link] = [program, unit.label, unit.file, wantedBy(unit.file)].map(q);
  return loaded
    ? `login_owned ${link} ${file} && loaded_owned ${manager} ${label} ${file}`
    : `unit_owned ${manager} ${label} ${file} ${link}`;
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
            if pid=$(cat ${lock} 2>/dev/null); then
              case "$pid" in ''|*[!0-9]*|0) rm -f ${lock} || exit 1;;
                *) if ! alive ${lock} "$pid"; then rm -f ${lock} || exit 1; fi;; esac
            elif [ -e ${lock} ]; then exit 1; fi
          fi
          if ln "$mine" ${lock} 2>/dev/null; then rm -f "$owner" || exit 1; break; fi
        else
          [ "$?" -eq 2 ] || exit 1
        fi
        rm -f "$owner" || exit 1
        sleep 1
      done`;
}

/** A restart may stop its caller, so the exact handover keeps an independent retry owner. */
export async function reloadMovedWorker(
  context: BackgroundContext,
  service: Service,
  app: string | null,
  trialPath: string,
): Promise<void> {
  if ("schtasks" in context) throw new Error("The worker cannot hand off its own restart.");
  const program = "systemctl" in context ? context.systemctl.program : context.launchctl.program;
  if (!program) throw new Error("The worker has no independent service manager.");
  const profile = dirname(context.dataDir);
  const handover = join(profile, WORKER_HANDOVER);
  const record = join(context.dataDir, "installed.json");
  const stage = mkdtempSync(join(context.dataDir, ".worker-reload-"));
  try {
    linkSync(handover, join(stage, "handover"));
    cpSync(service.file, join(stage, "definition"));
    const inode = lstatSync(record, { bigint: true }).ino.toString();
    cpSync(record, join(stage, "installed"));
    const linux = "systemctl" in context;
    const prefix = join(context.dataDir, MAINTENANCE_PREFIX);
    const trial = q(trialPath);
    const recovery = q(workerRecoveryPath(context.dataDir));
    const retired = q(join(profile, RETIRED_PROFILE_MARKER));
    const move = q(moveLockPathFor(profile));
    const identity = (path: string) => {
      const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      // i18n-exempt: exact records are replaced by rename rather than changed in place.
      return stat ? `[ "$(inode_of ${q(path)})" = ${stat.ino} ]` : `[ ! -e ${q(path)} ]`;
    };
    // i18n-exempt: the detached retry competes with installers before every manager action.
    const guard = `
      ${shellAdmission(prefix, Math.floor((bootedAt() - 2000) / 1000), linux)}
      handover=$2; definition=$3; installed=$4; saved=$1; inode=$6; mine=$saved/admission
      ticket=\${saved##*/}; owner=${q(prefix)}$$-\${ticket#.}.lock
      trap 'rm -f "$owner"; rm -rf "$saved"' EXIT
      inode_of() { ls -id "$1" 2>/dev/null | awk '{print $1}'; }
      owned() {
        [ "$handover" -ef "$saved/handover" ] && cmp -s "$definition" "$saved/definition" &&
          cmp -s "$installed" "$saved/installed" && [ "$(inode_of "$installed")" = "$inode" ] &&
          ${app ? `${identity(app)} &&` : ""} ${identity(join(context.dataDir, "home.json"))} &&
          [ ! -e ${trial} ] && [ ! -e ${trial}.ending ] && [ ! -e ${trial}.going ] &&
          [ ! -e ${recovery} ] && [ ! -e ${retired} ];
      }
      moving() {
        [ -e ${move} ] || return 1
        mover=$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p' ${move})
        case "$mover" in ''|*[!0-9]*|0) return 0;; esac
        alive ${move} "$mover"
      }
      retry() {
        while owned; do
          code=0; claim || code=$?
          case "$code" in
            0) if ! moving; then owned || exit 0; if "$@"; then rm -f "$owner"; return 0; fi; fi;;
            2) ;;
            *) exit 1;;
          esac
          rm -f "$owner" || exit 1
          sleep 5
        done
        exit 0
      }`;
    const args = ["handover", stage, handover, service.file, record, program, inode];
    if (linux) {
      const run = join(dirname(program), "systemd-run");
      // i18n-exempt: shell retry runs outside the unit it restarts.
      const script = `${guard}
${systemdShellOwner(context.dataDir)}
restart() {
  login=${q(wantedBy(service.file))}
  reload_slot_owned "$1" "$2" "$definition" "$login" && "$1" --user daemon-reload &&
    owned && unit_owned "$1" "$2" "$definition" "$login" && "$1" --user restart "$2"
}
retry restart "$5" "$7"`;
      const out = await runManager(run, [
        "--user",
        "--quiet",
        "--collect",
        "--",
        "/bin/sh",
        "-c",
        script,
        ...args,
        service.label,
      ]);
      if (!out.ok) throw new Error("The worker restart was not queued.");
      return;
    }
    const domain = `gui/${context.uid}`;
    // i18n-exempt: do not boot out a restored job again just because a retry's bootstrap refused.
    const script = `${guard}
      stop() { "$1" bootout "$2" || { "$1" print "$2"; [ "$?" -eq 113 ]; }; }
      start() {
        "$1" bootstrap "$2" "$definition" && return 0
        job=$("$1" print "$3" | sed 's/^[[:space:]]*//')
        printf '%s\\n' "$job" | grep -Fqx -- "path = $definition" && printf '%s\\n' "$job" | grep -Fqx -- "stdout path = $4"
      }
      retry stop "$5" "$8"
      retry start "$5" "$7" "$8" "$9"`;
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        "/bin/sh",
        [
          "-c",
          script,
          ...args,
          domain,
          `${domain}/${service.label}`,
          join(context.dataDir, "service.log"),
        ],
        { detached: true, stdio: "ignore", env: hostEnv() },
      );
      child.once("spawn", resolve);
      child.once("error", reject);
      child.unref();
    });
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}
