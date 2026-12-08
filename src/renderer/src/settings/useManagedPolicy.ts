import type { ManagedPolicy } from "@shared/managedPolicy";
import { useEffect, useState } from "react";

export function useManagedPolicy(): ManagedPolicy | null {
  const [policy, setPolicy] = useState<ManagedPolicy | null>(null);

  useEffect(() => {
    let live = true;
    let pushed = false;
    void window.infinitary.policy
      .get()
      .then((read) => {
        if (live && !pushed) setPolicy(read);
      })
      .catch(() => {});
    const stop = window.infinitary.policy.onChange((next) => {
      pushed = true;
      setPolicy(next);
    });
    return () => {
      live = false;
      stop();
    };
  }, []);

  return policy;
}
