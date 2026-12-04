import test from "node:test";
import assert from "node:assert/strict";
import {
  TimelineSource,
  type SavedScope,
  type TimelineDependencies,
  type TimelineStore,
} from "../apps/web/src/lib/cfl-livestore/source";
import { StoreCoordinator } from "../apps/web/src/lib/cfl-livestore/store-coordinator";
import type { Recent, SyncRow } from "../apps/web/src/lib/cfl-livestore/recent";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const scope = (sessionId = "s", generation = "g"): SavedScope => ({
  sessionId,
  generation,
  storeId: `${sessionId}-${generation}`,
  ready: false,
});
const row = (n: number, sessionId = "s"): SyncRow => ({
  id: JSON.stringify([sessionId, `m${n}`, -1]),
  sessionId,
  messageId: `m${n}`,
  orderKey: String(n).padStart(6, "0"),
  segmentIndex: -1,
  createdAt: n,
  turnId: null,
  operationId: null,
  role: "user",
  text: String(n),
  renderJson: "{}",
});
function fixture() {
  const emissions: Array<{
    rows: readonly SyncRow[];
    sessionId: string;
    hasOlder: boolean;
    durable: boolean;
  }> = [];
  let data: SyncRow[] = [],
    update: ((rows: readonly SyncRow[]) => void) | undefined,
    limit = 0,
    closed = 0,
    cleared = 0,
    denied = 0;
  let saved: SavedScope | null = null;
  let resolveRecent!: (r: Recent) => void;
  const recent = new Promise<Recent>((resolve) => {
    resolveRecent = resolve;
  });
  const store: TimelineStore = {
    watch(n, cb) {
      limit = n;
      update = cb;
      cb([...data].reverse().slice(0, n + 1));
      return () => {
        if (update === cb) update = undefined;
      };
    },
    contains(rows) {
      return rows.every((r) =>
        data.some((v) => JSON.stringify(v) === JSON.stringify(r)),
      );
    },
    async close() {
      closed++;
    },
  };
  const deps: TimelineDependencies = {
    async load() {
      return saved;
    },
    async save(v) {
      saved = v;
    },
    async clear() {
      saved = null;
      cleared++;
    },
    recent: () => recent,
    async open() {
      return store;
    },
  };
  const source = new TimelineSource(deps);
  source.start(
    (v, durable) => {
      if (v) emissions.push({ ...v, rows: v.rows as SyncRow[], durable });
    },
    () => {
      denied++;
    },
  );
  return {
    source,
    deps,
    emissions,
    resolveRecent,
    set(rows: SyncRow[]) {
      data = rows;
      update?.([...data].reverse().slice(0, limit + 1));
    },
    saved: () => saved,
    closed: () => closed,
    cleared: () => cleared,
    denied: () => denied,
  };
}
test("recent preview remains until the same rows are materialized; older page queries are bounded", async () => {
  const h = fixture();
  const all = Array.from({ length: 35 }, (_, i) => row(i));
  h.resolveRecent({ ...scope(), rows: all.slice(-30), truncated: true });
  await tick();
  await tick();
  assert.deepEqual(h.emissions.at(-1)?.rows, all.slice(-30));
  assert.equal(h.emissions.at(-1)?.durable, false);
  h.set(all.slice(0, 10));
  assert.equal(h.emissions.at(-1)?.durable, false);
  h.set(all);
  assert.deepEqual(h.emissions.at(-1)?.rows, all.slice(-30));
  assert.equal(h.emissions.at(-1)?.durable, true);
  assert.equal(h.emissions.at(-1)?.hasOlder, true);
  await h.source.loadOlder();
  assert.deepEqual(h.emissions.at(-1)?.rows, all);
  assert.equal(h.emissions.at(-1)?.hasOlder, false);
  await tick();
  assert.equal(h.saved()?.ready, true);
  h.source.stop();
  await tick();
  assert.equal(h.closed(), 1);
});
test("switching session discards a late recent response and revocation clears saved scope", async () => {
  const h = fixture();
  h.source.sessionChanged("new");
  h.resolveRecent({ ...scope("s"), rows: [row(1)], truncated: false });
  await tick();
  await tick();
  assert.equal(h.emissions.at(-1)?.sessionId, "new");
  assert.equal(
    h.emissions.some((v) => v.rows.length),
    false,
  );
  const clearedBeforeRevoke = h.cleared();
  await h.source.revoke();
  assert.equal(h.cleared(), clearedBeforeRevoke + 1);
  assert.equal(h.denied(), 1);
});
test("a store that finishes opening after stop is closed and never publishes", async () => {
  const h = fixture();
  let finish!: (s: TimelineStore) => void;
  let close = 0;
  h.deps.open = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  h.resolveRecent({ ...scope(), rows: [row(1)], truncated: false });
  await tick();
  await tick();
  h.source.stop();
  finish({
    watch() {
      throw Error("must not subscribe");
    },
    contains() {
      return false;
    },
    async close() {
      close++;
    },
  });
  await tick();
  assert.equal(close, 1);
  assert.equal(h.emissions.at(-1)?.durable, false);
});
test("old stream rejection rediscovers a changed generation without revoking and coalesces retries", async () => {
  const oldScope = scope("s", "old"),
    newScope = scope("s", "new");
  const oldRow = row(1),
    newRow = row(2);
  let reads = 0,
    cleared = 0,
    resolveNew!: (value: Recent) => void;
  const pending = new Promise<Recent>((resolve) => {
    resolveNew = resolve;
  });
  const rejections: Array<() => void> = [];
  const shown: Array<{ ids: string[]; durable: boolean }> = [];
  const deps: TimelineDependencies = {
    async load() {
      return null;
    },
    async save() {},
    async clear() {
      cleared++;
    },
    recent() {
      reads++;
      return reads === 1
        ? Promise.resolve({ ...oldScope, rows: [oldRow], truncated: false })
        : pending;
    },
    async open(opened, _signal, rejected) {
      rejections.push(rejected);
      return {
        watch(_, update) {
          update(opened.generation === "new" ? [newRow] : []);
          return () => {};
        },
        contains(rows) {
          return (
            opened.generation === "new" &&
            rows.every((item) => item.id === newRow.id)
          );
        },
        async close() {},
      };
    },
  };
  const source = new TimelineSource(deps);
  source.start(
    (value, durable) => {
      if (value?.rows.length)
        shown.push({ ids: value.rows.map((item) => item.messageId), durable });
    },
    () => {
      throw Error("must retain auth");
    },
  );
  await tick();
  await tick();
  assert.equal(reads, 1);
  assert.equal(rejections.length, 1);
  rejections[0]();
  rejections[0]();
  rejections[0]();
  assert.equal(reads, 2);
  resolveNew({ ...newScope, rows: [newRow], truncated: false });
  await tick();
  await tick();
  assert.deepEqual(shown.at(-1), { ids: ["m2"], durable: true });
  assert.equal(cleared, 0);
  rejections[0]();
  await tick();
  assert.equal(reads, 2);
  source.stop();
});

