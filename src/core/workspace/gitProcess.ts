import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { hostEnv } from "../hostEnv";
import { windowsBash } from "../pi/windowsBash";
import { WindowsJobs } from "../placed/windowsProcesses";
import { hostPlatform } from "../platform";

/**
 * One git process the host runs (`git.ts`), and its output: the whole of
 * stdout, at most `maxBuffer` bytes a stream. A failure carries `stdout`,
 * `stderr`, `cmd`, the exit `code`, the `signal` that ended it and
 * `killed` once the time limit stopped it, as `execFile`'s did; an abort
 * rejects with an `AbortError`.
 *
 * A run that can be stopped - a time limit or an abort signal - leads a
 * process group of its own, and a stop ends the whole group. Git starts
 * its remote helpers as its own children: `git remote-http` and the
 * `git-remote-http` under it for an http origin, `ssh` for an ssh one.
 * Stopping git alone left them running with no parent, holding the host's
 * connection until the host dropped it, two more for every stopped attempt
 * (INF-3158). A program that put itself in a session of its own, as git's
 * detached maintenance does, is not stopped on Unix. On Windows the job
 * keeps its members even after Git exits; cancellation waits for them.
 */
export function runGitProcess(
  file: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    maxBuffer: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<string> {
  const { maxBuffer, timeoutMs, signal } = options;
  const cmd = [file, ...args].join(" ");
  const windows = hostPlatform() === "win32";
  const stoppable = Boolean(timeoutMs) || signal !== undefined;
  const ownGroup = stoppable && !windows;
  const ownedLaunch = windows && stoppable;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(abortError(signal), { cmd, stdout: "", stderr: "" }));
      return;
    }
    const bash = ownedLaunch ? directGitBash() : undefined;
    if (ownedLaunch && !bash) {
      reject(
        Object.assign(
          // i18n-exempt: Git process diagnostics, not user-facing refusal text.
          new Error("Cannot start Git in a Windows job without Git Bash"),
          {
            cmd,
            stdout: "",
            stderr: "",
          },
        ),
      );
      return;
    }
    const child = bash
      ? spawn(
          bash,
          [
            "--noprofile",
            "--norc",
            "-c",
            // i18n-exempt: a shell startup gate, never shown to a person.
            'IFS= read -r ready && [[ $ready = go ]] && exec "$@"',
            "git",
            file.replaceAll("\\", "/"),
            ...args,
          ],
          {
            env: { ...options.env, BASH_ENV: "", ENV: "", MSYS2_ARG_CONV_EXCL: "*" },
            windowsHide: true,
          },
        )
      : spawn(file, args, { env: options.env, detached: ownGroup });
    const pid = child.pid;
    const jobs = ownedLaunch ? new WindowsJobs() : null;
    const owned = pid !== undefined && jobs?.lead(pid) ? jobs : null;
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const bytes = { stdout: 0, stderr: 0 };
    let failure: Error | undefined;
    let killed = false;
    let settled = false;
    let stoppingTree: Promise<void> | undefined;
    const stop = (why?: Error): void => {
      failure ??= why;
      if (killed || (!ownGroup && !owned && (child.exitCode !== null || child.signalCode !== null)))
        return;
      killed = true;
      if (owned && pid !== undefined) {
        stoppingTree = drainWindowsJob(owned, pid);
        return;
      }
      if (ownGroup && pid !== undefined) {
        stoppingTree = drainUnixGroup(pid);
        return;
      }
      child.stdout.destroy();
      child.stderr.destroy();
      child.kill("SIGTERM");
    };
    // i18n-exempt: Git process diagnostics, not user-facing refusal text.
    const timer = timeoutMs
      ? setTimeout(
          () =>
            stop(
              Object.assign(new Error(`Git timed out after ${timeoutMs} ms`), {
                code: "ETIMEDOUT",
              }),
            ),
          timeoutMs,
        )
      : undefined;
    const onAbort = () => stop(signal ? abortError(signal) : undefined);
    signal?.addEventListener("abort", onAbort, { once: true });
    const settle = (code: number | null, ended: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (owned && pid !== undefined) owned.release(pid);
      const stdout = Buffer.concat(output.stdout).toString("utf8");
      const stderr = Buffer.concat(output.stderr).toString("utf8");
      if (!failure && code === 0 && ended === null) {
        resolve(stdout);
        return;
      }
      const error =
        failure ??
        Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), {
          code,
          killed,
          signal: ended,
        });
      reject(Object.assign(error, { cmd, stdout, stderr }));
    };
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].on("data", (chunk: Buffer) => {
        const room = maxBuffer - bytes[stream];
        bytes[stream] += chunk.length;
        output[stream].push(chunk.length > room ? chunk.subarray(0, Math.max(room, 0)) : chunk);
        if (bytes[stream] > maxBuffer) {
          const overflow = new RangeError(`${stream} maxBuffer length exceeded`);
          failure ??= Object.assign(overflow, { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
          stop();
        }
      });
    }
    child.on("error", (caught) => {
      failure ??= caught;
      child.stdout.destroy();
      child.stderr.destroy();
      if (stoppingTree) void stoppingTree.then(() => settle(null, null));
      else settle(null, null);
    });
    if (bash) {
      if (owned) {
        child.stdin.on("error", (error) => stop(error));
        child.stdin.end("go\n");
      } else {
        // The shell cannot start Git without the line sent only after assignment.
        // i18n-exempt: a Git process error, not a user-facing refusal.
        failure = new Error("Could not assign Git to a Windows job");
        child.stdin.end();
      }
    }
    child.once("close", (code, ended) => {
      if (stoppingTree) void stoppingTree.then(() => settle(code, ended));
      else settle(code, ended);
    });
  });
}

