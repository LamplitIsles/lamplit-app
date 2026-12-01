import { readRecent, validScope } from "./recent";
import { TimelineSource, type SavedScope } from "./source";
import { StoreCoordinator } from "./store-coordinator";

const scopeKey = "lamplit.cfl.chatScope.v1";
const stores = new StoreCoordinator();
const hash = async (value: string) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");

/** Forget the last verified scope when the host reports a signed-out session. */
export function forgetBrowserTimeline() {
  localStorage.removeItem(scopeKey);
}

export function makeBrowserTimeline() {
  let source: TimelineSource;
  source = new TimelineSource({
    async load() {
      try {
        const raw = localStorage.getItem(scopeKey);
        if (!raw) return null;
        const value = JSON.parse(raw) as SavedScope;
        return typeof value.ready === "boolean" &&
          (await validScope(value, hash))
          ? value
          : null;
      } catch {
        return null;
      }
    },
    async save(scope) {
      localStorage.setItem(scopeKey, JSON.stringify(scope));
    },
    async clear() {
      forgetBrowserTimeline();
    },
    recent: (signal) => readRecent(hash, signal),
    async open(scope, signal, scopeRejected) {
      return stores.open(scope.storeId, signal, async () => {
        const channel = new BroadcastChannel("cfl-chat-sync-auth");
        channel.onmessage = (event) => {
          if (event.data === scope.storeId) scopeRejected();
        };
        try {
          const [{ openStore }, { timelineStore }] = await Promise.all([
            import("./store"), import("./store-query"),
          ]);
          if (signal.aborted) throw signal.reason;
          const store = await openStore(scope.storeId, signal);
          const timeline = timelineStore(store, scope);
          return {
            ...timeline,
            async close() {
              channel.close();
              await timeline.close();
            },
          };
        } catch (error) {
          channel.close();
          throw error;
        }
      });
    },
  });
  return source;
}
