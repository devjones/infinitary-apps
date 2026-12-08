import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { expect, it, vi } from "vitest";
import { hostEnv } from "../hostEnv";
import { runGitProcess } from "./gitProcess";

vi.setConfig({ testTimeout: 10_000 });

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function killTransport(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

// Managed remote-off: an exited Git leader does not release its live clone transport.
it.skipIf(process.platform === "win32").each(["abort", "timeout"] as const)(
  "settles its Unix process group before rejecting on %s after the clone leader exits",
  async (mode) => {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    const policy = new AbortController();
    const deadline = AbortSignal.timeout(4_000);
    const transport = `process.on('SIGTERM', () => {}); const socket = require('node:net').connect(${address.port}, '127.0.0.1', () => socket.write(process.argv[1] + ' ' + process.pid + '\\n'));`;
    const leader = `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(transport)}, String(process.pid)], {stdio:['ignore','inherit','inherit']}); child.once('spawn', () => process.exit(0));`;
    const accepted = once(server, "connection", { signal: deadline }) as Promise<[Socket]>;
    const git = runGitProcess(process.execPath, ["-e", leader], {
      env: hostEnv(),
      maxBuffer: 4096,
      signal: policy.signal,
      ...(mode === "timeout" ? { timeoutMs: 1_500 } : {}),
    });
    void git.catch(() => {});
    let socket: Socket | undefined;
    let transportPid: number | undefined;
    try {
      [socket] = await accepted;
      const [pids] = (await once(socket, "data", { signal: deadline })) as [Buffer];
      const [leaderPid, reportedTransport] = pids.toString().trim().split(" ").map(Number);
      if (!leaderPid || !reportedTransport) throw new Error("Expected both process IDs");
      transportPid = reportedTransport;
      await expect.poll(() => alive(leaderPid)).toBe(false);
      const closed = once(socket, "close", { signal: deadline });
      void closed.catch(() => {});
      if (mode === "abort") policy.abort();
      const timeout = once(deadline, "abort").then(() => {
        throw deadline.reason;
      });
      const settled = git.catch((error: unknown) => {
        const rows = execFileSync("/bin/ps", ["-A", "-o", "pid=,stat="], {
          encoding: "utf8",
          env: hostEnv(),
        });
        const stillRunning = rows.split("\n").some((row) => {
          const [pid, state] = row.trim().split(/\s+/, 2);
          return Number(pid) === transportPid && !state?.startsWith("Z");
        });
        expect(stillRunning).toBe(false);
        throw error;
      });
      await expect(Promise.race([settled, timeout])).rejects.toMatchObject(
        mode === "abort" ? { name: "AbortError" } : { code: "ETIMEDOUT" },
      );
      await closed;
    } finally {
      policy.abort();
      if (transportPid) killTransport(transportPid);
      socket?.destroy();
      server.close();
    }
  },
);
