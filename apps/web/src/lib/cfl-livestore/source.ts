import type { LocalTimeline } from "./timeline";
import type { Recent, SyncRow, SyncScope } from "./recent";

export type SavedScope = SyncScope & { ready: boolean };
export interface TimelineStore {
  watch(limit: number, update: (rows: readonly SyncRow[]) => void): () => void;
  watchOperations?(
    operations: readonly string[],
    confirmed: (ids: readonly string[]) => void,
  ): () => void;
  contains(rows: readonly SyncRow[]): boolean;
  close(): Promise<void>;
}
export interface TimelineDependencies {
  load(): Promise<SavedScope | null>;
  save(scope: SavedScope): Promise<void>;
  clear(): Promise<void>;
  recent(signal: AbortSignal): Promise<Recent>;
  open(
    scope: SyncScope,
    signal: AbortSignal,
    scopeRejected: () => void,
  ): Promise<TimelineStore>;
}
const PAGE = 30;
const sameScope = (a: SyncScope | null, b: SyncScope) =>
  !!a &&
  a.sessionId === b.sessionId &&
  a.generation === b.generation &&
  a.storeId === b.storeId;

/** Owns one scope, its store and subscriptions. Old asynchronous results cannot publish. */
export class TimelineSource {
  private running = false;
  private revision = 0;
  private request = 0;
  private session: string | null = null;
  private scope: SavedScope | null = null;
  private scopeConfirmed = false;
  private store: TimelineStore | null = null;
  private unsubscribe: (() => void) | null = null;
  private preview: Recent | null = null;
  private unsubscribeOperations: (() => void) | null = null;
  private watchedPendingRevision: number | null = null;
  private pendingSession: string | null = null;
  private pendingOperations: string[] = [];
  private pendingRevision = 0;
  private pendingQueued = false;
  private pendingRetry = false;
  private onConfirmed: (sessionId: string, ids: readonly string[]) => void =
    () => {};
  private limit = PAGE;
  private abort = new AbortController();
  private refreshAbort: AbortController | null = null;
  private refreshing: Promise<void> | null = null;
  private nextRejectedRefresh = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private openTimer: ReturnType<typeof setTimeout> | null = null;
  private writes: Promise<void> = Promise.resolve();
  private closed: Promise<void> = Promise.resolve();
  private emit: (
    timeline: LocalTimeline | undefined,
    durable: boolean,
  ) => void = () => {};
  private onDenied: () => void = () => {};
  constructor(private readonly d: TimelineDependencies) {}
  start(
    emit: (timeline: LocalTimeline | undefined, durable: boolean) => void,
    onDenied: () => void,
    onConfirmed: (sessionId: string, ids: readonly string[]) => void = () => {},
  ) {
    this.stop();
    this.running = true;
    this.abort = new AbortController();
    this.emit = emit;
    this.onDenied = onDenied;
    this.onConfirmed = onConfirmed;
    void this.refresh().catch(() => {});
  }
  private loadScope() {
    const generation = this.revision;
    void this.d
      .load()
      .then((scope) => {
        if (
          scope &&
          this.running &&
          this.revision === generation &&
          !this.scope &&
          (!this.session || scope.sessionId === this.session)
        )
          this.switchScope(scope, null);
      })
      .catch(() => {});
  }
  private queue(action: () => Promise<void>) {
    const task = this.writes.then(action);
    this.writes = task.catch(() => {});
    return task;
  }
  private persist(scope: SavedScope, revision: number) {
    void this.queue(async () => {
      if (
        this.running &&
        this.revision === revision &&
        sameScope(this.scope, scope)
      )
        await this.d.save(scope);
    }).catch(() => {});
  }
  private closeStore() {
    this.unsubscribeOperations?.();
    this.unsubscribeOperations = null;
    this.watchedPendingRevision = null;
    this.pendingRetry = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    const old = this.store;
    this.store = null;
    if (old) this.closed = this.closed.then(() => old.close()).catch(() => {});
  }
  private switchScope(scope: SavedScope, preview: Recent | null) {
    const revision = ++this.revision;
    this.nextRejectedRefresh = 0;
    if (this.openTimer) clearTimeout(this.openTimer);
    this.openTimer = null;
    this.closeStore();
    this.scope = scope;
    this.preview = preview;
    this.scopeConfirmed = preview !== null;
    this.limit = PAGE;
    const identity = { generation: scope.generation, storeId: scope.storeId };
    this.emit(
      preview
        ? {
            sessionId: scope.sessionId,
            scope: identity,
            rows: preview.rows,
            hasOlder: preview.truncated,
            previewCovered: false,
            scopeConfirmed: true,
          }
        : {
            sessionId: scope.sessionId,
            scope: identity,
            rows: [],
            hasOlder: true,
            previewCovered: false,
            scopeConfirmed: false,
          },
      false,
    );
    this.persist(scope, revision);
    this.open(scope, revision);
  }
  private open(scope: SavedScope, revision: number) {
    const signal = this.abort.signal;
    const task = this.closed.then(async () => {
      if (!this.running || this.revision !== revision || signal.aborted)
        return null;
      const store = await this.d.open(scope, signal, () => {
        if (
          !this.running ||
          this.revision !== revision ||
          !sameScope(this.scope, scope) ||
          this.refreshing ||
          Date.now() < this.nextRejectedRefresh
        )
          return;
        this.nextRejectedRefresh = Date.now() + 2000;
        void this.refresh().catch(() => {});
      });
      if (!store) return;
      if (!this.running || this.revision !== revision) {
        await store.close();
        return;
      }
      this.store = store;
      try {
        this.watch(revision);
        this.queuePendingWatch();
      } catch (error) {
        this.store = null;
        await store.close();
        throw error;
      }
    });
    this.closed = task.then(
      () => {},
      () => {},
    );
    void task.catch(() => {
      if (this.running && this.revision === revision && !this.openTimer)
        this.openTimer = setTimeout(() => {
          this.openTimer = null;
          this.open(scope, revision);
        }, 5000);
    });
  }
  private watch(revision: number) {
    this.unsubscribe?.();
    this.unsubscribe = null;
    const store = this.store,
      scope = this.scope;
    if (!store || !scope) return;
    const limit = this.limit;
    this.unsubscribe = store.watch(limit, (rows) => {
      if (!this.running || revision !== this.revision || store !== this.store)
        return;
      if (this.preview) {
        if (!store.contains(this.preview.rows)) return;
        this.preview = null;
        this.scope = { ...scope, ready: true };
        this.persist(this.scope, revision);
        this.queuePendingWatch();
      }
      const page = rows.slice(0, limit).reverse();
      this.emit(
        {
          sessionId: scope.sessionId,
          scope: { generation: scope.generation, storeId: scope.storeId },
          rows: page,
          hasOlder: rows.length > limit || !this.scope?.ready,
          previewCovered: !!this.scope?.ready,
          scopeConfirmed: this.scopeConfirmed,
        },
        true,
      );
    });
  }
  setPending(sessionId: string | null, ids: readonly string[]) {
    const operations = [...new Set(ids)].sort();
    if (
      this.pendingSession === sessionId &&
      operations.length === this.pendingOperations.length &&
      operations.every((id, i) => id === this.pendingOperations[i])
    )
      return;
    this.pendingSession = sessionId;
    this.pendingOperations = operations;
    this.pendingRetry = false;
    ++this.pendingRevision;
    this.queuePendingWatch();
  }
  retryPending(sessionId: string) {
    if (
      this.running &&
      this.session === sessionId &&
      this.pendingSession === sessionId
    )
      this.pendingRetry = true;
  }
  private queuePendingWatch() {
    if (this.pendingQueued) return;
    this.pendingQueued = true;
    queueMicrotask(() => {
      this.pendingQueued = false;
      const store = this.store,
        scope = this.scope,
        revision = this.revision,
        pendingRevision = this.pendingRevision;
      const eligible =
        this.running &&
        store?.watchOperations &&
        scope &&
        this.scopeConfirmed &&
        !this.preview &&
        this.session === scope.sessionId &&
        this.pendingSession === scope.sessionId &&
        this.pendingOperations.length;
      if (
        eligible &&
        this.unsubscribeOperations &&
        this.watchedPendingRevision === pendingRevision
      )
        return;
      this.unsubscribeOperations?.();
      this.unsubscribeOperations = null;
      this.watchedPendingRevision = null;
      if (!eligible || !store?.watchOperations || !scope) return;
      try {
        this.unsubscribeOperations = store.watchOperations(
          this.pendingOperations,
          (ids) => {
            if (
              this.running &&
              revision === this.revision &&
              pendingRevision === this.pendingRevision &&
              store === this.store &&
              this.scopeConfirmed &&
              this.session === scope.sessionId &&
              ids.length
            )
              this.onConfirmed(scope.sessionId, ids);
          },
        );
        this.watchedPendingRevision = pendingRevision;
      } catch {
        // The timeline reader remains usable; a later scope discovery retries.
      }
    });
  }
  refresh(): Promise<void> {
    if (!this.running) return Promise.resolve();
    if (this.refreshing) return this.refreshing;
    const task = this.discover();
    this.refreshing = task;
    const done = () => {
      if (this.refreshing === task) this.refreshing = null;
    };
    void task.then(done, done);
    return task;
  }
  private async discover() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const abort = new AbortController();
    this.refreshAbort = abort;
    const request = ++this.request;
    try {
      const recent = await this.d.recent(abort.signal);
      if (!this.running || abort.signal.aborted || request !== this.request)
        return;
      if (this.session && this.session !== recent.sessionId) {
        ++this.revision;
        this.closeStore();
        this.scope = null;
        this.preview = null;
        this.scopeConfirmed = false;
        this.emit(
          {
            sessionId: this.session,
            scope: null,
            rows: [],
            hasOlder: true,
            previewCovered: false,
            scopeConfirmed: false,
          },
          false,
        );
        void this.queue(() => this.d.clear()).catch(() => {});
        this.schedule(5000);
        return;
      }
      if (!sameScope(this.scope, recent))
        this.switchScope(
          {
            sessionId: recent.sessionId,
            generation: recent.generation,
            storeId: recent.storeId,
            ready: false,
          },
          recent,
        );
      else if (!this.scope?.ready) {
        this.scopeConfirmed = true;
        this.preview = recent;
        this.emit(
          {
            sessionId: recent.sessionId,
            scope: { generation: recent.generation, storeId: recent.storeId },
            rows: recent.rows,
            hasOlder: recent.truncated,
            previewCovered: false,
            scopeConfirmed: true,
          },
          false,
        );
        if (this.store) this.watch(this.revision);
      } else if (!this.scopeConfirmed) {
        this.scopeConfirmed = true;
        if (this.store) this.watch(this.revision);
      }
      if (this.pendingRetry) {
        this.pendingRetry = false;
        this.watchedPendingRevision = null;
      }
      this.queuePendingWatch();
      this.schedule(15000);
    } catch (error) {
      if (!this.running || abort.signal.aborted || request !== this.request)
        return;
      if (error instanceof Error && error.message === "access_denied") {
        await this.revoke();
        return;
      }
      // Only open the last verified replica after the current discovery failed.
      // A successful discovery must choose the current generation first.
      if (!this.scope) this.loadScope();
      this.schedule(5000);
    }
  }
  private schedule(delay: number) {
    if (this.running && !this.timer)
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.refresh().catch(() => {});
      }, delay);
  }
  sessionChanged(sessionId: string) {
    if (!this.running) return;
    this.session = sessionId;
    this.queuePendingWatch();
    void this.queue(async () => {
      if (!this.running || this.session !== sessionId) return;
      const saved = await this.d.load();
      if (
        this.running &&
        this.session === sessionId &&
        saved &&
        saved.sessionId !== sessionId
      )
        await this.d.clear();
    }).catch(() => {});
    this.refreshAbort?.abort();
    this.refreshAbort = null;
    this.refreshing = null;
    ++this.request;
    if (this.scope && this.scope.sessionId !== sessionId) {
      ++this.revision;
      this.closeStore();
      this.scope = null;
      this.preview = null;
      this.scopeConfirmed = false;
      this.emit(
        {
          sessionId,
          scope: null,
          rows: [],
          hasOlder: true,
          previewCovered: false,
          scopeConfirmed: false,
        },
        false,
      );
    } else if (!this.scope)
      this.emit(
        {
          sessionId,
          scope: null,
          rows: [],
          hasOlder: true,
          previewCovered: false,
          scopeConfirmed: false,
        },
        false,
      );
    void this.refresh().catch(() => {});
  }
  async loadOlder() {
    if (this.store && !this.preview) {
      this.limit += PAGE;
      this.watch(this.revision);
    }
  }
  async revoke() {
    if (!this.running) return;
    this.stop();
    this.onDenied();
    await this.queue(() => this.d.clear());
  }
  stop() {
    this.running = false;
    ++this.revision;
    ++this.request;
    this.abort.abort();
    this.refreshAbort?.abort();
    this.refreshAbort = null;
    this.refreshing = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.openTimer) clearTimeout(this.openTimer);
    this.openTimer = null;
    this.closeStore();
    this.scope = null;
    this.preview = null;
    this.scopeConfirmed = false;
    this.session = null;
    this.pendingSession = null;
    this.pendingOperations = [];
    ++this.pendingRevision;
  }
}
