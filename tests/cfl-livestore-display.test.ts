import { expect, test } from "bun:test";
import type { ChatView } from "../packages/contracts/src/index.ts";
import { LocalChatDisplay } from "../apps/web/src/lib/cfl-livestore/display";
import type {
  LocalTimeline,
  StoredChatRow,
} from "../apps/web/src/lib/cfl-livestore/timeline";
import { fixtureBackend } from "./fixture";

const row = (segmentIndex: number, text: string): StoredChatRow => ({
  sessionId: "fixture-session",
  messageId: "reply",
  turnId: "turn",
  orderKey: "a",
  createdAt: 2,
  operationId: null,
  role: "agent",
  segmentIndex,
  text,
  renderJson: "{}",
});
const timeline: LocalTimeline = {
  sessionId: "fixture-session",
  scope: { generation: "g", storeId: "store" },
  rows: [row(1, "two")],
  hasOlder: true,
  previewCovered: true,
  scopeConfirmed: true,
};

test("a live segment keeps its key when the replica catches up, including on a partial local page", async () => {
  const display = new LocalChatDisplay();
  const base = await fixtureBackend().backend.read();
  const view: ChatView = {
    ...base,
    activeTurnId: "turn",
    streamingReply: {
      id: "reply",
      turnId: "turn",
      text: "onetwothree",
      ends: [3, 6, 11],
      createdAt: 2,
    },
  };
  const live = display.messages(timeline, view);
  expect(live.map((m) => m.text)).toEqual(["two", "three"]);
  expect(live.map((m) => m.id)).toEqual(["reply", "reply"]);
  const caughtUp = display.messages(
    { ...timeline, rows: [...timeline.rows, row(2, "three")] },
    view,
  );
  expect(caughtUp.map((m) => m.rowKey)).toEqual(live.map((m) => m.rowKey));
  expect(new Set(live.map((m) => m.rowKey)).size).toBe(2);
  expect(display.messages(undefined, view)).toEqual([]);
  expect(
    display
      .messages({ ...timeline, scopeConfirmed: false }, view)
      .map((m) => m.text),
  ).toEqual(["two"]);
  expect(
    display
      .messages(timeline, { ...view, sessionId: "other" })
      .map((m) => m.text),
  ).toEqual(["two"]);
});

test("completed ranges stay visible during replica lag, then hand off without duplicates", async () => {
  const display = new LocalChatDisplay();
  const base = await fixtureBackend().backend.read();
  const reply = {
    id: "reply",
    turnId: "turn",
    createdAt: 2,
    operationId: null,
    role: "agent" as const,
    text: "onetwo",
    ends: [3, 6],
  };
  const unrelated = { ...reply, id: "other", text: "other", ends: [5] };
  const held = { ...timeline, rows: [row(0, "one")] };
  const live = { ...base, activeTurnId: "turn", streamingReply: reply };
  const complete = {
    ...base,
    activeTurnId: null,
    messages: [unrelated, reply],
  };
  const shown = display.messages(held, live);
  const finished = display.messages(held, complete);
  expect(finished.map((m) => m.rowKey)).toEqual(shown.map((m) => m.rowKey));
  expect(finished.map((m) => m.text)).toEqual(["one", "two"]);
  expect(finished.every((m) => m.textState !== "streaming")).toBe(true);
  const evicted = { ...complete, messages: [unrelated] };
  expect(display.messages(held, evicted).map((m) => m.text)).toEqual([
    "one",
    "two",
  ]);
  const caughtUp = { ...held, rows: [row(0, "one"), row(1, "two")] };
  expect(display.messages(caughtUp, evicted).map((m) => m.rowKey)).toEqual(
    shown.map((m) => m.rowKey),
  );
  expect(display.messages({ ...held, rows: [] }, evicted)).toHaveLength(0);

  display.messages(held, live);
  display.messages(held, complete);
  const next = {
    ...held,
    scope: { generation: "g2", storeId: "next" },
    rows: [],
  };
  expect(display.messages(next, complete)).toHaveLength(0);
  display.messages(held, live);
  display.messages(held, complete);
  expect(display.messages(undefined, complete)).toHaveLength(0);
  expect(display.messages({ ...held, rows: [] }, complete)).toHaveLength(0);
});
