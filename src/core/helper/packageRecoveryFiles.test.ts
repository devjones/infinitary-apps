import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { packageProgram } from "../../../tests/helpers/packageProgram";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { serviceUnit } from "./background";
import { restoredPackageUnit } from "./packageRecoveryFiles";

it("uses the packaged worker program, not the personal Linux launcher, for local recovery", () => {
  // Managed remote-off must keep local service recovery working (INF-10427).
  const dataDir = scratchDir("infinitary-worker-launcher-route-");
  const unit = join(dataDir, "infinitary-work.service");
  const { executable, alias } = packageProgram();
  const wrapper = join(dirname(executable), "resources", "launcher", "infinitary");
  mkdirSync(dirname(wrapper));
  writeFileSync(wrapper, `#!/bin/sh\nexec "${executable}" --no-sandbox "$@"\n`, { mode: 0o700 });
  for (const [launcher, expected] of [
    [executable, true],
    [alias, true],
    [wrapper, false],
  ] as const) {
    writeFileSync(
      unit,
      serviceUnit({ dataDir, launcher: { executable: launcher, args: [] }, env: {} }),
    );
    expect(restoredPackageUnit(dataDir, unit)).toBe(expected);
  }
});

it("verifies the Nix profile command through its package wrapper", () => {
  const dataDir = scratchDir("infinitary-nix-worker-route-");
  const root = scratchDir("infinitary-nix-worker-package-");
  const program = join(root, "lib", "infinitary", "infinitary");
  const resources = join(dirname(program), "resources");
  const wrapper = join(root, "bin", "infinitary");
  mkdirSync(resources, { recursive: true });
  mkdirSync(dirname(wrapper));
  writeFileSync(join(resources, "package-type"), "nix\n");
  writeFileSync(program, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(wrapper, `#!/bin/sh\nexec "${program}" "$@"\n`, { mode: 0o700 });
  const profile = join(scratchDir("infinitary-nix-worker-profile-"), "infinitary");
  symlinkSync(wrapper, profile);
  const unit = join(dataDir, "infinitary-work.service");
  writeFileSync(
    unit,
    serviceUnit({ dataDir, launcher: { executable: profile, args: [] }, env: {} }),
  );
  expect(restoredPackageUnit(dataDir, unit)).toBe(true);
});
