import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LIST_RULES } from "../../../tests/fixtures/policyListRules";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { readPolicySources, systemPolicyIo } from "./readPolicy";

// The approved enterprise controls plan's reader on a Mac
// (docs/managed-policy.md, "Sources"): a configuration profile's managed
// preferences, read as a file with this Mac's own plutil, for the whole
// computer and for this account. Listed in scripts/mac-unit-tests.ts: only a
// Mac has plutil.

/** A managed preferences file as a profile for the domain leaves it, as XML. */
const PROFILE = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>PayloadUUID</key>
	<string>6F1B8E5C-7D1A-4B8B-9A55-3C2B7E1A0D44</string>
	<key>disableBrowser</key>
	<true/>
	<key>disableRemoteAccess</key>
	<false/>
	<key>updateChannel</key>
	<string>stable</string>
</dict>
</plist>
`;

const ACCOUNT_PROFILE = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>disableRemoteAccess</key>
	<true/>
</dict>
</plist>
`;

/** A profile value JSON cannot hold, which plutil refuses to convert. */
const DATED_PROFILE = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>disableBrowser</key>
	<date>2026-12-01T00:00:00Z</date>
</dict>
</plist>
`;

/**
 * A profile setting lists as an administrator writes them: arrays of
 * strings, one with an item this version does not know, and one with an
 * integer where only strings belong.
 */
const LIST_PROFILE = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>PayloadIdentifier</key>
	<string>com.example.infinitary.policy</string>
	<key>allowRemoteAccess</key>
	<array>
		<string>work-computers</string>
		<string>tablets</string>
		<string>phones</string>
	</array>
	<key>blockedSites</key>
	<array>
		<string>ads.example.com</string>
		<string>*.tracker.example</string>
	</array>
</dict>
</plist>
`;

const MIXED_LIST_PROFILE = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>blockedSites</key>
	<array>
		<string>ads.example.com</string>
		<integer>7</integer>
	</array>
</dict>
</plist>
`;

/**
 * The crew's approval modes and Claude's review rules as an administrator
 * writes them in a profile (docs/managed-policy.md, "How each source holds a
 * value"): an array of modes, one this version does not know, and a
 * dictionary of rule arrays, one under a list name it does not know.
 */
const APPROVAL_PROFILE = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>allowedApprovalModes</key>
	<array>
		<string>auto</string>
		<string>ask</string>
		<string>yolo</string>
	</array>
	<key>autoReview</key>
	<dict>
		<key>environment</key>
		<array>
			<string>Trusted source control: github.example.com/acme and its repositories</string>
		</array>
		<key>hard_deny</key>
		<array>
			<string>Never read or copy files under ~/.ssh or ~/.aws</string>
		</array>
		<key>soft_deny</key>
		<array>
			<string>Pushing to a release branch</string>
			<string>Deleting a cloud storage bucket</string>
		</array>
		<key>deny</key>
		<array>
			<string>Anything at all</string>
		</array>
	</dict>
</dict>
</plist>
`;

/** Review rules where a dictionary of arrays belongs: an array of strings. */
const FLAT_REVIEW_PROFILE = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>autoReview</key>
	<array>
		<string>Never push to a release branch</string>
	</array>
