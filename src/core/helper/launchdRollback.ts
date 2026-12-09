import { basename } from "node:path";
import { SETTING_PREFIXES } from "@shared/envSettings";
import { shellWord } from "../devices/shellWord";

export type MacRollbackService = {
  file: string;
  job: string;
  saved?: string;
};

/** A loaded job can still use a different program or arguments than its current plist. */
export function launchdRollbackOwner(): string {
  // i18n-exempt: shell code reads launchctl and plist fields, not words displayed to a person.
  return `
mac_launch_definition() (
  plist=$1
  [ ! -L "$plist" ] && [ -f "$plist" ] || exit 1
  total=$(/usr/bin/plutil -extract ProgramArguments raw -expect array -o - "$plist") || exit 1
  case "$total" in ''|*[!0-9]*) exit 1;; esac
  [ "$total" -gt 0 ] || exit 1
  index=0
  while [ "$index" -lt "$total" ]; do
    /usr/bin/plutil -extract "ProgramArguments.$index" raw -expect string -o - "$plist" || exit 1
    index=$((index+1))
  done
)
mac_worker_environment() (
  loaded=$1
  plist=$2
  for key in ${SETTING_PREFIXES.map((prefix) => `${prefix}HELPER_DATA_DIR`).join(" ")}; do
    expected=$(/usr/bin/plutil -extract "EnvironmentVariables.$key" raw -expect string -o - "$plist" 2>/dev/null) || expected=''
    observed=$(printf '%s\n' "$loaded" | awk -v key="$key" '
      $1 == key && $2 == "=>" { if (seen++) exit 1; sub(/^[[:space:]]*[^ ]+[[:space:]]+=>[[:space:]]*/, ""); print }
    ') || exit 1
    [ "$observed" = "$expected" ] || exit 1
  done
)
mac_loaded_definition() (
  loaded=$1
  [ "$(printf '%s\n' "$loaded" | sed -n 's/^[[:space:]]*path = //p')" = "$2" ] || exit 1
  program=$(printf '%s\n' "$loaded" | sed -n 's/^[[:space:]]*program = //p')
  [ -n "$program" ] || exit 1
  arguments=$(printf '%s\n' "$loaded" | awk '
    /^[[:space:]]*arguments = \\{$/ { if (seen++) exit 1; active=1; next }
    active && /^[[:space:]]*\\}$/ { active=0; next }
    active { sub(/^[[:space:]]+/, ""); print }
    END { if (seen != 1 || active) exit 1 }
  ') || exit 1
  [ -n "$arguments" ] && [ "$program" = "$(printf '%s\n' "$arguments" | head -n 1)" ] || exit 1
  shift 2
  for plist do
    [ -n "$plist" ] || continue
    expected=$(mac_launch_definition "$plist") || continue
    [ "$arguments" = "$expected" ] && mac_worker_environment "$loaded" "$plist" && exit 0
  done
  exit 1
)
mac_job_slot() (
  loaded=$("$1" print "$2" 2>/dev/null); status=$?
  case "$status" in
    113) exit 0;;
    0) shift 2; mac_loaded_definition "$loaded" "$@";;
    *) exit 1;;
  esac
)
mac_restored_job() (
  loaded=$("$1" print "$2" 2>/dev/null) || exit 1
  mac_loaded_definition "$loaded" "$3" "$3"
)`;
}

function launchdRollbackSlot(program: string, service: MacRollbackService): string {
  return ["mac_job_slot", program, service.job, service.file, service.file, service.saved ?? ""]
    .map(shellWord)
    .join(" ");
}

const q = shellWord;

export function launchdRollbackStops(
  commands: readonly (readonly string[])[],
  folderLock: string,
  services?: readonly MacRollbackService[],
): string[] {
  const lines: string[] = [];
  const checks: string[] = [];
  for (const [program = "", , job = ""] of commands) {
    const service = services?.find((current) => current.job === job);
    // i18n-exempt: an internal error when a rollback plan omits the service definition.
    if (services && !service) throw new Error("The Mac watcher has no recorded service to stop.");
    const verify = service ? `${launchdRollbackSlot(program, service)} || exit 1; ` : "";
    // i18n-exempt: launchctl print's 113 is the same confirmed absence as launchdKeeps.
    const absent = `${q(program)} print ${q(job)} >/dev/null 2>&1; [ "$?" -eq 113 ]`;
    lines.push(
      `while :; do ${verify}${q(program)} bootout ${q(job)} || { ${absent}; } || { sleep 5; continue; }; break; done`,
    );
    // i18n-exempt: recheck confirmed absence before the shell restores files.
    if (service) checks.push(`${absent} || exit 1`);
  }
  return [...lines, folderLock, ...checks];
}

export function launchdRollbackResume(
  bootstrap: readonly string[],
  resume: readonly string[],
): string[] {
  const [program = "", , domain = "", file = ""] = bootstrap;
  const job = q(`${domain}/${basename(file, ".plist")}`);
  // i18n-exempt: a retry can already hold the restored job, but a different loaded job is not an acknowledgment.
  return [
    `restored_job() { mac_restored_job ${q(program)} ${job} ${q(file)}; }`,
    `if [ "$continued" -ne 1 ] || ! restored_job; then while :; do mac_job_slot ${q(program)} ${job} ${q(file)} ${q(file)} || exit 1; ${resume.join(" && ")} || restored_job || { sleep 5; continue; }; break; done; fi`,
  ];
}
