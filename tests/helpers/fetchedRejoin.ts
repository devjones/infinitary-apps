import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeInstalled } from "../../src/core/helper/background";
import { scratchDir } from "./scratchDirs";

export function fetchedRejoin(dataDir: string, kind: "Mac bundle" | "selected AppImage") {
  const linux = kind === "selected AppImage";
  const name = linux ? "infinitary.AppImage" : "Firstmate 3000.app";
  const canonical = join(dataDir, "app", name);
  const app = linux
    ? join(dataDir, "app", "infinitary-next-c58dbe5a-169f-4fb4-8289-806f31000849.AppImage")
    : canonical;
  const fetched = join(scratchDir("infinitary-manual-rejoin-"), name);
  const entry = (copy: string) =>
    linux ? copy : join(copy, "Contents", "MacOS", "Firstmate 3000");
  const contents = "#!/bin/sh\n# replacement manual worker\n";
  const predecessor = "previous worker kept across login";
  if (linux) {
    mkdirSync(dirname(app), { recursive: true });
    writeFileSync(canonical, predecessor);
    writeFileSync(app, "worker selected for login", { mode: 0o755 });
    writeInstalled(dataDir, { service: null, app });
  }
  mkdirSync(dirname(entry(fetched)), { recursive: true });
  writeFileSync(entry(fetched), contents, { mode: 0o755 });
  return {
    app,
    fetched,
    expected: linux ? [contents, predecessor] : [contents],
    read: () =>
      [entry(app), ...(linux ? [canonical] : [])].map((file) => readFileSync(file, "utf8")),
  };
}