test("a new source waits for the old instance to finish closing the same store", async () => {
  const coordinator = new StoreCoordinator();
  let release!: () => void,
    closing!: () => void,
    opens = 0;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    closing = resolve;
  });
  const makeSource = () =>
    new TimelineSource({
      async load() {
        return null;
      },
      async save() {},
      async clear() {},
      async recent() {
        return { ...scope(), rows: [], truncated: false };
      },
      open(value, signal) {
        return coordinator.open(value.storeId, signal, async () => {
          const instance = ++opens;
          return {
            watch(_, update) {
              update([]);
              return () => {};
            },
            contains() {
              return true;
            },
            async close() {
              if (instance === 1) {
                closing();
                await held;
              }
            },
          };
        });
      },
    });
  const first = makeSource(),
    second = makeSource();
  first.start(
    () => {},
    () => {},
  );
  await tick();
  await tick();
  assert.equal(opens, 1);
  first.stop();
  await started;
  second.start(
    () => {},
    () => {},
  );
  await tick();
  await tick();
  assert.equal(opens, 1);
  release();
  await tick();
  await tick();
  assert.equal(opens, 2);
  second.stop();
});

test("discovery chooses the current scope before opening a saved older generation", async () => {
  let resolveRecent!: (value: Recent) => void;
  const recent = new Promise<Recent>((resolve) => {
    resolveRecent = resolve;
  });
  const opened: string[] = [],
    shown: string[] = [];
  const source = new TimelineSource({
    async load() {
      return { ...scope("s", "old"), ready: true };
    },
    async save() {},
    async clear() {},
    recent: () => recent,
    async open(value) {
      opened.push(value.generation);
      return {
        watch(_, update) {
          update([]);
          return () => {};
        },
        contains() {
          return true;
        },
        async close() {},
      };
    },
  });
  source.start(
    (value) => {
      if (value?.scope) shown.push(value.scope.generation);
    },
    () => {},
  );
  await tick();
  assert.deepEqual(opened, []);
  assert.deepEqual(shown, []);
  resolveRecent({ ...scope("s", "new"), rows: [], truncated: false });
  await tick();
  await tick();
  assert.deepEqual(opened, ["new"]);
  assert.ok(shown.every((generation) => generation === "new"));
  source.stop();
});

