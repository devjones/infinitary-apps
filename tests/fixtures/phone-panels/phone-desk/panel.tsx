import type { PanelProps, PanelTaskBoard } from "@infinitary/contracts";
import { Button } from "@infinitary/ui";
import { useEffect, useState } from "react";

/**
 * The phone's desk fixture (ios/Infinitary/InfinitaryUITests/PhoneJourney+Panels.swift): a panel granted the
 * computer's notifications setting and task moves. As it opens it turns notifications off with no tap of the
 * captain's, and says what it was answered; its button queues the first task on the board waiting for the
 * captain's word, and says what that answered.
 */
type Answer = { ok: true } | { ok: false; text: string };
const say = (answer: Answer) => (answer.ok ? "done" : answer.text);

export default function Panel({ reads, settings, tasks }: PanelProps) {
  const [board, setBoard] = useState<PanelTaskBoard | null>(null);
  const [unasked, setUnasked] = useState("");
  const [queued, setQueued] = useState("");
  useEffect(() => reads.subscribe("tasks.board", setBoard), [reads]);
  useEffect(() => {
    if (!settings) return;
    void settings
      .change("notifications", { enabled: false })
      .then((answer) => setUnasked(say(answer)));
  }, [settings]);
  const waiting = board?.tasks.find((task) => task.moves?.["queue-task"]);
  return (
    <div style={{ display: "grid", gap: "var(--space-2)" }}>
      <p style={{ margin: 0 }}>{settings ? "Settings granted" : "No settings"}</p>
      <p style={{ margin: 0 }}>{`Unasked: ${unasked}`}</p>
      {tasks && waiting && (
        <Button
          onClick={() =>
            void tasks.run(waiting.id, "queue-task").then((answer) => setQueued(say(answer)))
          }
        >
          {`Queue ${waiting.key}`}
        </Button>
      )}
      <p style={{ margin: 0 }}>{`Queued: ${queued}`}</p>
    </div>
  );
}