async function drainWindowsJob(jobs: WindowsJobs, pid: number): Promise<void> {
  await drainOwnedProcesses(pid, () => {
    if (!jobs.exists(pid)) return true;
    jobs.stop(pid, true);
    return !jobs.exists(pid);
  });
}

async function drainUnixGroup(pid: number): Promise<void> {
  await drainOwnedProcesses(pid, async (attempt) => {
    try {
      process.kill(-pid, attempt === 0 ? "SIGTERM" : "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    }
    // Orphaned zombies cannot touch the folder but may stay in the process table until reaped.
    if (attempt === 0) return false;
    return new Promise<boolean>((resolve) => {
      execFile(
        "/bin/ps",
        ["-A", "-o", "pgid=,stat="],
        { env: hostEnv(), timeout: 1_000, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout) => {
          resolve(
            !error &&
              !stdout.split("\n").some((line) => {
                const [group, state] = line.trim().split(/\s+/, 2);
                return Number(group) === pid && !state?.startsWith("Z");
              }),
          );
        },
      );
    });
  });
}

async function drainOwnedProcesses(
  pid: number,
  ended: (attempt: number) => boolean | Promise<boolean>,
): Promise<void> {
  for (let attempt = 0; !(await ended(attempt)); attempt++) {
    if (attempt === 6) {
      // i18n-exempt: process diagnostics, not user-facing refusal text.
      console.warn(`[git] Still waiting for process group ${pid}; keeping the work folder held.`);
    }
    await delay(Math.min(25 * 2 ** attempt, 1_000));
  }
}

function directGitBash(): string | undefined {
  const shell = windowsBash();
  if (!shell) return undefined;
  // Git's bin entry can be a launcher. Assign the shell itself, not a parent that already spawned it.
  const bin = win32.dirname(shell);
  const direct = win32.join(bin, "..", "usr", "bin", "bash.exe");
  if (existsSync(direct)) return direct;
  return win32.basename(win32.dirname(bin)).toLowerCase() === "usr" ? shell : undefined;
}

function abortError(signal: AbortSignal): Error {
  return Object.assign(new Error("The operation was aborted", { cause: signal.reason }), {
    name: "AbortError",
    code: "ABORT_ERR",
  });
}