</dict>
</plist>
`;

const FILE = "com.getinfinitary.infinitary.plist";

describe.runIf(process.platform === "darwin")("a Mac configuration profile", () => {
  it("reads the computer's and this account's profile, binary as the system writes it", async () => {
    const folder = scratchDir("policy-profiles-");
    const user = userInfo().username;
    mkdirSync(join(folder, user));
    writeFileSync(join(folder, FILE), PROFILE);
    writeFileSync(join(folder, user, FILE), ACCOUNT_PROFILE);
    execFileSync("/usr/bin/plutil", ["-convert", "binary1", join(folder, FILE)]);
    expect(await readPolicySources({ profiles: { folder, user } }, systemPolicyIo())).toEqual([
      {
        kind: "mac-profile",
        location: join(folder, FILE),
        state: "read",
        values: { disableBrowser: true, disableRemoteAccess: false },
        unknownKeys: ["updateChannel"],
        unknownValues: [],
      },
      {
        kind: "mac-profile-user",
        location: join(folder, user, FILE),
        state: "read",
        values: { disableRemoteAccess: true },
        unknownKeys: [],
        unknownValues: [],
      },
    ]);
  });

  // The approved policy-locked-switches plan: Diagnostics' and the person's
  // reporting connection's keys are plist booleans like every other key.
  it("reads Diagnostics' and the reporting connection's keys as plist booleans", async () => {
    const folder = scratchDir("policy-locked-switches-profile-");
    writeFileSync(
      join(folder, FILE),
      PROFILE.replace(
        "\t<key>updateChannel</key>",
        "\t<key>disableDiagnostics</key>\n\t<true/>\n\t<key>disableUsageConnection</key>\n\t<false/>\n\t<key>updateChannel</key>",
      ),
    );
    expect(
      await readPolicySources({ profiles: { folder, user: "nobody-here" } }, systemPolicyIo()),
    ).toEqual([
      {
        kind: "mac-profile",
        location: join(folder, FILE),
        state: "read",
        values: {
          disableBrowser: true,
          disableRemoteAccess: false,
          disableDiagnostics: true,
          disableUsageConnection: false,
        },
        unknownKeys: ["updateChannel"],
        unknownValues: [],
      },
    ]);
  });

  it("reads no source where no profile is", async () => {
    const folder = scratchDir("policy-no-profile-");
    expect(
      await readPolicySources(
        { profiles: { folder, user: userInfo().username } },
        systemPolicyIo(),
      ),
    ).toEqual([]);
  });

  it.each([
    ["holds a date", DATED_PROFILE],
    ["is not a property list", "not a plist"],
  ])("reads a profile that %s as unreadable", async (_, text) => {
    const folder = scratchDir("policy-bad-profile-");
    writeFileSync(join(folder, FILE), text);
    expect(
      await readPolicySources({ profiles: { folder, user: "nobody-here" } }, systemPolicyIo()),
    ).toEqual([
      {
        kind: "mac-profile",
        location: join(folder, FILE),
        state: "unreadable",
        values: {},
        unknownKeys: [],
        unknownValues: [],
      },
    ]);
  });

  it("reads a profile's arrays as lists, listing an item the key does not know", async () => {
    const folder = scratchDir("policy-list-profile-");
    writeFileSync(join(folder, FILE), LIST_PROFILE);
    execFileSync("/usr/bin/plutil", ["-convert", "binary1", join(folder, FILE)]);
    expect(
      await readPolicySources(
        { profiles: { folder, user: "nobody-here" } },
        systemPolicyIo(),
        LIST_RULES,
      ),
    ).toEqual([
      {
        kind: "mac-profile",
        location: join(folder, FILE),
        state: "read",
        values: {
          allowRemoteAccess: ["work-computers", "phones"],
          blockedSites: ["ads.example.com", "*.tracker.example"],
        },
        unknownKeys: [],
        unknownValues: [{ key: "allowRemoteAccess", value: "tablets" }],
      },
    ]);
  });

  it("reads the approval modes' array and the review rules' dictionary, listing what it does not know", async () => {
    const folder = scratchDir("policy-approval-profile-");
    writeFileSync(join(folder, FILE), APPROVAL_PROFILE);
    execFileSync("/usr/bin/plutil", ["-convert", "binary1", join(folder, FILE)]);
    expect(
      await readPolicySources({ profiles: { folder, user: "nobody-here" } }, systemPolicyIo()),
    ).toEqual([
      {
        kind: "mac-profile",
        location: join(folder, FILE),
        state: "read",
        values: {
          allowedApprovalModes: ["auto", "ask"],
          autoReview: {
            environment: ["Trusted source control: github.example.com/acme and its repositories"],
            hard_deny: ["Never read or copy files under ~/.ssh or ~/.aws"],
            soft_deny: ["Pushing to a release branch", "Deleting a cloud storage bucket"],
          },
        },
        unknownKeys: [],
        unknownValues: [
          { key: "allowedApprovalModes", value: "yolo" },
          { key: "autoReview", value: "deny" },
        ],
      },
    ]);
  });

  it("reads review rules in an array where a dictionary belongs as unreadable", async () => {
    const folder = scratchDir("policy-approval-profile-");
    writeFileSync(join(folder, FILE), FLAT_REVIEW_PROFILE);
    expect(
      (
        await readPolicySources({ profiles: { folder, user: "nobody-here" } }, systemPolicyIo())
      ).map((source) => source.state),
    ).toEqual(["unreadable"]);
  });

  it("reads a profile whose list holds an integer as unreadable", async () => {
    const folder = scratchDir("policy-list-profile-");
    writeFileSync(join(folder, FILE), MIXED_LIST_PROFILE);
    expect(
      (
        await readPolicySources(
          { profiles: { folder, user: "nobody-here" } },
          systemPolicyIo(),
          LIST_RULES,
        )
      ).map((source) => source.state),
    ).toEqual(["unreadable"]);
  });
});
