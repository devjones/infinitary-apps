import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";
import { hostEnv } from "../src/core/hostEnv";
import { scratchDir } from "./helpers/scratchDirs";

const outcomes = { success: 0, failure: 42, stall: 124 } as const;
const names = Object.keys(outcomes) as (keyof typeof outcomes)[];

// INF-11501: after a stalled package download, allow one fresh attempt, not an unbounded wait.
it.for(names.flatMap((first) => names.map((second) => [first, second] as const)))(
  "bounds the package command when its first outcome is %s and the next would be %s",
  ([first, second]) => {
    const marker = join(scratchDir("inf-package-attempt-"), "first-attempt");
    const result = spawnSync(
      "bash",
      [
        "scripts/package-check-attempts.sh",
        "0.5s",
        "bash",
        "-c",
        `if [[ -f "$1" ]]; then
           echo 'attempt 2'
           outcome="$3"
         else
           echo 'attempt 1'
           touch "$1"
           outcome="$2"
         fi
         case "$outcome" in
           success) exit 0 ;;
           failure) exit 42 ;;
           stall) exec sleep 2 ;;
         esac`,
        "package-attempt",
        marker,
        first,
        second,
      ],
      { encoding: "utf8", env: hostEnv(), timeout: 4000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.stdout.trim().split("\n")).toEqual(
      first === "success" ? ["attempt 1"] : ["attempt 1", "attempt 2"],
    );
    expect(result.status).toBe(first === "success" ? 0 : outcomes[second]);
  },
);
