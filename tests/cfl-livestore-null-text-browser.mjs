// Run with a loopback-only network namespace and a test-owned old build.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import { fixtureBackend } from "./fixture";
import { createUiTestHost } from "./ui-test-host";
import { staticAssets } from "./static-assets.mjs";

const interfaces = (await readFile("/proc/net/dev", "utf8"))
  .split("\n")
  .slice(2)
  .filter((line) => line.includes(":"))
  .map((line) => line.split(":")[0].trim());
assert.deepEqual(interfaces, ["lo"]);
if (!process.env.CFL_OLD_WEB_BUILD)
  throw Error("CFL_OLD_WEB_BUILD is required");
const oldAssets = resolve(process.env.CFL_OLD_WEB_BUILD);
const newAssets = resolve("apps/web/build");
const sessionId = "fixture-session",
  generation = "fixture-generation";
const storeId = `cfl-${createHash("sha256")
  .update(JSON.stringify(["cfl-chat-v1", sessionId, generation]))
  .digest("hex")}`;
const events = [
  {
    name: "v1.ChatSource",
    args: {
      sessionId,
      messageId: "source",
      orderKey: "a0",
      createdAt: 1,
      turnId: null,
      operationId: null,
      role: "user",
      text: "\u0000起点\u0000终点 🐈\u0000",
      render: {},
    },
  },
  {
    name: "v1.ReplySegmentPublished",
    args: {
      sessionId,
      messageId: "reply",
      orderKey: "b0",
      createdAt: 2,
      turnId: null,
      operationId: null,
      segmentIndex: 0,
      text: "reply\u0000末尾 café\u0000",
      render: {},
    },
  },
];
const records = events.map((event, i) => ({
  seq_num: i,
  timestamp: 1,
  body: JSON.stringify({
    ...event,
    seqNum: i + 1,
    parentSeqNum: i,
    clientId: "fixture-writer",
    sessionId: "fixture-writer-session",
  }),
}));
const originalRecords = JSON.stringify(records);
const row = (event, text) => {
  const {
    sessionId,
    messageId,
    orderKey,
    createdAt,
    turnId,
    operationId,
    render,
  } = event.args;
  const segmentIndex = event.args.segmentIndex ?? -1;
  return {
    id: JSON.stringify([sessionId, messageId, segmentIndex]),
    sessionId,
    messageId,
    orderKey,
    segmentIndex,
    createdAt,
    turnId,
    operationId,
    role: event.args.role ?? "agent",
    text,
    renderJson: JSON.stringify(render),
  };
};
const normalized = events.map((event) =>
  row(event, event.args.text.replaceAll("\u0000", "")),
);
const oldRows = events.map((event) =>
  row(event, event.args.text.split("\u0000")[0]),
);
const fixture = fixtureBackend();
const host = await createUiTestHost(fixture.backend);
const sockets = new Map(),
  readers = new Set();
