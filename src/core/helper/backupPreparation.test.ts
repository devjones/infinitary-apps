import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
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
  const root = scratchDir("infinitary-worker-backup-");
  const backup = join(root, "before-update");
  expect(() =>
    prepareBackup(backup, (stage) => {
      mkdirSync(stage);
      throw new Error("Installed record disappeared during copy");
    }),
  ).toThrow("Installed record disappeared during copy");
  expect(readdirSync(root)).toEqual([]);
  prepareBackup(backup, (stage) => {
    mkdirSync(stage);
    return false;
  });
  expect(readdirSync(root)).toEqual([]);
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

it("reclaims a recorded partial stage but refuses an unrelated preparation receipt", () => {
  const root = scratchDir("infinitary-worker-backup-");
  const backup = join(root, "before-update");
  const record = `${backup}.preparing`;
  writeFileSync(record, "retained preparation notes");
  expect(() => prepareBackup(backup, () => true)).toThrow("backup path is occupied");
  expect(readFileSync(record, "utf8")).toBe("retained preparation notes");
  renameSync(record, join(root, "retained"));
  prepareBackup(backup, (partial) => {
    mkdirSync(partial);
    writeFileSync(join(partial, "installed.json"), '{"version":1,');
    expect(existsSync(record)).toBe(true);
    prepareBackup(backup, (fresh) => {
      expect(existsSync(partial)).toBe(false);
      writeFileSync(fresh, '{"version":1,"app":null,"service":null}');
      return true;
    });
    return false;
  });
  expect(readFileSync(backup, "utf8")).toBe('{"version":1,"app":null,"service":null}');
});

it("keeps a handed-off backup authoritative when receipt cleanup fails", () => {
  const root = scratchDir("infinitary-worker-backup-");
  const backup = join(root, "before-update");
  const saved = '{"version":1,"app":null,"service":null}';
  prepareBackup(backup, (stage) => {
    writeFileSync(stage, saved, { mode: 0o600 });
    return true;
  });
  chmodSync(root, 0o500);
  try {
    expect(() => handOffPreparedBackup(backup)).not.toThrow();
    expect(readFileSync(backup, "utf8")).toBe(saved);
  } finally {
    chmodSync(root, 0o700);
  }
});
