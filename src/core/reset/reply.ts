import { AsyncLocalStorage } from "node:async_hooks";

// A committed reset may stop the transport that is still carrying its reply.
const reply = new AsyncLocalStorage<Promise<void>>();

export const withResetReply = <T>(delivery: Promise<void>, work: () => T): T =>
  reply.run(delivery, work);

export const resetReplyDelivery = (): Promise<void> => reply.getStore() ?? Promise.resolve();
