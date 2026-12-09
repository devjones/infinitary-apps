import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratchDir } from "./scratchDirs";

export function packageProgram(version = "0.1.20") {
  const root = scratchDir("infinitary-linux-package-");
  const executable = join(root, "infinitary");
  const resources = join(root, "resources");
  mkdirSync(resources);
  writeFileSync(join(resources, "package-type"), "deb\n");
  writeFileSync(executable, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, { mode: 0o700 });
  const alias = join(root, "firstmate-3000");
  symlinkSync(executable, alias);
  return { executable, alias };
}
