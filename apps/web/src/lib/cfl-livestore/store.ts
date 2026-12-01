import { makePersistedAdapter } from "@livestore/adapter-web";
import SharedWorker from "@livestore/adapter-web/shared-worker?sharedworker";
import { createStorePromise } from "@livestore/livestore";
import Worker from "./worker?worker";
import { chatSchema } from "./chat-events";

export async function openStore(storeId: string, signal: AbortSignal) {
  // Do not present the adapter's memory fallback as a durable replica.
  await navigator.storage.getDirectory();
  return createStorePromise({
    storeId,
    signal,
    schema: chatSchema,
    disableDevtools: true,
    adapter: makePersistedAdapter({
      worker: Worker,
      sharedWorker: SharedWorker,
      storage: { type: "opfs" },
    }),
  });
}
