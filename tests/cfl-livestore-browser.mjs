// Isolated end-to-end fixture: CFL's fake native provider, actual sync feed,
// SQLite writer/proxy and browser app. It uses no real sessions or media.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, expect } from "@playwright/test";

// Run only inside a dedicated network namespace with loopback enabled. Child
// processes (fake Codex and Chromium included) inherit this boundary.
const interfaces = (await readFile("/proc/net/dev", "utf8"))
  .split("\n")
  .slice(2)
  .filter((line) => line.includes(":"))
  .map((line) => line.split(":")[0].trim());
assert.deepEqual(interfaces, ["lo"], "run in an isolated network namespace");
const validTarget = (value) => {
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !["127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password
  )
    throw new Error("non-loopback test target rejected");
  return url;
};
const requireBases = (config) => {
  if (!config.accountBase || !config.basinBase)
    throw new Error("both local S2 bases are required");
  validTarget(config.accountBase);
  validTarget(config.basinBase);
  return config;
};
assert.throws(
  () => requireBases({ basinBase: "http://127.0.0.1:1" }),
  /both local/,
);
assert.throws(
  () => requireBases({ accountBase: "http://127.0.0.1:1" }),
  /both local/,
);
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  let request = new Request(input, init);
  for (let count = 0; count < 6; count++) {
    validTarget(request.url);
    const response = await originalFetch(request, { redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    if (!location) return response;
    const next = validTarget(new URL(location, request.url).href);
    await response.body?.cancel();
    request = new Request(next, { method: "GET", signal: request.signal });
  }
  throw new Error("too many test redirects");
};
// Exercise redirect rejection against a test-owned server, never an external host.
const redirect = createServer((_req, res) =>
  res.writeHead(302, { location: "http://198.51.100.1/blocked" }).end(),
);
redirect.listen(0, "127.0.0.1");
await once(redirect, "listening");
try {
  await assert.rejects(
    fetch(`http://127.0.0.1:${redirect.address().port}/`),
    /non-loopback/,
  );
} finally {
  redirect.closeAllConnections();
  await new Promise((resolve) => redirect.close(resolve));
}
console.log(
  "isolation: loopback namespace, missing-base checks and redirect rejection passed",
);

const cfl = resolve(process.env.CFL_SOURCE ?? "../codex-for-love");
const load = (path) => import(pathToFileURL(join(cfl, "apps/partner", path)));
const [
  { fixture, eventually },
  { createCodexChatBackend },
  { startChatSyncFeed },
  { transientProgress },
  { openChatSyncWriter },
  { readChatSyncRecent, chatSyncStoreId },
  { createWebServer },
  { voiceMessageId },
  { replySegmentPublished },
] = await Promise.all([
  load("tests/fixture.ts"),
  load("runtime/chat.ts"),
  load("runtime/chat-sync-feed.ts"),
  load("tests/chat-sync-progress-fixture.ts"),
  load("runtime/chat-sync-writer.ts"),
  load("runtime/chat-sync-recent.ts"),
  load("runtime/server.ts"),
  load("runtime/conversation-media.ts"),
  load("runtime/chat-events.ts"),
]);
const root = await mkdtemp(join(tmpdir(), "lamplit-cfl-web-"));
let f;
const recordsByStore = new Map(),
  streams = new Set();
const recordsFor = (id) => {
  if (!recordsByStore.has(id)) recordsByStore.set(id, []);
  return recordsByStore.get(id);
};
let syncOffline = false,
  authState = "signed_in",
  authUnavailable = false,
  firstRecentUnavailable = true,
  recentFailures = 0,
  authFailures = 0,
  storeId,
  session,
  generation;
const s2 = createServer(async (req, res) => {
  const u = new URL(req.url ?? "/", "http://fixture");
  if (syncOffline) {
    res.writeHead(503).end();
    return;
  }
  const match = u.pathname.match(/\/streams\/([^/]+)\/records(?:\/tail)?$/);
  const records = match ? recordsFor(decodeURIComponent(match[1])) : [];
  if (
    req.method === "POST" &&
    (u.pathname.endsWith("/basins") || u.pathname.endsWith("/streams"))
  ) {
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
    return;
  }
  if (u.pathname.endsWith("/tail")) {
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ tail: { seq_num: records.length, timestamp: 1 } }));
    return;
  }
  if (u.pathname.endsWith("/records") && req.method === "POST") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body.match_seq_num !== records.length) {
      res.writeHead(412).end();
      return;
    }
    const first = records.length;
    for (const item of body.records)
      records.push({ ...item, seq_num: records.length, timestamp: 1 });
    for (const client of streams)
      if (client.id === decodeURIComponent(match[1]))
        send(client.res, first, records);
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
    return;
  }
  if (u.pathname.endsWith("/records") && req.method === "GET") {
    const start = Number(u.searchParams.get("seq_num") ?? 0);
    if (req.headers.accept?.includes("text/event-stream")) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
      });
      res.flushHeaders();
      send(res, start, records);
      if (u.searchParams.get("wait") === "0") res.end("data: [DONE]\n\n");
      else {
        const client = { res, id: decodeURIComponent(match[1]) };
        streams.add(client);
        res.on("close", () => streams.delete(client));
      }
    } else {
      const count = Number(u.searchParams.get("count") ?? 100);
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ records: records.slice(start, start + count) }));
    }
    return;
  }
  res.writeHead(404).end();
});
function send(res, start, records) {
  const part = records.slice(start);
  if (part.length)
    res.write(
      `event: batch\ndata: ${JSON.stringify({ records: part, tail: { seq_num: records.length, timestamp: 1 } })}\n\n`,
    );
}
let partner, writer, currentWriter, secondWriter, feed, app, context, config;
let redirectContext,
  redirectTarget,
  redirectEnabled = false,
  redirectHits = 0;
