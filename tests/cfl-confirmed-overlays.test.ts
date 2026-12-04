import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStorePromise } from "@livestore/livestore";
import { makeAdapter } from "@livestore/adapter-node";
import {
  chatSchema,
  chatSource,
  replySegmentPublished,
} from "../apps/web/src/lib/cfl-livestore/chat-events.ts";
import { timelineStore } from "../apps/web/src/lib/cfl-livestore/store-query.ts";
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

async function confirmedOverlay(
  failAttach: boolean,
  failStorage?: "read" | "write",
  failReceiptSave = false,
  receiptRecord: "none" | "same-attempt" | "exact" = "none",
  outageCase?:
    | "retry"
    | "dispatch"
    | "retry-scope"
    | "retry-session"
    | "unknown"
    | "late-scope"
    | "late-lost",
) {
  const retryOutage =
    outageCase === "retry" ||
    outageCase === "retry-scope" ||
    outageCase === "retry-session";
  const fixture = fixtureBackend();
  let historyReads = 0,
    submissions = 0;
  let holdSubmit = false;
  let releaseSubmit: () => void = () => {};
  const heldSubmit = new Promise<void>((resolve) => {
    releaseSubmit = resolve;
  });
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
      if (holdSubmit) await heldSubmit;
      if (outageCase === "unknown") throw Error("fixture unknown admission");
      if (retryOutage && submissions === 1)
        return {
          operationId: args[0].operationId,
          attempt: 1,
          state: "failed" as const,
          messageId: null,
          turnId: null,
          error: "fixture failure",
        };
      const receipt = await fixture.backend.submit(...args);
      return retryOutage && submissions === 2
        ? { ...receipt, attempt: 2 }
        : receipt;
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
  const operation = "dc8a7f66-6849-4d14-9a9b-b69095d769bb";
  const index = 0;
  const late = "dc8a7f66-6849-4d14-9a9b-b69095d769bc";
  const wrongRole = "dc8a7f66-6849-4d14-9a9b-b69095d769bd";
  const wrongOp = "dc8a7f66-6849-4d14-9a9b-b69095d769be";
  const wrongSession = "dc8a7f66-6849-4d14-9a9b-b69095d769bf";
  const failed = "dc8a7f66-6849-4d14-9a9b-b69095d769c0";
  const draft = "dc8a7f66-6849-4d14-9a9b-b69095d769c1";
  const absent = "dc8a7f66-6849-4d14-9a9b-b69095d769c2";
  const higher = "dc8a7f66-6849-4d14-9a9b-b69095d769c4";
  const newer = "dc8a7f66-6849-4d14-9a9b-b69095d769c6";
  const segment = "dc8a7f66-6849-4d14-9a9b-b69095d769c5";
  const otherTab = "dc8a7f66-6849-4d14-9a9b-b69095d769c3";
  const entry = (operationId: string, state = "sent", dispatched = true) => ({
    deliveryVersion: 2,
    operationId,
    text: "fixture",
    createdAt: 1,
    state,
    attempt: 1,
    dispatched,
  });
  const rows = Array.from({ length: 35 }, (_, n) => ({
    id: JSON.stringify([
      "fixture-session",
      n === index ? operation : `m${n}`,
      -1,
    ]),
    sessionId: "fixture-session",
    messageId: n === index ? operation : `m${n}`,
    orderKey: String(n).padStart(4, "0"),
    segmentIndex: -1,
    createdAt: n,
    turnId: null,
    operationId: n === index ? operation : null,
    role: "user" as const,
    text: `voice ${n}`,
    renderJson: "{}",
  }));
  const directory = await mkdtemp(join(tmpdir(), "lamplit-confirmed-"));
  const open = () =>
    createStorePromise({
      storeId: "fixture",
      schema: chatSchema,
      disableDevtools: true,
      // Bun resolves separate LiveStore peer instances; they use the same 0.5.1 runtime contract.
      adapter: makeAdapter({
        clientId: "fixture",
        storage: { type: "fs", baseDirectory: directory },
      }) as unknown as Parameters<typeof createStorePromise>[0]["adapter"],
    });
  let store: Awaited<ReturnType<typeof open>> | undefined;
  let sourceOwnsStore = false;
  try {
    store = await open();
    for (const row of rows)
      store.commit(
        chatSource({
          sessionId: row.sessionId,
          messageId: row.messageId,
          orderKey: row.orderKey,
          createdAt: row.createdAt,
          turnId: row.turnId,
          operationId: row.operationId,
          role: row.role,
          text: row.text,
          render: {},
        }),
      );
    const extra = (
      messageId: string,
      orderKey: string,
      changes: Partial<Parameters<typeof chatSource>[0]> = {},
    ) =>
      chatSource({
        sessionId: "fixture-session",
        messageId,
        orderKey,
        createdAt: 1,
        turnId: null,
        operationId: messageId,
        role: "user",
        text: "fixture",
        render: {},
        ...changes,
      });
    store.commit(extra(wrongRole, "-01", { role: "agent" }));
    store.commit(extra(wrongOp, "-02", { operationId: operation }));
    store.commit(extra(wrongSession, "-03", { sessionId: "another-session" }));
    store.commit(extra(failed, "-04"));
    store.commit(extra(draft, "-05"));
    store.commit(extra(higher, "-07"));
    store.commit(
      replySegmentPublished({
        sessionId: "fixture-session",
        messageId: segment,
        operationId: segment,
        orderKey: "-08",
        createdAt: 1,
        turnId: null,
        text: "fixture",
        render: {},
        segmentIndex: 0,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    await store.shutdownPromise();
    store = await open();
    let closedStore!: () => void;
    let closed = new Promise<void>((resolve) => {
      closedStore = resolve;
    });
    let opens = 0,
      watchAttempts = 0,
      allowAttach = !failAttach,
      storageArmed = false,
      storageFailed = false;
    const errors: string[] = [];
    let heldConfirmation: (() => void) | undefined;
    let targetOperation = operation;
    let delayScope = false;
    let releaseScope: () => void = () => {};
    const scopeReady = new Promise<void>((resolve) => {
      releaseScope = resolve;
    });
    let receiptOperation = "";
    let receiptSaveFailures = 0;
    let receiptConfirmations = 0;
    let outageArmed = false,
      outageFailures = 0;
    const makeSource = () =>
      new TimelineSource({
        async load() {
          return null;
        },
        async save() {},
        async clear() {},
        async recent() {
          if (delayScope) await scopeReady;
          return {
            sessionId: "fixture-session",
            generation: "g",
            storeId: "fixture",
            rows: rows.slice(-30),
            truncated: true,
          };
        },
        async open(scope) {
          opens++;
          const timeline = timelineStore(store!, scope);
          return {
            ...timeline,
            watchOperations(ids, confirmed) {
              watchAttempts++;
              if (!allowAttach) throw Error("fixture watch failure");
              return timeline.watchOperations(ids, (matches) => {
                if (receiptOperation && matches.includes(receiptOperation))
                  receiptConfirmations++;
                if (
                  failStorage &&
                  !storageFailed &&
                  matches.includes(targetOperation)
                ) {
                  heldConfirmation = () => {
                    storageArmed = true;
                    confirmed(matches);
                  };
                } else confirmed(matches);
              });
            },
            async close() {
              try {
                await timeline.close();
              } finally {
                closedStore();
              }
            },
          };
        },
      });
    const journalKey = "lamplit.pending:fixture-session";
    const saved = new Map<string, string>([
      [
        journalKey,
        JSON.stringify([
          { ...entry(operation), text: `voice ${index}`, createdAt: index },
          entry(late, "sending"),
          entry(wrongRole),
          entry(wrongOp),
          entry(wrongSession),
          entry(failed, "failed"),
          entry(draft, "failed", false),
          entry(absent, "sending"),
          { ...entry(higher, "sending"), retryAfter: 1 },
          entry(segment),
          entry(newer, "sending"),
        ]),
      ],
    ]);

    const source = makeSource();
    const storage = {
      getItem: (key: string) => {
        if (storageArmed && failStorage === "read") {
          storageArmed = false;
          storageFailed = true;
          throw Error("fixture read failure");
        }
        return saved.get(key) ?? null;
      },
      setItem: (key: string, value: string) => {
        if (
          outageArmed &&
          outageCase &&
          JSON.parse(value).some(
            (item: {
              text: string;
              state: string;
              dispatched: boolean;
              attempt?: number;
            }) =>
              item.text === "in flight" &&
              (((outageCase === "dispatch" ||
                outageCase === "unknown" ||
                outageCase === "late-scope" ||
                outageCase === "late-lost") &&
                item.state === "sending" &&
                item.dispatched === true) ||
                (item.state === "sent" &&
                  (!retryOutage || item.attempt === 2))),
          )
        ) {
          outageFailures++;
          throw Error("fixture outage");
        }
        if (
          failReceiptSave &&
          receiptOperation &&
          !receiptSaveFailures &&
          JSON.parse(value).some(
            (item: { operationId: string; state: string }) =>
              item.operationId === receiptOperation && item.state === "sent",
          )
        ) {
          receiptSaveFailures++;
          throw Error("fixture receipt save failure");
        }
        if (storageArmed && failStorage === "write") {
          storageArmed = false;
          storageFailed = true;
          throw Error("fixture write failure");
        }
        saved.set(key, value);
      },
    };
    let controller!: ChatController;
    controller = new ChatController(
      () => {
        if (controller?.error) errors.push(controller.error);
      },
      storage,
      undefined,
      source,
    );
    try {
      controller.start();
      sourceOwnsStore = true;
      await eventually(
        () =>
          controller.connected &&
          controller.localTimelineDurable &&
          controller.localTimeline?.previewCovered === true,
      );
      expect(
        controller.localTimeline?.rows.map((row) => row.messageId),
      ).toEqual(rows.slice(-30).map((row) => row.messageId));
      if (failAttach) {
        await eventually(() => watchAttempts > 0);
        expect(
          controller.pending.some((p) => p.operationId === operation),
        ).toBe(true);
        expect(
          JSON.parse(saved.get(journalKey) ?? "[]").some(
            (p: { operationId: string }) => p.operationId === operation,
          ),
        ).toBe(true);
        await controller.loadOlder();
        await eventually(() =>
          controller.localTimeline?.rows.some(
            (row) => row.messageId === operation,
          ),
        );
        expect(opens).toBe(1);
        const previousAttempts = watchAttempts;
        allowAttach = true;
        await source.refresh();
        await eventually(() => watchAttempts > previousAttempts);
      }
      if (failStorage) {
        await eventually(() => !!heldConfirmation);
        await source.refresh();
        heldConfirmation!();
        expect(storageFailed).toBe(true);
        const expected =
          failStorage === "read"
            ? "无法读取上次发送状态，请先检查聊天记录。"
            : "无法保存发送状态，请保持此页面打开。";
        expect(errors).toContain(expected);
        expect(
          controller.pending.some((p) => p.operationId === operation),
        ).toBe(true);
        expect(
          JSON.parse(saved.get(journalKey) ?? "[]").some(
            (p: { operationId: string }) => p.operationId === operation,
          ),
        ).toBe(true);
        const currentJournal = JSON.parse(saved.get(journalKey) ?? "[]");
        saved.set(
          journalKey,
          JSON.stringify([
            ...currentJournal.map((item: { operationId: string }) =>
              item.operationId === newer
                ? { ...item, attempt: 2, retryAfter: 1 }
                : item,
            ),
            entry(otherTab),
          ]),
        );
        const previousAttempts = watchAttempts;
        await controller.loadOlder();
        expect(watchAttempts).toBe(previousAttempts);
        expect(
          controller.pending.some((p) => p.operationId === operation),
        ).toBe(true);
        await source.refresh();
        await eventually(() => watchAttempts > previousAttempts);
      }
      await eventually(
        () => !controller.pending.some((p) => p.operationId === operation),
      );
      if (failAttach) {
        expect(watchAttempts).toBeGreaterThan(1);
        expect(opens).toBe(1);
        expect(
          controller.localTimeline?.rows.some(
            (row) => row.messageId === operation,
          ),
        ).toBe(true);
      }
      expect(controller.pending.map((p) => p.operationId)).toEqual([
        late,
        wrongRole,
        wrongOp,
        wrongSession,
        failed,
        draft,
        absent,
        higher,
        segment,
        newer,
      ]);
      const journal = JSON.parse(saved.get(journalKey) ?? "[]");
      saved.set(
        journalKey,
        JSON.stringify([
          ...journal.map((item: { operationId: string }) =>
            item.operationId === newer
              ? { ...item, attempt: 2, retryAfter: 1 }
              : item,
          ),
          ...(failStorage ? [] : [entry(otherTab)]),
        ]),
      );
      store.commit(extra(late, "-06"));
      store.commit(extra(newer, "-10"));
      await eventually(
        () => !controller.pending.some((p) => p.operationId === late),
      );
      expect(
        JSON.parse(saved.get(journalKey) ?? "[]").map(
          (p: { operationId: string }) => p.operationId,
        ),
      ).toEqual([
        wrongRole,
        wrongOp,
        wrongSession,
        failed,
        draft,
        absent,
        higher,
        segment,
        newer,
        otherTab,
      ]);
      expect(controller.pending.some((p) => p.operationId === newer)).toBe(
        true,
      );
      expect(submissions).toBe(0);
      expect(historyReads).toBe(0);
      controller.close();
      await closed;
      store = await open();
      closed = new Promise<void>((resolve) => {
        closedStore = resolve;
      });
      delayScope = outageCase === "late-scope" || outageCase === "late-lost";
      const opensBeforeReopen = opens;
      const reopenedSource = makeSource();
      let publishTimeline!: Parameters<TimelineSource["start"]>[0];
      const startReopened = reopenedSource.start.bind(reopenedSource);
      reopenedSource.start = (emit, denied, confirmed) => {
        publishTimeline = emit;
        startReopened(emit, denied, confirmed);
      };
      const reopened = new ChatController(
        () => {},
        storage,
        undefined,
        reopenedSource,
      );
      try {
        reopened.start();
        await eventually(
          () =>
            reopened.connected &&
            (outageCase === "late-scope" ||
              outageCase === "late-lost" ||
              reopened.localTimelineDurable),
        );
        expect(reopened.pending.map((p) => p.operationId)).not.toContain(
          operation,
        );
        expect(reopened.pending.map((p) => p.operationId)).not.toContain(late);
        expect(reopened.pending.map((p) => p.operationId)).toContain(otherTab);
        expect(
          reopened.pending.find((p) => p.operationId === newer)?.attempt,
        ).toBe(2);
        expect(submissions).toBe(0);
        holdSubmit = true;
        outageArmed = !!outageCase;
        let released = 0;
        const sending = reopened.send("in flight", () => {
          released++;
        });
        await eventually(() => submissions === 1);
        const inFlight = reopened.pending.find((p) => p.text === "in flight")!;
        if (failStorage === "write") {
          targetOperation = inFlight.operationId;
          storageFailed = false;
          heldConfirmation = undefined;
        }
        if (!failReceiptSave && !outageCase) {
          store.commit(
            extra(inFlight.operationId, "-09", { text: "in flight" }),
          );
          await eventually(
            () =>
              store!.query<{ id: string }[]>({
                query: "SELECT id FROM chat_rows WHERE id = ?",
                bindValues: [
                  JSON.stringify(["fixture-session", inFlight.operationId, -1]),
                ],
              }).length === 1,
          );
        } else {
          receiptOperation = inFlight.operationId;
          const beforeSubmit = JSON.parse(saved.get(journalKey) ?? "[]").find(
            (item: { operationId: string }) =>
              item.operationId === receiptOperation,
          );
          expect(beforeSubmit).toMatchObject({
            state: "sending",
            dispatched:
              outageCase === "dispatch" ||
              outageCase === "unknown" ||
              outageCase === "late-scope" ||
              outageCase === "late-lost"
                ? false
                : true,
            text: "in flight",
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(
          reopened.pending.some((p) => p.operationId === inFlight.operationId),
        ).toBe(true);
        releaseSubmit();
        await sending;
        if (outageCase) {
          if (retryOutage) {
            expect(
              reopened.pending.find((p) => p.operationId === receiptOperation),
            ).toMatchObject({ state: "failed", attempt: 1 });
            await reopened.retryFailed(receiptOperation);
            expect(submissions).toBe(2);
            expect(outageFailures).toBe(1);
            expect(
              JSON.parse(saved.get(journalKey) ?? "[]").find(
                (item: { operationId: string }) =>
                  item.operationId === receiptOperation,
              ),
            ).toMatchObject({ state: "sending", attempt: 1, retryAfter: 1 });
            expect(
              reopened.pending.find((p) => p.operationId === receiptOperation),
            ).toMatchObject({ state: "sent", attempt: 2 });
          } else {
            expect(submissions).toBe(1);
            expect(outageFailures).toBe(2);
            expect(
              JSON.parse(saved.get(journalKey) ?? "[]").find(
                (item: { operationId: string }) =>
                  item.operationId === receiptOperation,
              ),
            ).toMatchObject({ state: "sending", dispatched: false });
            expect(
              reopened.pending.find((p) => p.operationId === receiptOperation),
            ).toMatchObject(
              outageCase === "unknown"
                ? { state: "sending" }
                : { state: "sent", attempt: 1 },
            );
          }
          outageArmed = false;
          if (outageCase === "late-scope" || outageCase === "late-lost") {
            expect(reopened.localTimelineDurable).toBe(false);
            if (outageCase === "late-lost")
              publishTimeline(
                {
                  sessionId: "fixture-session",
                  scope: null,
                  rows: [],
                  hasOlder: true,
                  previewCovered: false,
                  scopeConfirmed: false,
                },
                false,
              );
            delayScope = false;
            releaseScope();
            await eventually(
              () =>
                reopened.localTimelineDurable &&
                reopened.localTimeline?.scopeConfirmed,
            );
          }
          const ownJournal = JSON.parse(saved.get(journalKey) ?? "[]");
          const snapshot = ownJournal.find(
            (item: { operationId: string }) =>
              item.operationId === receiptOperation,
          );
          const foreign = entry(
            "dc8a7f66-6849-4d14-9a9b-b69095d769ca",
            "sending",
          );
          const setSnapshot = (item: unknown) =>
            saved.set(
              journalKey,
              JSON.stringify([
                ...ownJournal.map((value: { operationId: string }) =>
                  value.operationId === receiptOperation ? item : value,
                ),
                foreign,
              ]),
            );
          const changes = [
            { text: "a different message" },
            { retryAfter: 2 },
            { attempt: 3 },
            { state: "failed" },
            {
              images: [
                {
                  attachmentId: "image-other",
                  name: "other.png",
                  mediaType: "image/png",
                  availability: "available",
                },
              ],
            },
          ];
          for (const [index, change] of changes.entries()) {
            const changed = { ...snapshot, ...change };
            setSnapshot(changed);
            const prior = receiptConfirmations;
            if (!index)
              store.commit(
                extra(receiptOperation, "-09", { text: "in flight" }),
              );
            else {
              reopenedSource.setPending(null, []);
              reopenedSource.setPending("fixture-session", [receiptOperation]);
            }
            await eventually(() => receiptConfirmations > prior);
            expect(
              reopened.pending.some((p) => p.operationId === receiptOperation),
            ).toBe(true);
            expect(
              JSON.parse(saved.get(journalKey) ?? "[]").find(
                (item: { operationId: string }) =>
                  item.operationId === receiptOperation,
              ),
            ).toEqual(changed);
            expect(released).toBe(0);
          }
          if (outageCase === "retry-scope" || outageCase === "retry-session") {
            const original = reopened.localTimeline!;
            publishTimeline(
              outageCase === "retry-session"
                ? { ...original, sessionId: "other-session" }
                : {
                    ...original,
                    scope: {
                      ...original.scope!,
                      generation: "other-generation",
                    },
                  },
              true,
            );
            publishTimeline(original, true);
          }
          setSnapshot(snapshot);
          const prior = receiptConfirmations;
          reopenedSource.setPending(null, []);
          reopenedSource.setPending("fixture-session", [receiptOperation]);
          if (
            outageCase === "retry-scope" ||
            outageCase === "retry-session" ||
            outageCase === "unknown" ||
            outageCase === "late-lost"
          ) {
            await eventually(() => receiptConfirmations > prior);
            expect(
              reopened.pending.some((p) => p.operationId === receiptOperation),
            ).toBe(true);
            expect(released).toBe(0);
          }
        }
        if (failReceiptSave) {
          expect(receiptSaveFailures).toBe(1);
          expect(
            reopened.pending.find((p) => p.operationId === receiptOperation),
          ).toMatchObject({ state: "sent", attempt: 1 });
          expect(
            JSON.parse(saved.get(journalKey) ?? "[]").find(
              (item: { operationId: string }) =>
                item.operationId === receiptOperation,
            ),
          ).toMatchObject({ state: "sending", dispatched: true });
          const current = JSON.parse(saved.get(journalKey) ?? "[]");
          const stale = {
            ...current.find(
              (item: { operationId: string }) =>
                item.operationId === receiptOperation,
            ),
            ...(receiptRecord === "same-attempt" ? { attempt: 1 } : {}),
            ...(receiptRecord === "exact" ? { state: "sent", attempt: 1 } : {}),
          };
          const setRecord = (record: unknown) =>
            saved.set(
              journalKey,
              JSON.stringify(
                current.map((item: { operationId: string }) =>
                  item.operationId === receiptOperation ? record : item,
                ),
              ),
            );
          if (receiptRecord === "none") {
            const variants = [
              { attempt: 2 },
              { retryAfter: 1 },
              { state: "failed", attempt: 1 },
              { dispatched: false },
              { text: "different message" },
              {
                images: [
                  {
                    attachmentId: "image-1",
                    name: "different.png",
                    mediaType: "image/png",
                    availability: "available",
                  },
                ],
              },
              {
                files: [
                  {
                    attachmentId: "file-1",
                    name: "different.txt",
                    mediaType: "text/plain",
                    size: 1,
                    availability: "available",
                  },
                ],
              },
              { logicalId: "dc8a7f66-6849-4d14-9a9b-b69095d769cf" },
            ];
            for (const [index, variant] of variants.entries()) {
              const altered = { ...stale, ...variant };
              setRecord(altered);
              const prior = receiptConfirmations;
              if (!index)
                store.commit(
                  extra(receiptOperation, "-09", { text: "in flight" }),
                );
              else {
                reopenedSource.setPending(null, []);
                reopenedSource.setPending("fixture-session", [
                  receiptOperation,
                ]);
              }
              await eventually(() => receiptConfirmations > prior);
              expect(
                reopened.pending.some(
                  (p) => p.operationId === receiptOperation,
                ),
              ).toBe(true);
              expect(
                JSON.parse(saved.get(journalKey) ?? "[]").find(
                  (item: { operationId: string }) =>
                    item.operationId === receiptOperation,
                ),
              ).toEqual(altered);
              expect(released).toBe(0);
            }
            setRecord(stale);
            reopenedSource.setPending(null, []);
            reopenedSource.setPending("fixture-session", [receiptOperation]);
          } else {
            setRecord(stale);
            store.commit(extra(receiptOperation, "-09", { text: "in flight" }));
          }
        }
        if (failStorage === "write") {
          await eventually(() => !!heldConfirmation);
          await reopenedSource.refresh();
          heldConfirmation!();
          expect(storageFailed).toBe(true);
          expect(released).toBe(0);
          expect(
            reopened.pending.some(
              (p) => p.operationId === inFlight.operationId,
            ),
          ).toBe(true);
          await reopenedSource.refresh();
        }
        if (
          outageCase !== "retry-scope" &&
          outageCase !== "retry-session" &&
          outageCase !== "unknown" &&
          outageCase !== "late-lost"
        ) {
          await eventually(
            () =>
              !reopened.pending.some(
                (p) => p.operationId === inFlight.operationId,
              ),
          );
          expect(released).toBe(1);
        }
        if (outageCase) {
          expect(reopened.pending.some((p) => p.operationId === draft)).toBe(
            true,
          );
          expect(
            JSON.parse(saved.get(journalKey) ?? "[]").some(
              (item: { operationId: string }) =>
                item.operationId === "dc8a7f66-6849-4d14-9a9b-b69095d769ca",
            ),
          ).toBe(true);
        }
        expect(submissions).toBe(retryOutage ? 2 : 1);
        if (outageCase === "dispatch") {
          // Simulate another owner accepting the already stored draft after
          // this controller has rewritten its journal during an unrelated send.
          await fixture.backend.submit({ operationId: draft, text: "fixture" });
          await eventually(
            () =>
              reopened.pending.find((p) => p.operationId === draft)?.state ===
              "sent",
          );
          expect(
            reopened.pending.find((p) => p.operationId === draft)?.dispatched,
          ).toBe(false);
          expect(
            JSON.parse(saved.get(journalKey) ?? "[]").find(
              (item: { operationId: string }) => item.operationId === draft,
            )?.dispatched,
          ).toBe(false);
          expect(submissions).toBe(1);
        }
      } finally {
        releaseScope();
        releaseSubmit();
        reopened.close();
        if (opens === opensBeforeReopen) {
          await store?.shutdownPromise();
          closedStore();
        }
        await closed;
      }
      if (failReceiptSave || outageCase) {
        store = await open();
        closed = new Promise<void>((resolve) => {
          closedStore = resolve;
        });
        const finalController = new ChatController(
          () => {},
          storage,
          undefined,
          makeSource(),
        );
        try {
          finalController.start();
          await eventually(
            () =>
              finalController.connected && finalController.localTimelineDurable,
          );
          expect(
            finalController.pending.some(
              (p) => p.operationId === receiptOperation,
            ),
          ).toBe(
            outageCase === "retry-scope" ||
              outageCase === "retry-session" ||
              outageCase === "unknown" ||
              outageCase === "late-lost",
          );
          expect(submissions).toBe(retryOutage ? 2 : 1);
        } finally {
          finalController.close();
          await closed;
        }
      }
    } finally {
      controller.close();
      await closed;
    }
  } finally {
    if (!sourceOwnsStore) await store?.shutdownPromise();
    host.close();
    server.stop(true);
    await rm(directory, { recursive: true, force: true });
    if (previous) Object.defineProperty(globalThis, "location", previous);
    else Reflect.deleteProperty(globalThis, "location");
  }
}

test("confirmed overlay with a durable replica", () => confirmedOverlay(false));
test("a failed operation watch leaves durable history usable and retries on discovery", () =>
  confirmedOverlay(true));

test("temporary journal read failure retains and later retires the confirmed overlay", () =>
  confirmedOverlay(false, "read"));
test("temporary journal write failure retains and later retires the confirmed overlay", () =>
  confirmedOverlay(false, "write"));

test("receipt journal write failure reconciles a later durable row without replay", () =>
  confirmedOverlay(false, undefined, true));

test("receipt reconciliation accepts an equivalent stored sending record with the same attempt", () =>
  confirmedOverlay(false, undefined, true, "same-attempt"));
test("receipt reconciliation accepts a subsequently saved exact journal record", () =>
  confirmedOverlay(false, undefined, true, "exact"));

test("own explicit retry retires its saved prior-attempt journal after receipt save fails", () =>
  confirmedOverlay(false, undefined, false, "none", "retry"));
test("own pre-dispatch journal retires after both dispatch and receipt saves fail", () =>
  confirmedOverlay(false, undefined, false, "none", "dispatch"));

test("own retry evidence does not survive a LiveStore generation change", () =>
  confirmedOverlay(false, undefined, false, "none", "retry-scope"));

test("own unsent journal is not retired when admission has no receipt", () =>
  confirmedOverlay(false, undefined, false, "none", "unknown"));

test("own dispatched snapshot binds when the current replica is confirmed later", () =>
  confirmedOverlay(false, undefined, false, "none", "late-scope"));

test("own retry evidence does not survive a session scope change", () =>
  confirmedOverlay(false, undefined, false, "none", "retry-session"));

test("unbound own evidence is discarded if replica scope is lost", () =>
  confirmedOverlay(false, undefined, false, "none", "late-lost"));
