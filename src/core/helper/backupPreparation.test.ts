import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { handOffPreparedBackup, prepareBackup } from "./backupPreparation";

it("reclaims an unpublished worker backup, not a replacement at its path", () => {
  // Managed remote-off preserves local update recovery and retained files (INF-10427).
  const root = scratchDir("infinitary-worker-backup-");
  const backup = join(root, "before-update");
  const save = (value: string) =>
    prepareBackup(backup, (stage) => {
      mkdirSync(stage);
      writeFileSync(join(stage, "installed.json"), value);
      return true;
    });
  save('{"version":1,"app":null,"service":null}');
  const expected = '{"version":1,"app":"/opt/infinitary/infinitary","service":null}';
  save(expected);
  expect(readFileSync(join(backup, "installed.json"), "utf8")).toBe(expected);
  renameSync(backup, join(root, "verified"));
  mkdirSync(backup);
  writeFileSync(join(backup, "kept"), expected);
  expect(() => save("new backup")).toThrow("backup path is occupied");
  expect(readFileSync(join(backup, "kept"), "utf8")).toBe(expected);
});

it("does not leave a fixed reservation for a failed or empty backup preparation", () => {
  const backup = join(scratchDir("infinitary-worker-backup-"), "before-update");
  expect(() =>
    prepareBackup(backup, (stage) => {
      mkdirSync(stage);
      throw new Error("Installed record disappeared during copy");
    }),
  ).toThrow("Installed record disappeared during copy");
  expect(existsSync(backup)).toBe(false);
  prepareBackup(backup, (stage) => {
    mkdirSync(stage);
    return false;
  });
  expect(existsSync(backup)).toBe(false);
});

it("leaves a same-name executable backup to the journal that took it", () => {
  const backup = join(scratchDir("infinitary-worker-backup-"), "infinitary.AppImage.previous");
  const save = (value: string) =>
    prepareBackup(backup, (stage) => {
      writeFileSync(stage, value, { mode: 0o700 });
      return true;
    });
  save("#!/bin/sh\nexit 75\n");
  handOffPreparedBackup(backup);
  expect(() => save("#!/bin/sh\nexit 0\n")).toThrow("backup path is occupied");
  expect(readFileSync(backup, "utf8")).toBe("#!/bin/sh\nexit 75\n");
});