test("temporary discovery failure opens a saved replica, but denial revokes its pointer", async () => {
  let failure = "unavailable",
    cleared = 0,
    denied = 0;
  const shown: Array<{ ready: boolean; durable: boolean }> = [];
  const source = new TimelineSource({
    async load() {
      return { ...scope(), ready: true };
    },
    async save() {},
    async clear() {
      cleared++;
    },
    async recent() {
      throw Error(failure);
    },
    async open() {
      return {
        watch(_, update) {
          update([row(1)]);
          return () => {};
        },
        contains() {
          return true;
        },
        async close() {},
      };
    },
  });
  source.start(
    (value, durable) => {
      if (value) shown.push({ ready: value.previewCovered, durable });
    },
    () => {
      denied++;
    },
  );
  await tick();
  await tick();
  assert.deepEqual(shown.at(-1), { ready: true, durable: true });
  failure = "access_denied";
  await source.refresh();
  assert.equal(cleared, 1);
  assert.equal(denied, 1);
});

test("a newly discovered session clears visible rows while Chord is still on the old session", async () => {
  let current = "s",
    clears = 0;
  const shown: Array<{ sessionId: string; rows: readonly unknown[] }> = [];
  const source = new TimelineSource({
    async load() {
      return null;
    },
    async save() {},
    async clear() {
      clears++;
    },
    async recent() {
      return { ...scope(current), rows: [row(1, current)], truncated: false };
    },
    async open(value) {
      return {
        watch(_, update) {
          update([row(1, value.sessionId)]);
          return () => {};
        },
        contains() {
          return true;
        },
        async close() {},
      };
    },
  });
  source.start(
    (value) => {
      if (value) shown.push(value);
    },
    () => {},
  );
  source.sessionChanged("s");
  await tick();
  await tick();
  assert.equal(shown.at(-1)?.rows.length, 1);
  current = "new";
  await source.refresh();
  await tick();
  assert.equal(shown.at(-1)?.sessionId, "s");
  assert.deepEqual(shown.at(-1)?.rows, []);
  assert.equal(clears, 1);
  source.stop();
});

test("operation confirmations require the current session, scope and subscription revision", async () => {
  let generation = "old";
  let covered = false;
  const callbacks: Array<(ids: readonly string[]) => void> = [];
  const confirmed: string[] = [];
  const source = new TimelineSource({
    async load() {
      return null;
    },
    async save() {},
    async clear() {},
    async recent() {
      return { ...scope("s", generation), rows: [row(1)], truncated: false };
    },
    async open() {
      return {
        watch(_, update) {
          update([row(1)]);
          return () => {};
        },
        watchOperations(_, callback) {
          callbacks.push(callback);
          return () => {};
        },
        contains() {
          return covered;
        },
        async close() {},
      };
    },
  });
  source.start(
    () => {},
    () => {},
    (sessionId, ids) => confirmed.push(`${sessionId}:${ids.join()}`),
  );
  source.setPending("s", ["a"]);
  await tick();
  await tick();
  assert.equal(callbacks.length, 0); // preview has no durable coverage and no owner
  covered = true;
  source.sessionChanged("s");
  await tick();
  await tick();
  assert.equal(callbacks.length, 1);
  callbacks[0](["a"]);
  assert.deepEqual(confirmed, ["s:a"]);
  source.setPending("s", ["b"]);
  callbacks[0](["a"]); // invalidated before the queued unsubscribe
  await tick();
  assert.equal(callbacks.length, 2);
  generation = "new";
  await source.refresh();
  await tick();
  await tick();
  assert.equal(callbacks.length, 3);
  callbacks[1](["b"]);
  callbacks[2](["b"]);
  assert.deepEqual(confirmed, ["s:a", "s:b"]);
  source.sessionChanged("other");
  callbacks[2](["b"]);
  source.stop();
  callbacks[2](["b"]);
  assert.deepEqual(confirmed, ["s:a", "s:b"]);
});

