import { makeWorker } from "@livestore/adapter-web/worker";
import { makeSyncBackend } from "@livestore/sync-s2";
import { Effect, FetchHttpClient, Stream } from "@livestore/utils/effect";
import { chatSchema } from "./chat-events";

// The browser's same-origin session cookie is the only credential. Never let
// the sync backend send a write or address another endpoint.
const createBackend = makeSyncBackend({
  endpoint: new URL("/api/chat/sync", self.location.origin).href,
});
const backend: typeof createBackend = (args) => {
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (
      url.origin !== self.location.origin ||
      url.pathname !== "/api/chat/sync" ||
      !["GET", "HEAD"].includes(request.method)
    )
      throw new Error("invalid_sync_request");
    const response = await fetch(request, { redirect: "error" });
    if (response.status === 401 || response.status === 403) {
      const channel = new BroadcastChannel("cfl-chat-sync-auth");
      channel.postMessage(args.storeId);
      channel.close();
    }
    return response;
  };
  return createBackend(args).pipe(
    Effect.map((sync) => ({
      ...sync,
      connect: sync.connect.pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetcher),
      ),
      ping: sync.ping.pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetcher),
      ),
      pull: (...args: Parameters<typeof sync.pull>) =>
        sync
          .pull(...args)
          .pipe(Stream.provideService(FetchHttpClient.Fetch, fetcher)),
      push: (...args: Parameters<typeof sync.push>) =>
        sync
          .push(...args)
          .pipe(Effect.provideService(FetchHttpClient.Fetch, fetcher)),
    })),
    Effect.provideService(FetchHttpClient.Fetch, fetcher),
  );
};
makeWorker({ schema: chatSchema, sync: { backend } });
