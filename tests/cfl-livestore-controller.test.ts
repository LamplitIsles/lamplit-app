import { expect, test } from "bun:test";
import { ChatController } from "../apps/web/src/lib/chat-controller.ts";
import { TimelineSource } from "../apps/web/src/lib/cfl-livestore/source.ts";
import { createChatHost } from "../packages/contracts/src/server.ts";
import { fixtureBackend } from "./fixture.ts";
const eventually = async (check: () => unknown) => {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test("local history stays separate from the Chord window and sends once", async () => {
  const fixture = fixtureBackend();
  let historyReads = 0,
    submissions = 0;
  const backend = {
    ...fixture.backend,
    async historySync(
      ..._args: Parameters<typeof fixture.backend.historySync>
    ) {
      historyReads++;
      throw new Error("unexpected history");
    },
    async submit(...args: Parameters<typeof fixture.backend.submit>) {
      submissions++;
      return fixture.backend.submit(...args);
    },
  };
  const host = await createChatHost(backend);
  const channels = new Map<object, ReturnType<typeof host.connect>>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, server) {
      if (server.upgrade(req)) return;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        channels.set(
          ws,
          host.connect(ws, async () => true),
        );
      },
      message(ws, data) {
        void channels.get(ws)!.receive(String(data));
      },
      close(ws) {
        channels.get(ws)?.close();
        channels.delete(ws);
      },
    },
  });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { href: `http://127.0.0.1:${server.port}/` },
  });
  const rows = Array.from({ length: 35 }, (_, n) => ({
    id: JSON.stringify(["fixture-session", `m${n}`, -1]),
    sessionId: "fixture-session",
    messageId: `m${n}`,
    orderKey: String(n).padStart(4, "0"),
    segmentIndex: -1,
    createdAt: n,
    turnId: null,
    operationId: null,
    role: "user" as const,
    text: `voice ${n}`,
    renderJson: "{}",
  }));
  const source = new TimelineSource({
    async load() {
      return null;
    },
    async save() {},
    async clear() {},
    async recent() {
      return {
        sessionId: "fixture-session",
        generation: "g",
        storeId: "fixture",
        rows: rows.slice(-30),
        truncated: true,
      };
    },
    async open() {
      return {
        watch(limit, update) {
          update([...rows].reverse().slice(0, limit + 1));
          return () => {};
        },
        contains() {
          return true;
        },
        async close() {},
      };
    },
  });
  const saved = new Map<string, string>();
  const controller = new ChatController(
    () => {},
    {
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => {
        saved.set(key, value);
      },
    },
    undefined,
    source,
  );
  try {
    controller.start();
    await eventually(
      () =>
        controller.connected &&
        controller.localTimelineDurable &&
        controller.localTimeline?.previewCovered === true,
    );
    expect(controller.localTimeline?.rows.map((row) => row.messageId)).toEqual(
      rows.slice(-30).map((row) => row.messageId),
    );
    await controller.loadOlder();
    expect(controller.localTimeline?.rows.map((row) => row.messageId)).toEqual(
      rows.map((row) => row.messageId),
    );
    expect(controller.localTimeline?.hasOlder).toBe(false);
    expect(historyReads).toBe(0);
    await controller.send("fixture send");
    expect(submissions).toBe(1);
    expect(controller.older).toEqual([]);
  } finally {
    controller.close();
    host.close();
    server.stop(true);
    if (previous) Object.defineProperty(globalThis, "location", previous);
    else Reflect.deleteProperty(globalThis, "location");
  }
});
