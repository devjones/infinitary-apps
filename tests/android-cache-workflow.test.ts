import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import { type RunJob, runJobs } from "./helpers/ciJobNames";
import { loadYamlFile, root, workflowValue } from "./helpers/releaseWorkflows";

// The Android check starts from caches written on main, so a brief miss on a public repository no longer fails a
// merge batch: batch pull request #895's Android job started from an empty Gradle home and failed when the Kotlin
// Gradle plugin did not resolve for a moment, and a request's took 429 Too Many Requests from Maven Central on a
// Robolectric jar. GitHub lets a run restore a cache from its own branch or the default branch alone, so only a run on
// main can fill the caches every request and batch reads. A request's emulator journeys later took 429 on
// junit-platform-launcher, part of AGP's test platform, which only connectedDebugAndroidTest resolves, so main's run
// fetches what that task reads too.

const FILE = "android-cache.yml";
const SHA = "a".repeat(40);

type Workflow = {
  on: {
    push?: { branches?: string[]; paths?: string[] };
    schedule?: { cron: string }[];
  };
};
type Step = {
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};
const steps = ({ job }: RunJob) => (job as { steps?: Step[] }).steps ?? [];

/**
 * Whether each cache a job keeps is written, as GitHub evaluates it in that job once its build ran and found nothing
 * cached: each Gradle setup step's writing and each cache save step's running, in the job's order.
 */
function writes(run: RunJob): boolean[] {
  const ran = {
    ...run.contexts,
    steps: { robolectric: { outputs: { "cache-hit": "false" } }, build: { outcome: "success" } },
  };
  return steps(run).flatMap((step) => {
    if (step.uses?.startsWith("gradle/actions/setup-gradle@"))
      return [!workflowValue(String(step.with?.["cache-read-only"]), ran)];
    if (step.uses?.startsWith("actions/cache/save@"))
      return [Boolean(workflowValue(String(step.if), ran))];
    return [];
  });
}

/** Whether the build step reruns the JVM tests in that job, with Robolectric's framework restored or not. */
function rerunsTests(run: RunJob, restored: boolean): boolean[] {
  const ran = {
    ...run.contexts,
    steps: { robolectric: { outputs: { "cache-hit": String(restored) } } },
  };
  return steps(run)
    .filter((step) => step.id === "build")
    .map((step) => Boolean(workflowValue(String(step.env?.RERUN_TESTS), ran)));
}

/**
 * Whether the build job fetches, with no device, what the emulator journeys read, once its build ran with that
 * outcome: each step that runs the Gradle task for it.
 */
function fetchesJourneyInputs(run: RunJob, outcome: "success" | "failure"): boolean[] {
  const ran = { ...run.contexts, steps: { build: { outcome } } };
  return steps(run)
    .filter((step) => step.run?.includes(":app:fetchJourneyInputs"))
    .map((step) => Boolean(workflowValue(String(step.if), ran)));
}

