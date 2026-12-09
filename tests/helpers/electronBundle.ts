import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { readFileSync, symlinkSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { build } from "vite";
import { contractChangeFiles } from "../../src/core/connection/contractChanges";
import { contractRevisionFiles } from "../../src/core/prompts/contractVersion";
import { scratchDir } from "./scratchDirs";

const root = resolve(__dirname, "../..");

/**
 * The Electron binary the app runs on; its package names it, and core
 * imports no electron.
 */
export function electronBinary(): string {
  return join(
    root,
    "node_modules/electron/dist",
    readFileSync(join(root, "node_modules/electron/path.txt"), "utf8"),
  );
}

/**
 * Builds a test entry into one file, its imports inlined, and returns a
 * runner that starts it inside Electron as plain Node (`ELECTRON_RUN_AS_NODE`),
 * where Electron's own file reads show an `.asar` file as a folder.
 */
export async function bundleForElectron(
  entry: string,
  options: { useProjectDependencies?: boolean } = {},
): Promise<(...args: string[]) => SpawnSyncReturns<string>> {
  const outDir = scratchDir("infinitary-electron-bundle-");
  const name = `${basename(entry, ".ts")}.mjs`;
  // Native packages and optional CommonJS dependencies resolve as in the installed program.
  if (options.useProjectDependencies)
    symlinkSync(join(root, "node_modules"), join(outDir, "node_modules"), "junction");
  await build({
    configFile: false,
    logLevel: "silent",
    root,
    define: {
      __INF_CONTRACT_CHANGES__: JSON.stringify(contractChangeFiles()),
      __FM_CONTRACT_REVISIONS__: JSON.stringify(contractRevisionFiles()),
    },
    resolve: {
      alias: { "@core": resolve(root, "src/core"), "@shared": resolve(root, "src/shared") },
    },
    ssr: { noExternal: options.useProjectDependencies ? undefined : true, target: "node" },
    build: {
      ssr: resolve(root, entry),
      outDir,
      emptyOutDir: false,
      minify: false,
      target: "node24",
      rollupOptions: { output: { format: "es", entryFileNames: name } },
    },
  });
  return (...args) =>
    spawnSync(electronBinary(), [join(outDir, name), ...args], {
      encoding: "utf8",
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
}