const syncRedirects = [];
let releaseActive = () => {};
const failures = [],
  frames = [],
  received = [],
  errors = [],
  mediaResponses = [];
try {
  f = await fixture();
  assert.equal(
    await realpath(f.config.codex.command),
    await realpath(join(cfl, "apps/partner/tests/fake-app-server-entry.mjs")),
  );
  f.appServer.env.FAKE_STREAM_FIXTURE = "true";
  f.appServer.env.FAKE_TIMELINE_USER_START = "true";
  s2.listen(0, "127.0.0.1");
  await once(s2, "listening");
  const localS2 = `http://127.0.0.1:${s2.address().port}/v1`;
  config = requireBases({
    basin: "fixture",
    token: "synthetic",
    accountBase: localS2,
    basinBase: localS2,
    lite: true,
  });
  partner = await f.createPartner();
  const pcm = 8000 * 2;
  const wav = Buffer.alloc(44 + pcm);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + pcm, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(pcm, 40);
  partner.audio = async () => wav;
  await partner.submit(crypto.randomUUID(), "synthetic active turn");
  await eventually(async () => !!(await f.nativeState()).streamingItem);
  const voice = (n) => ({
    type: "mcpToolCall",
    id: `voice-${n}`,
    server: "companion",
    tool: "send_voice",
    arguments: {},
    status: "completed",
    result: {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            kind: "voice",
            audioId: n.toString(16).padStart(64, "0"),
          }),
        },
      ],
    },
  });
  await f.streamCommand({
    action: "timeline",
    entries: Array.from({ length: 35 }, (_, n) => [
      {
        method: "item/started",
        item: { ...voice(n), status: "inProgress", result: null },
      },
      { method: "item/completed", item: voice(n) },
    ]).flat(),
  });
  await eventually(
    async () =>
      (await partner.snapshot()).results.some(
        (result) => result.voices.length === 35,
      ),
    20000,
  );
  const turn = (await f.nativeState()).active;
  const ids = Array.from({ length: 35 }, (_, n) =>
    voiceMessageId(
      `turn:${turn}`,
      `voice-${n}`,
      n.toString(16).padStart(64, "0"),
    ),
  );
  const backend = createCodexChatBackend(partner);
  session = partner.historySession();
  const initial = await backend.historySync({
    kind: "start",
    sessionId: session,
  });
  assert.equal(initial.kind, "start");
  generation = initial.historyId;
  storeId = chatSyncStoreId(session, generation);
  writer = await openChatSyncWriter(config, storeId, join(root, "writer"));
  currentWriter = writer;
  let entered = false;
  const gate = new Promise((resolve) => {
    releaseActive = resolve;
  });
  const original = partner.historyItemPage.bind(partner);
  partner.historyItemPage = async (...args) => {
    if (args[2] === "desc" && !entered) {
      entered = true;
      await gate;
    }
    return original(...args);
  };
  feed = await startChatSyncFeed(
    backend,
    writer,
    session,
    generation,
    (reason) => failures.push(reason),
    transientProgress(generation),
  );
  const rows = () =>
    writer.store
      .query({
        query:
          "SELECT messageId,renderJson FROM chat_rows WHERE sessionId=? ORDER BY orderKey,segmentIndex",
        bindValues: [session],
      })
      .filter((row) => JSON.parse(row.renderJson).voice);
  try {
    await eventually(
      async () =>
        entered && rows().length === 30 && recordsFor(storeId).length >= 30,
      10000,
    );
  } catch (error) {
    console.log("fixture state", {
      entered,
      rows: rows().length,
      stores: [...recordsByStore].map(([key, value]) => [key, value.length]),
      failures,
    });
    throw error;
  }
  assert.deepEqual(
    rows().map((row) => row.messageId),
    ids.slice(5),
  );
  const auth = {
    authorize: (req) =>
      authState === "signed_in" && req.headers.cookie === "fixture=owner",
    status: (req) =>
      req.headers.cookie === "fixture=owner" ? authState : "signed_out",
    sameOrigin: () => true,
    close() {},
  };
  app = createWebServer(partner, resolve("apps/web/build"), {
    auth,
    chatSync: {
      config,
      storeId: () => storeId,
      recent: async () => {
        if (syncOffline || firstRecentUnavailable) {
          recentFailures++;
          return undefined;
        }
        return readChatSyncRecent(async () => ({
          sessionId: session,
          generation,
          writer: currentWriter,
          recentReady: feed.recentReady,
        }));
      },
    },
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  redirectTarget = createServer((_req, res) => {
    redirectHits++;
    res.writeHead(200).end();
  });
  redirectTarget.listen(0, "127.0.0.1");
  await once(redirectTarget, "listening");
  const requestHandler = app.server.listeners("request")[0];
  app.server.off("request", requestHandler);
  app.server.on("request", (req, res) => {
    if (
      redirectEnabled &&
      new URL(req.url, origin).pathname === "/api/chat/sync"
    ) {
      syncRedirects.push(req.method);
      res
        .writeHead(302, {
          location: `http://127.0.0.1:${redirectTarget.address().port}/redirect-target`,
        })
        .end();
      return;
    }
    if (authUnavailable && req.url === "/api/auth/status") {
      authFailures++;
      res.writeHead(503).end();
      return;
    }
    requestHandler.call(app.server, req, res);
  });
  // Exercise the built product worker, not the Node fixture's guarded fetch.
  // The two destinations are both loopback and browser routing permits them.
  firstRecentUnavailable = false;
  redirectEnabled = true;
  redirectContext = await chromium.launchPersistentContext(
    join(root, "redirect-profile"),
    {
      headless: true,
      executablePath: process.env.APP_ACCEPTANCE_BROWSER ?? "/usr/bin/chromium",
    },
  );
  await redirectContext.route("**/*", (route) => {
    try {
      validTarget(route.request().url());
      return route.continue();
    } catch {
      return route.abort("blockedbyclient");
    }
  });
  await redirectContext.addCookies([
    { name: "fixture", value: "owner", url: origin },
  ]);
  const redirectPage = await redirectContext.newPage();
  await redirectPage.goto(`${origin}/chat`);
  await expect
    .poll(
      () => syncRedirects.includes("GET") && syncRedirects.includes("HEAD"),
      { timeout: 30000 },
    )
    .toBe(true);
  await redirectPage.waitForTimeout(1000);
  assert.equal(
    redirectHits,
    0,
    "the product worker must not follow a sync redirect",
  );
  await redirectContext.close();
  redirectContext = undefined;
  redirectEnabled = false;
  firstRecentUnavailable = true;
  console.log(
    "product worker: GET and HEAD 302 responses never reached the second loopback endpoint",
  );
  context = await chromium.launchPersistentContext(join(root, "profile"), {
    headless: true,
    executablePath: process.env.APP_ACCEPTANCE_BROWSER ?? "/usr/bin/chromium",
    locale: "zh-CN",
    viewport: { width: 900, height: 800 },
  });
  await context.route("**/*", (route) => {
    try {
      validTarget(route.request().url());
      return route.continue();
    } catch {
      return route.abort("blockedbyclient");
    }
  });
  await context.addCookies([
    {
      name: "fixture",
      value: "owner",
      url: origin,
      expires: Math.floor(Date.now() / 1000) + 3600,
    },
  ]);
  let page = await context.newPage();
  const watch = (p) => {
    p.on("response", (r) => {
      const path = new URL(r.url()).pathname;
      if (path.startsWith("/api/audio/"))
        mediaResponses.push({ path, status: r.status() });
    });
    p.on("pageerror", (e) => errors.push(String(e)));
    p.on(
      "websocket",
      (ws) => (
        ws.on("framesent", ({ payload }) => {
          try {
            frames.push(JSON.parse(String(payload)));
          } catch {}
        }),
        ws.on("framereceived", ({ payload }) => {
          try {
            received.push(JSON.parse(String(payload)));
          } catch {}
        })
      ),
    );
  };
  watch(page);
  await page.goto(`${origin}/chat`);
  const input = page.locator("#companion-textarea");
  const waiting = page
    .getByRole("status")
    .filter({ hasText: /等待聊天记录同步|Waiting for chat history to sync/ });
  await expect.poll(() => recentFailures).toBeGreaterThan(0);
  await expect(waiting).toBeVisible();
  await expect(input).toBeEnabled();
  await expect(page.getByRole("log").getByRole("heading")).toHaveCount(0);
  firstRecentUnavailable = false;
  const voiceRow = (id) => page.getByTestId(`voice-${id}:voice:`);
  await expect(voiceRow(ids[34])).toBeVisible({ timeout: 30000 });
  await expect(waiting).toHaveCount(0);
  await expect(voiceRow(ids[5])).toBeAttached({ timeout: 30000 });
  await expect(voiceRow(ids[4])).toHaveCount(0);
  const audioPath = `/api/audio/${(34).toString(16).padStart(64, "0")}.mp3`;
  await voiceRow(ids[34])
    .getByRole("button", { name: /播放语音|Play voice/ })
    .click();
  await expect
    .poll(
      () =>
        mediaResponses.some(
          (r) => r.path === audioPath && [200, 206].includes(r.status),
        ),
      { timeout: 10000 },
    )
    .toBe(true);
  console.log(
    "fresh page: 30 recent voices visible while active backfill held; synthetic media loaded through CFL",
  );
  await expect(input).toBeEnabled({ timeout: 30000 });
  await input.fill("synthetic one send");
  await input.press("Enter");
  await expect
    .poll(
      () => frames.filter((frame) => frame.call?.member === "submit").length,
      { timeout: 10000 },
    )
    .toBe(1);
  const submitFrame = frames.find((frame) => frame.call?.member === "submit");
  await expect
    .poll(() => received.some((frame) => frame.id === submitFrame.id), {
      timeout: 10000,
    })
    .toBe(true);
  await expect(
    page.getByText("synthetic one send", { exact: true }),
  ).toBeVisible();
  assert.equal(
    received.find((frame) => frame.id === submitFrame.id)?.type,
    "error",
  );
  const sentOperation = submitFrame.call.args[0].operationId;
  console.log(
    "one synthetic send has an initially unknown result while backfill is held",
  );
  releaseActive();
  await eventually(
    async () =>
      (rows().length === 35 && recordsFor(storeId).length >= 35) ||
      failures.length > 0,
    30000,
  );
  assert.deepEqual(failures, []);
  assert.deepEqual(
    rows().map((row) => row.messageId),
    ids,
  );
  await expect
    .poll(
      () =>
        received.some(
          (frame) =>
            frame.type === "deliveryResult" &&
            frame.receipt?.operationId === sentOperation &&
            frame.receipt?.state === "submitted",
        ),
      { timeout: 30000 },
    )
    .toBe(true);
  assert.equal(
    frames.filter((frame) => frame.call?.member === "submit").length,
    1,
  );
  console.log("same operation later confirmed submitted; no replay");
  await expect
    .poll(
      async () =>
        page.evaluate(() => localStorage.getItem("lamplit.cfl.chatScope.v1")),
      { timeout: 30000 },
    )
    .toContain('"ready":true');
  const older = page.getByRole("button", {
    name: /查看更早的消息|View earlier messages/,
  });
  await expect(older).toBeVisible({ timeout: 30000 });
  // The local DB can still be pulling older rows after the preview is covered.
  await expect
    .poll(
      async () => {
        await older.click();
        return page.getByTestId(`voice-${ids[0]}:voice:`).count();
      },
      { timeout: 30000, intervals: [500] },
    )
    .toBe(1);
  const rendered = await page
    .locator('[data-testid^="voice-voice:"]')
    .evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute("data-testid").slice(6, -7)),
    );
  assert.deepEqual(rendered, ids);
  assert.equal(
    frames.filter((frame) => frame.call?.member === "historySync").length,
    0,
  );
  console.log(
    "local rows: 35 voices ordered and identified; Chord history calls 0",
  );
  const stop = page.getByTestId("companion-stop");
  await expect(stop).toBeVisible();
  await stop.click();
  await expect
    .poll(
      () => frames.filter((frame) => frame.call?.member === "stop").length,
      { timeout: 10000 },
    )
    .toBe(1);
  await expect
    .poll(
      () =>
        received.some(
          (frame) =>
            frame.id ===
            frames.find((frame) => frame.call?.member === "stop")?.id,
        ),
      { timeout: 10000 },
    )
    .toBe(true);
  assert.equal(
    received.find(
      (frame) =>
        frame.id === frames.find((frame) => frame.call?.member === "stop")?.id,
    )?.result?.stopped,
    true,
  );
  assert.equal(
    frames.filter((frame) => frame.call?.member === "submit").length,
    1,
  );
  // While already signed in, transient auth and sync failures retain the view.
  const previousRecentFailures = recentFailures;
  syncOffline = true;
  authUnavailable = true;
  for (const client of streams) client.res.destroy();
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  await expect.poll(() => authFailures, { timeout: 20000 }).toBeGreaterThan(0);
  await expect
    .poll(() => recentFailures, { timeout: 25000 })
    .toBeGreaterThan(previousRecentFailures);
  await expect(voiceRow(ids[34])).toBeAttached();
  assert.notEqual(
    await page.evaluate(() => localStorage.getItem("lamplit.cfl.chatScope.v1")),
    null,
  );
  syncOffline = false;
  authUnavailable = false;
  // A reload while authenticated must read the same persisted replica.
  await page.reload();
  await expect(voiceRow(ids[34])).toBeVisible({ timeout: 30000 });
  await expect(
    page.getByRole("button", { name: /查看更早的消息|View earlier messages/ }),
  ).toBeVisible({ timeout: 30000 });
  await page
    .getByRole("button", { name: /查看更早的消息|View earlier messages/ })
    .click();
  await expect(voiceRow(ids[0])).toBeAttached({ timeout: 30000 });
  // Close the complete browser, then reopen its test-owned profile while
  // /recent and S2 are unavailable but the authenticated CFL host remains up.
  await context.close();
  context = undefined;
  syncOffline = true;
  for (const client of streams) client.res.destroy();
  context = await chromium.launchPersistentContext(join(root, "profile"), {
    headless: true,
    executablePath: process.env.APP_ACCEPTANCE_BROWSER ?? "/usr/bin/chromium",
    locale: "zh-CN",
    viewport: { width: 900, height: 800 },
  });
  await context.route("**/*", (route) => {
    try {
      validTarget(route.request().url());
      return route.continue();
    } catch {
      return route.abort("blockedbyclient");
    }
  });
  page = await context.newPage();
  watch(page);
  await page.goto(`${origin}/chat`);
  await expect(voiceRow(ids[34])).toBeVisible({ timeout: 30000 });
  await expect(
    page.getByRole("button", { name: /查看更早的消息|View earlier messages/ }),
  ).toBeVisible({ timeout: 30000 });
  await page
    .getByRole("button", { name: /查看更早的消息|View earlier messages/ })
    .click();
  await expect(voiceRow(ids[0])).toBeAttached({ timeout: 30000 });
  assert.equal(
    frames.filter((frame) => frame.call?.member === "historySync").length,
    0,
  );
  assert.equal(
    frames.filter((frame) => frame.call?.member === "submit").length,
    1,
  );
  console.log(
    "reload and complete-browser reopen: saved replica readable on temporary sync 503; no re-send",
  );
  // A new generation uses a different SQLite writer and physical S2 stream.
  syncOffline = false;
  generation = "second-generation";
  storeId = chatSyncStoreId(session, generation);
  secondWriter = await openChatSyncWriter(
    config,
    storeId,
    join(root, "writer-next"),
  );
  const common = {
    sessionId: session,
    messageId: "new-generation-reply",
    orderKey: "a0",
    createdAt: Date.now(),
    turnId: null,
    operationId: null,
    render: {},
  };
  const image = {
    attachmentId: "fixture-photo",
    name: "fixture.png",
    mediaType: "image/png",
    availability: "missing",
  };
  secondWriter.store.commit(
    replySegmentPublished({
      ...common,
      render: { images: [image] },
      segmentIndex: 0,
      text: "fixture segment one",
    }),
    replySegmentPublished({
      ...common,
      segmentIndex: 1,
      text: "fixture segment two",
    }),
  );
  await eventually(async () => recordsFor(storeId).length === 2, 30000);
  currentWriter = secondWriter;
  await expect(
    page.getByText("fixture segment one", { exact: true }),
  ).toBeVisible({ timeout: 30000 });
  await expect(
    page.getByText("fixture segment two", { exact: true }),
  ).toBeVisible({ timeout: 30000 });
  await expect(
    page.getByTestId("image-new-generation-reply:fixture-photo"),
  ).toHaveCount(1);
  await expect(voiceRow(ids[34])).toHaveCount(0);
  assert.equal(
    frames.filter((frame) => frame.call?.member === "historySync").length,
    0,
  );
  authState = "signed_out";
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(
    page.getByRole("button", {
      name: /Sign in with a passkey|使用 Passkey 登录/,
    }),
  ).toBeVisible();
  await expect(
    page.getByText("fixture segment one", { exact: true }),
  ).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() => localStorage.getItem("lamplit.cfl.chatScope.v1")),
    )
    .toBe(null);
  assert.equal(
    (await context.request.get(`${origin}${audioPath}`)).status(),
    401,
  );
  assert.deepEqual(errors, []);
  console.log(
    "new generation removes old rows; segments retain identity; signed out clears view and pointer",
  );
} finally {
  releaseActive();
  await redirectContext?.close();
  await context?.close();
  await feed?.close();
  await secondWriter?.close();
  await writer?.close();
  await app?.close();
  await f?.close();
  s2.closeAllConnections();
  if (s2.listening) await new Promise((resolve) => s2.close(resolve));
  redirectTarget?.closeAllConnections();
  if (redirectTarget?.listening)
    await new Promise((resolve) => redirectTarget.close(resolve));
  await rm(root, { recursive: true, force: true });
}
