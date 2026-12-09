import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Core } from "@core/index";
import { seedTask } from "@core/tasks/seedTask";

/**
 * The home's side of the phone check's secret uses (ios/Infinitary/InfinitaryUITests/PhoneJourney.swift,
 * `testSecretsApprovals`): the home's task reads the kept calendar sign-in through the calendar broker, and, for
 * INF-10968's plan, part 2 (docs/secrets.md, "Uses that wait together"), three tasks each run a script with it at once,
 * so their uses share one Secrets card. Each run notes its row once it has the key; `rows` lists the rows that ran.
 */
export function phoneSecretUses(
  core: Core,
  task: string,
  root: string,
  within: (promise: Promise<void>, failure: string) => Promise<void>,
) {
  const ran = join(root, "secret-rows-ran");
  let reads = 0;
  let rows: string[] = [];
  const cardTitle = async (request: string) =>
    (await core.dispatch("inf:cards:list", [])).find(
      (card) => card.id === `card-secrets-use-${request}`,
    )?.title ?? null;
  const ended = async () => {
    const { history } = await core.services.secrets.view();
    return rows.every((request) =>
      history.some((item) => item.request === request && item.state !== "waiting"),
    );
  };
  const routes: Record<string, () => Promise<unknown>> = {
    "POST secrets-request": async () => {
      reads += 1;
      const receipt = await core.services.secrets.broker(
        {
          id: `phone-read-${reads}`,
          reason: "Read my next planning meeting",
          broker: "calendar",
          input: { calendar: "primary" },
        },
        task,
      );
      // The approval card names the secret and the task that asked; read it from the card itself.
      return {
        request: receipt.request,
        state: receipt.state,
        title: await cardTitle(receipt.request),
      };
    },
    "POST secrets-request-rows": async () => {
      const folder = join(root, "secret-rows");
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "upload.sh"), `test -n "$KEY" && echo "$1" >> "${ran}"\n`);
      const requests: string[] = [];
      for (const row of [1, 2, 3]) {
        const asking = seedTask(core.services.tasks, {
          id: `phone-rows-${row}`,
          title: `Upload nightly build ${row}`,
          status: "queued",
          startPolicy: "on-request",
        });
        const receipt = await core.services.secrets.commandFor({ task: asking.id }).inject({
          id: `phone-rows-${row}`,
          reason: asking.title,
          cwd: folder,
          argv: ["/bin/sh", "upload.sh", `--row-${row}`],
          env: { KEY: "calendar" },
        });
        requests.push(receipt.request);
      }
      rows = requests;
      return { requests, title: await cardTitle(requests[0] ?? "") };
    },
    // Answers once every shared-card row ended on this computer, as Secrets says when each use ends.
    "POST secrets-rows-ended": async () => {
      let stop = () => {};
      const all = new Promise<void>((resolve) => {
        stop = core.events.subscribe((channel) => {
          if (channel === "inf:secrets:changed") void ended().then((done) => done && resolve());
        });
      });
      try {
        if (!(await ended())) await within(all, "A shared-card row did not end on this computer");
      } finally {
        stop();
      }
      return { ended: true };
    },
  };
  return {
    command: (route: string) => routes[route]?.(),
    /** Each shared-card row's script that ran with the key, sorted. */
    rows: () => (existsSync(ran) ? readFileSync(ran, "utf8").trim().split("\n").sort() : []),
  };
}