test("one pending subscription survives window emissions and catches a late row", async () => {
  let publish!: (rows: readonly SyncRow[]) => void;
  let notify!: (ids: readonly string[]) => void;
  let subscriptions = 0,
    unsubscriptions = 0;
  const confirmed: string[] = [];
  const source = new TimelineSource({
    async load() {
      return null;
    },
    async save() {},
    async clear() {},
    async recent() {
      return { ...scope(), rows: [], truncated: false };
    },
    async open() {
      return {
        watch(_, cb) {
          publish = cb;
          cb([row(1)]);
          return () => {};
        },
        watchOperations(_, cb) {
          subscriptions++;
          notify = cb;
          return () => {
            unsubscriptions++;
          };
        },
        contains() {
          return true;
        },
        async close() {},
      };
    },
  });
  source.start(
    () => {},
    () => {},
    (_, ids) => confirmed.push(...ids),
  );
  try {
    source.sessionChanged("s");
    source.setPending("s", ["unresolved"]);
    await tick();
    await tick();
    assert.equal(subscriptions, 1);
    for (let n = 2; n < 5; n++) {
      publish([row(n)]);
      await tick();
    }
    await source.loadOlder();
    await tick();
    assert.equal(subscriptions, 1);
    assert.equal(unsubscriptions, 0);
    notify(["unresolved"]);
    assert.deepEqual(confirmed, ["unresolved"]);
  } finally {
    source.stop();
  }
  assert.equal(unsubscriptions, 1);
});

test("a saved offline scope attaches pending watch only after current discovery", async () => {
  let online = false,
    subscriptions = 0;
  const states: boolean[] = [];
  const source = new TimelineSource({
    async load() {
      return { ...scope(), ready: true };
    },
    async save() {},
    async clear() {},
    async recent() {
      if (!online) throw Error("offline");
      return { ...scope(), rows: [], truncated: false };
    },
    async open() {
      return {
        watch(_, cb) {
          cb([row(1)]);
          return () => {};
        },
        watchOperations() {
          subscriptions++;
          return () => {};
        },
        contains() {
          return true;
        },
        async close() {},
      };
    },
  });
  source.start(
    (_, durable) => states.push(durable),
    () => {},
  );
  try {
    source.sessionChanged("s");
    source.setPending("s", ["pending"]);
    await tick();
    await tick();
    assert.equal(states.at(-1), true);
    assert.equal(subscriptions, 0);
    online = true;
    await source.refresh();
    await tick();
    assert.equal(subscriptions, 1);
  } finally {
    source.stop();
  }
});

test("a synchronous confirmation can request a discovery retry without watcher churn", async () => {
  let attempts = 0,
    unsubscribed = 0,
    generation = "g";
  let emitPage!: (rows: readonly SyncRow[]) => void;
  const source = new TimelineSource({
    async load() {
      return null;
    },
    async save() {},
    async clear() {},
    async recent() {
      return { ...scope("s", generation), rows: [], truncated: false };
    },
    async open() {
      return {
        watch(_, cb) {
          emitPage = cb;
          cb([row(1)]);
          return () => {};
        },
        watchOperations(_, cb) {
          attempts++;
          cb(["operation"]);
          return () => {
            unsubscribed++;
          };
        },
        contains() {
          return true;
        },
        async close() {},
      };
    },
  });
  source.start(
    () => {},
    () => {},
    (sessionId) => {
      if (attempts === 1) source.retryPending(sessionId);
    },
  );
  try {
    source.sessionChanged("s");
    source.setPending("s", ["operation"]);
    await tick();
    await tick();
    assert.equal(attempts, 1);
    emitPage([row(2)]);
    await tick();
    assert.equal(attempts, 1);
    await source.refresh();
    await tick();
    assert.equal(attempts, 2);
    assert.equal(unsubscribed, 1);
    await source.refresh();
    await tick();
    assert.equal(attempts, 2);
    source.retryPending("s");
    source.setPending("s", ["different"]);
    await tick();
    assert.equal(attempts, 3);
    await source.refresh();
    await tick();
    assert.equal(attempts, 3);
    source.retryPending("s");
    generation = "next";
    await source.refresh();
    await tick();
    await tick();
    assert.equal(attempts, 4);
    await source.refresh();
    await tick();
    assert.equal(attempts, 4);
  } finally {
    source.stop();
  }
  assert.equal(unsubscribed, 4);
});
