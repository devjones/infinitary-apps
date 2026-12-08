import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { expect, it } from "vitest";
import { hostEnv } from "../hostEnv";
import { runGitProcess } from "./gitProcess";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

// Managed remote-off: an exited Git leader does not release its live clone transport.
it.skipIf(process.platform === "win32")(
  "settles its Unix process group before rejecting after the clone leader exits",
  async () => {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    const policy = new AbortController();
    const deadline = AbortSignal.timeout(4_000);
    const transport = `const socket = require('node:net').connect(${address.port}, '127.0.0.1', () => socket.write(process.argv[1]));`;
    const leader = `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(transport)}, String(process.pid)], {stdio:['ignore','inherit','inherit']}); child.once('spawn', () => process.exit(0));`;
    const accepted = once(server, "connection", { signal: deadline }) as Promise<[Socket]>;
    const git = runGitProcess(process.execPath, ["-e", leader], {
      env: hostEnv(),
      maxBuffer: 4096,
      signal: policy.signal,
    });
    void git.catch(() => {});
    let socket: Socket | undefined;
    try {
      [socket] = await accepted;
      const [pid] = (await once(socket, "data", { signal: deadline })) as [Buffer];
      await expect.poll(() => alive(Number(pid.toString()))).toBe(false);
      const closed = once(socket, "close", { signal: deadline });
      void closed.catch(() => {});
      policy.abort();
      const timeout = once(deadline, "abort").then(() => {
        throw deadline.reason;
      });
      await expect(Promise.race([git, timeout])).rejects.toMatchObject({ name: "AbortError" });
      await closed;
    } finally {
      policy.abort();
      socket?.destroy();
      server.close();
    }
  },
);