describe("the Android check's caches", () => {
  const workflow = loadYamlFile(`.github/workflows/${FILE}`) as Workflow;

  it("are written by the build job alone on a push to main, with no emulator journey", () => {
    const jobs = runJobs(FILE, {
      github: { event_name: "push", ref: "refs/heads/main", sha: SHA },
    });
    expect(jobs.map((each) => each.name)).toEqual([
      "Main push · Fill the Android Gradle cache / Main push · Android build, JVM tests and pictures (Linux)",
    ]);
    // Gradle's cache, then Robolectric's framework.
    expect(jobs.flatMap(writes)).toEqual([true, true]);
    // Robolectric fetches its framework only while the JVM tests run, and Gradle's restored build cache can answer
    // them without running, so main reruns them when it has no copy saved.
    expect(jobs.flatMap((job) => rerunsTests(job, false))).toEqual([true]);
    expect(jobs.flatMap((job) => rerunsTests(job, true))).toEqual([false]);
    // The emulator jobs write no cache and restore this one, so it also holds what their connectedDebugAndroidTest
    // reads beyond the build, fetched even when a test failed.
    expect(jobs.flatMap((job) => fetchesJourneyInputs(job, "success"))).toEqual([true]);
    expect(jobs.flatMap((job) => fetchesJourneyInputs(job, "failure"))).toEqual([true]);
  });

  it("are only read by a batch's Android job and a branch's request", () => {
    const batch = runJobs(
      "android.yml",
      {
        github: { event_name: "pull_request", ref: "refs/pull/895/merge" },
        inputs: { trigger: "Merge batch", ref: SHA, journeys: false },
      },
      true,
    );
    // A request whose chooser dealt one emulator job, which sets up Gradle as the build job does.
    const request = runJobs("android.yml", {
      github: { event_name: "workflow_dispatch", ref: "refs/heads/inf/a-change" },
      inputs: { affected: true },
      needs: {
        request: {
          result: "success",
          outputs: {
            count: "1",
            jobs: JSON.stringify([
              {
                number: 1,
                parts: "words",
                classes: "com.getinfinitary.app.journeys.WordsOnDeviceJourney",
              },
            ]),
          },
        },
      },
    });
    expect(batch.flatMap(writes)).toEqual([false, false]);
    expect(request.flatMap(writes)).toEqual([false, false, false]);
    expect(batch.flatMap((job) => rerunsTests(job, false))).toEqual([false]);
    // A batch runs no journey and a request's own emulator job fetches what it reads, so neither fetches it twice.
    expect(batch.flatMap((job) => fetchesJourneyInputs(job, "success"))).toEqual([false]);
    expect(request.flatMap((job) => fetchesJourneyInputs(job, "success"))).toEqual([false]);
    // The build job restores, before its build, the same folder main saves.
    const build = batch.flatMap(steps);
    const saved = build.filter((step) => step.uses?.startsWith("actions/cache/save@"));
    const restored = build.filter((step) => step.uses?.startsWith("actions/cache/restore@"));
    expect(restored.map((step) => step.with?.path)).toEqual(saved.map((step) => step.with?.path));
    expect(build.findIndex((step) => step.uses?.startsWith("actions/cache/restore@"))).toBeLessThan(
      build.findIndex((step) => step.id === "build"),
    );
  });

  it("are filled again when a merge to main changes what Gradle downloads", () => {
    expect(workflow.on.push?.branches).toEqual(["main"]);
    const paths = workflow.on.push?.paths ?? [];
    const selected = (file: string) => paths.some((glob) => posix.matchesGlob(file, glob));
    // The version catalog, the wrapper's pinned release, every build script and the Gradle properties decide which
    // plugins and libraries the build resolves; android.yml decides the setup-gradle release that keys the cache.
    for (const file of [
      "android/gradle/libs.versions.toml",
      "android/gradle/wrapper/gradle-wrapper.properties",
      "android/settings.gradle.kts",
      "android/build.gradle.kts",
      "android/app/build.gradle.kts",
      "android/kit/build.gradle.kts",
      "android/gradle.properties",
      ".github/workflows/android.yml",
    ]) {
      expect(existsSync(join(root, file)), file).toBe(true);
      expect(selected(file), file).toBe(true);
    }
  });

  it("are filled at least once a week, since GitHub drops a cache no run has read for seven days", () => {
    const crons = (workflow.on.schedule ?? []).map((each) => each.cron.split(" "));
    expect(crons.length).toBeGreaterThan(0);
    for (const [minute, hour, day, month, weekday] of crons) {
      expect([minute, hour], "a fixed time of day").toEqual([
        expect.stringMatching(/^\d+$/),
        expect.stringMatching(/^\d+$/),
      ]);
      expect([day, month], "every day of every month").toEqual(["*", "*"]);
      expect(weekday, "every day or one day a week").toMatch(/^(\*|[0-6])$/);
    }
  });
});