let assets = oldAssets,
  offline = false,
  recentRows = oldRows,
  pulls = 0;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req, server) {
    const url = new URL(req.url),
      path = url.pathname;
    if (path === "/__opfs")
      return new Response("<!doctype html>", {
        headers: { "content-type": "text/html" },
      });
    if (path === "/api/chat/socket" && server.upgrade(req)) return;
    if (path === "/api/auth/status")
      return Response.json({ mode: "passkey", state: "signed_in" });
    if (path === "/api/chat/sync/recent")
      return offline
        ? new Response(null, { status: 503 })
        : Response.json({
            version: 1,
            storeId,
            sessionId,
            generation,
            rows: recentRows,
            truncated: false,
          });
    if (path === "/api/chat/sync") {
      if (offline) return new Response(null, { status: 503 });
      if (req.method === "HEAD") return new Response(null, { status: 200 });
      pulls++;
      return new Response(
        new ReadableStream({
          start(controller) {
            const args = JSON.parse(url.searchParams.get("args"));
            const start =
              args.s2SeqNum == null || args.s2SeqNum === "from-start"
                ? 0
                : Number(args.s2SeqNum) + 1;
            const part = records.slice(start);
            if (part.length)
              controller.enqueue(
                new TextEncoder().encode(
                  `event: batch\ndata: ${JSON.stringify({ records: part, tail: { seq_num: records.length, timestamp: 1 } })}\n\n`,
                ),
              );
            if (!args.live) {
              controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
              controller.close();
            } else readers.add(controller);
          },
          cancel(controller) {
            readers.delete(controller);
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    if (path.startsWith("/api/")) return new Response(null, { status: 404 });
    return staticAssets(assets, path);
  },
  websocket: {
    open(socket) {
      sockets.set(
        socket,
        host.connect(socket, async () => true),
      );
    },
    message(socket, message) {
      void sockets.get(socket).receive(String(message));
    },
    close(socket) {
      sockets.get(socket)?.close();
      sockets.delete(socket);
    },
  },
});
const root = await mkdtemp(join(tmpdir(), "cfl-null-web-"));
let context;
const open = async () => {
  context = await chromium.launchPersistentContext(root, {
    headless: true,
    executablePath: process.env.APP_ACCEPTANCE_BROWSER ?? "/usr/bin/chromium",
  });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return url.hostname === "127.0.0.1" &&
      ["http:", "https:"].includes(url.protocol)
      ? route.continue()
      : route.abort("blockedbyclient");
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(new URL("/chat", server.url).href);
  return { page, errors };
};
const snapshot = async () => {
  context = await chromium.launchPersistentContext(root, {
    headless: true,
    executablePath: process.env.APP_ACCEPTANCE_BROWSER ?? "/usr/bin/chromium",
  });
  const page = await context.newPage();
  await page.goto(new URL("/__opfs", server.url).href);
  const files = await page.evaluate(async () => {
    const result = [];
    async function visit(directory, prefix) {
      for await (const [name, entry] of directory.entries()) {
        const path = `${prefix}/${name}`;
        if (entry.kind === "directory") await visit(entry, path);
        else {
          const bytes = await (await entry.getFile()).arrayBuffer();
          const hash = Array.from(
            new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
            (b) => b.toString(16).padStart(2, "0"),
          ).join("");
          const text = new TextDecoder().decode(bytes);
          if (
            text.includes("v1.ChatSource") &&
            text.includes("v1.ReplySegmentPublished") &&
            text.includes("\\u0000")
          ) {
            result.push({
              path,
              hash,
              sourceText: text.includes("\\u0000起点\\u0000终点 🐈"),
              replyText: text.includes("reply\\u0000末尾 café"),
              writer: text.includes("fixture-writer"),
            });
          }
        }
      }
    }
    await visit(await navigator.storage.getDirectory(), "");
    return result;
  });
  await context.close();
  context = undefined;
  return files;
};
try {
  let { page, errors } = await open();
  assert.equal(oldRows[0].text, "");
  await expect(page.getByText("reply", { exact: true })).toBeVisible({
    timeout: 30000,
  });
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            JSON.parse(
              localStorage.getItem("lamplit.cfl.chatScope.v1") ?? "null",
            )?.ready,
        ),
      { timeout: 30000 },
    )
    .toBe(true);
  await expect(page.getByText("起点终点 🐈", { exact: true })).toHaveCount(0);
  assert.ok(pulls > 0);
  assert.deepEqual(errors, []);
  await context.close();
  context = undefined;
  const before = await snapshot();
  assert.equal(before.length, 1);
  assert.ok(before[0].sourceText && before[0].replyText && before[0].writer);
  for (const reader of readers) {
    try {
      reader.close();
    } catch {}
  }
  readers.clear();
  offline = true;
  assets = newAssets;
  ({ page, errors } = await open());
  await expect(page.getByText("起点终点 🐈", { exact: true })).toBeVisible({
    timeout: 30000,
  });
  await expect(page.getByText("reply末尾 café", { exact: true })).toBeVisible({
    timeout: 30000,
  });
  const text = await page.locator("body").innerText();
  assert.ok(text.indexOf("起点终点 🐈") < text.indexOf("reply末尾 café"));
  assert.deepEqual(errors, []);
  assert.equal(JSON.stringify(records), originalRecords);
  // Force a fresh preview coverage check on the next online open.
  await page.evaluate(() => {
    const key = "lamplit.cfl.chatScope.v1";
    const scope = JSON.parse(localStorage.getItem(key));
    scope.ready = false;
    localStorage.setItem(key, JSON.stringify(scope));
  });
  await context.close();
  context = undefined;
  const after = await snapshot();
  assert.deepEqual(
    after,
    before,
    "the persisted event log remains byte-identical after rebuilding",
  );
  offline = false;
  recentRows = normalized;
  ({ page, errors } = await open());
  await expect(page.getByText("起点终点 🐈", { exact: true })).toBeVisible({
    timeout: 30000,
  });
  await expect(page.getByText("reply末尾 café", { exact: true })).toBeVisible({
    timeout: 30000,
  });
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            JSON.parse(
              localStorage.getItem("lamplit.cfl.chatScope.v1") ?? "null",
            )?.ready,
        ),
      { timeout: 30000 },
    )
    .toBe(true);
  assert.deepEqual(errors, []);
  assert.equal(JSON.stringify(records), originalRecords);
  console.log(
    "old OPFS -> offline schema rebuild -> normalized /recent coverage: source and reply text, ordering, stable synthetic event records passed",
  );
} finally {
  await context?.close();
  host.close();
  server.stop(true);
  await rm(root, { recursive: true, force: true });
}
