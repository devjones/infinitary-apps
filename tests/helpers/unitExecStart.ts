/**
 * The words of a systemd unit's `ExecStart=`, unquoted as systemd reads the
 * double-quoted words the app's own units write (`unitWord`,
 * src/core/helper/background.ts): the command line the started process gets.
 */
export function execStart(unit: string): string[] {
  const line = /^ExecStart=(.*)$/m.exec(unit)?.[1] ?? "";
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) =>
    (match[1] ?? "").replace(/\$\$/g, "$").replace(/\\(.)/g, "$1").replace(/%%/g, "%"),
  );
}

/** Reports the fragment for the unit the shell watcher actually asks the manager about. */
export function showUnitSlots(files: string[]): string {
  const q = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
  return `if [ "$2" = show ]; then
    for file in ${files.map(q).join(" ")}; do
      if [ "\${file##*/}" = "$5" ] || [ "\${file##*/}" = "$4" ] || [ "\${file##*/}" = "$3" ]; then
        if [ "$3" = --property=ActiveState ]; then
          if [ -f "$file" ]; then printf active; else printf inactive; fi
          exit 0
        fi
        if [ -f "$file" ]; then
          printf '%s\\n' 'LoadState=loaded' "FragmentPath=$file" 'NeedDaemonReload=no' 'DropInPaths='
        else
          printf '%s\\n' 'LoadState=not-found' 'FragmentPath=' 'NeedDaemonReload=no' 'DropInPaths='
        fi
        exit 0
      fi
    done
  fi`;
}
