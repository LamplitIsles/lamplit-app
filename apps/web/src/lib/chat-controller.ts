import type {
  PanelBackend,
  SearchBackend,
  Relationship,
  RelationshipHistory,
} from "@lamplit/contracts";
import {
  CHAT_PATH,
  MAX_FILES_PER_MESSAGE,
  MAX_FILE_BYTES,
  OperationIdSchema,
  validateSubmission,
  UPLOAD_PATH,
  validateUploadResult,
  StickerIdentitySchema,
  type StickerIdentity,
  validate,
  type ChatView,
  type ChatMessage,
  type Receipt,
  type Submission,
} from "@lamplit/contracts";
import { ChatConnectionError, openChat } from "@lamplit/contracts/client";
import { StickerClient } from "./sticker-client.ts";
import { streamFileUploads, type ChatFileDraft } from "./file-upload.ts";
import { preparePhotoUploads } from "./photo-upload.ts";
import type { CompanionImageDraft } from "./companion/client/image-drafts.ts";
import type { TimelineSource } from "./cfl-livestore/source.ts";
import type { LocalTimeline } from "./cfl-livestore/timeline.ts";
export type PendingSend = Submission & {
  previews?: readonly { id: string; name: string; previewUrl: string }[];
  logicalId?: string;
  dispatched?: boolean;
  localImageCount?: number;
  localFileCount?: number;
  fileDrafts?: readonly { id: string; name: string; size: number }[];
  stickerInput?: StickerIdentity;
  attempt?: number;
  retryAfter?: number;
  createdAt: number;
  state: "sending" | "sent" | "failed";
};
type OwnSendEvidence = {
  sessionGeneration: number;
  attemptGeneration: number;
  scope: { generation: string; storeId: string } | null;
  snapshot?: string;
  dispatched: boolean;
  acceptedAttempt?: number;
};
// Files and previews remain page-owned; reserve a bounded number of operations
// across sessions rather than silently evicting retryable input.
const MAX_RETAINED_ATTACHMENT_OPERATIONS = 20;
export const ATTACHMENT_CAPACITY_ERROR = "attachment-capacity";
export const PENDING_MESSAGE_CAPACITY_ERROR = "pending-message-capacity";
export const FILE_RESELECT_ERROR = "file-reselect";
const ATTACHMENT_CAPACITY_MESSAGE =
  "附件准备尚未结束，或待确认附件过多；请稍候，或处理其他会话中的待确认消息后重试。";
type ChatCapacityCode =
  | typeof ATTACHMENT_CAPACITY_ERROR
  | typeof PENDING_MESSAGE_CAPACITY_ERROR
  | typeof FILE_RESELECT_ERROR;
class ChatCapacityError extends Error {
  constructor(
    readonly code: ChatCapacityCode,
    message: string,
  ) {
    super(message);
  }
}
type ParkedAttachment = {
  pending: PendingSend;
  images?: readonly CompanionImageDraft[];
  files?: readonly ChatFileDraft[];
  retire?: () => void;
};
export type LocalImagePreview = {
  sessionId: string;
  operationId: string;
  draftId: string;
  order: number;
  attachmentId: string;
  previewUrl: string;
};
/** A visible discontinuity between retained sources; IDs locate its marker. */
export type ChatHistoryGap = {
  id: number;
  afterId: string;
  beforeId: string;
  status: "pending" | "loading" | "error" | "unavailable";
};
type GapState = ChatHistoryGap & {
  cursor: string | null;
  visited: ReadonlySet<string>;
  resumeOlder?: boolean;
};
export class ChatController {
  view?: ChatView;
  localTimeline?: LocalTimeline;
  localTimelineDurable = false;
  older: ChatMessage[] = [];
  pending: PendingSend[] = [];
  localPreviews: readonly LocalImagePreview[] = [];
  connected = false;
  compactPending = false;
  private compactGeneration = 0;
  loadingOlder = false;
  before: string | null = null;
  private errorMessage = "";
  private capacityErrorCode?: ChatCapacityCode;
  get error() {
    return this.errorMessage;
  }
  set error(message: string) {
    this.errorMessage = message;
    this.capacityErrorCode = undefined;
  }
  get errorCode(): ChatCapacityCode | undefined {
    return this.capacityErrorCode;
  }
  setError(error: unknown) {
    this.error = error instanceof Error ? error.message : "发送失败";
    if (error instanceof ChatCapacityError) this.capacityErrorCode = error.code;
  }
  private stickerClients = new Set<StickerClient>();
  private stickerGeneration = 0;
  private client?: Awaited<ReturnType<typeof openChat>>;
  private socket?: WebSocket;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private connecting = false;
  private visible = true;
  private retryFailures = 0;
  private retryable = true;
  private connectionGeneration = 0;
  private historyEpoch = 0;
  private historyLoadingToken?: symbol;
  private historyRead = false;
  private historyJoinAnchor?: string;
  private historyId?: string;
  private gaps: GapState[] = [];
  private nextGapId = 0;
  private historySources = new Map<string, ChatMessage>();
  private historyObserved = new Set<string>();
  private unconfirmedInputs = new Set<string>();
  /** `pending` may be triggered once when visible; `error` needs explicit retry. */
  get historyGaps(): readonly ChatHistoryGap[] {
    return this.gaps.map(
      ({ cursor: _cursor, visited: _visited, resumeOlder: _resumeOlder, ...gap }) =>
        gap,
    );
  }
  historySyncFailed = false;
  private storageKey = "";
  private sessionGeneration = 0;
  private checks = new Set<string>();
  private generations = new Map<string, number>();
  private parkedAttachments = new Map<string, Map<string, ParkedAttachment>>();
  private attachmentPreparations = new Map<string, AbortController>();
  private fileOriginals = new Map<string, readonly ChatFileDraft[]>();
  private originals = new Map<string, readonly CompanionImageDraft[]>();
  private retirements = new Map<string, () => void>();
  private inFlight = new Set<string>();
  private ownSends = new Map<string, OwnSendEvidence>();
  constructor(
    private changed: () => void,
    private storage: Pick<Storage, "getItem" | "setItem"> = localStorage,
    private liveView?: (view: ChatView) => void,
    private timeline?: TimelineSource,
  ) {}
  relationship?: Relationship;
  relationshipHistory: RelationshipHistory = {
    scope: "unloaded",
    records: [],
    nextCursor: null,
    predecessor: null,
  };
  relationshipStatus: "loading" | "ready" | "error" = "loading";
  loadingRelationshipHistory = false;
  panelRevision = 0;
  private relationshipGeneration = 0;
  openStickers(): StickerClient {
    const client = this.client,
      sessionId = this.view?.sessionId;
    if (!client || !sessionId || this.closed) throw new Error("Offline");
    const stickers = new StickerClient(
      sessionId,
      () =>
        !this.closed &&
        this.client === client &&
        this.view?.sessionId === sessionId,
    );
    this.stickerClients.add(stickers);
    return stickers;
  }
  private closeStickers() {
    this.stickerGeneration++;
    let interrupted = false;
    this.pending = this.pending.map((pending) => {
      if (
        pending.stickerInput &&
        pending.state === "sending" &&
        pending.dispatched === false
      ) {
        interrupted = true;
        this.ownSends.delete(pending.operationId);
        this.generations.set(
          pending.operationId,
          (this.generations.get(pending.operationId) ?? 0) + 1,
        );
        this.inFlight.delete(pending.operationId);
        return { ...pending, state: "failed" };
      }
      return pending;
    });
    if (interrupted) {
      if (this.storageKey) this.save();
    }
    for (const stickers of this.stickerClients) stickers.close();
    this.stickerClients.clear();
  }
  async sendSticker(sticker: StickerIdentity) {
    await this.send(
      "",
      undefined,
      [],
      undefined,
      validate(StickerIdentitySchema, sticker),
    );
  }
  async readPanel<K extends keyof PanelBackend>(
    method: K,
    input: Omit<Parameters<PanelBackend[K]>[0], "sessionId">,
  ): Promise<Awaited<ReturnType<PanelBackend[K]>>> {
    const client = this.client,
      sessionId = this.view?.sessionId;
    if (!client || !sessionId) {
      this.recover();
      throw new Error("Offline");
    }
    const result = await (
      client[method] as (input: unknown) => Promise<unknown>
    )({ ...input, sessionId });
    if (
      this.client !== client ||
      this.view?.sessionId !== sessionId ||
      this.closed
    )
      throw new Error("Stale request");
    return result as Awaited<ReturnType<PanelBackend[K]>>;
  }
  async readSearch<K extends keyof SearchBackend>(
    method: K,
    input: Parameters<SearchBackend[K]>[0],
  ): Promise<Awaited<ReturnType<SearchBackend[K]>>> {
    const client = this.client,
      sessionId = this.view?.sessionId;
    if (!client || !sessionId) {
      this.recover();
      throw new Error("Offline");
    }
    const result = await (
      client[method] as (input: unknown) => Promise<unknown>
    )(input);
    if (
      this.client !== client ||
      this.view?.sessionId !== sessionId ||
      this.closed
    )
      throw new Error("Stale request");
    return result as Awaited<ReturnType<SearchBackend[K]>>;
  }
  async refreshRelationship(history = false) {
    const generation = ++this.relationshipGeneration;
    this.relationshipStatus = "loading";
    this.loadingRelationshipHistory = false;
    this.changed();
    try {
      const current = await this.readPanel("relationship", {});
      const page = history
        ? await this.readPanel("relationshipHistory", { cursor: null })
        : undefined;
      if (generation !== this.relationshipGeneration) return;
      this.relationship = current;
      if (page && page.scope !== current.scope)
        throw new Error("Wrong relationship scope");
      if (page) this.relationshipHistory = page;
      this.relationshipStatus = "ready";
    } catch {
      if (generation === this.relationshipGeneration)
        this.relationshipStatus = "error";
    } finally {
      if (generation === this.relationshipGeneration) this.changed();
    }
  }
  async loadRelationshipHistory() {
    const cursor = this.relationshipHistory.nextCursor;
    if (!cursor || this.loadingRelationshipHistory) return;
    const generation = this.relationshipGeneration;
    this.loadingRelationshipHistory = true;
    this.changed();
    try {
      const page = await this.readPanel("relationshipHistory", { cursor });
      if (generation !== this.relationshipGeneration) return;
      if (page.scope !== this.relationshipHistory.scope)
        throw new Error("Wrong scope");
      this.relationshipHistory = {
        ...page,
        records: [...this.relationshipHistory.records, ...page.records],
      };
      this.relationshipStatus = "ready";
    } catch {
      if (generation === this.relationshipGeneration)
        this.relationshipStatus = "error";
    } finally {
      if (generation === this.relationshipGeneration) {
        this.loadingRelationshipHistory = false;
        this.changed();
      }
    }
  }
  start() {
    this.timeline?.start(
      (timeline, durable) => {
        // Bind sends that began before discovery; never carry a bound send
        // across a lost or changed replica scope.
        for (const [id, evidence] of this.ownSends) {
          if (
            evidence.sessionGeneration !== this.sessionGeneration ||
            (timeline && timeline.sessionId !== this.view?.sessionId)
          ) {
            this.ownSends.delete(id);
          } else if (evidence.scope) {
            if (
              !timeline?.scopeConfirmed ||
              timeline.scope?.generation !== evidence.scope.generation ||
              timeline.scope?.storeId !== evidence.scope.storeId
            )
              this.ownSends.delete(id);
          } else if (timeline && !timeline.scope) {
            this.ownSends.delete(id);
          } else if (
            timeline?.scopeConfirmed &&
            timeline.scope &&
            timeline.sessionId === this.view?.sessionId
          ) {
            evidence.scope = timeline.scope;
          }
        }
        if (
          this.closed ||
          (this.view && timeline && timeline.sessionId !== this.view.sessionId)
        )
          return;
        this.localTimeline = timeline;
        this.localTimelineDurable = durable;
        this.syncPendingWatch();
        this.changed();
      },
      () => {
        this.ownSends.clear();
        this.localTimeline = undefined;
        this.localTimelineDurable = false;
        this.changed();
      },
      (sessionId, ids) => {
        const result = this.retireConfirmed(sessionId, ids);
        if (result === "retry") this.timeline?.retryPending(sessionId);
        if (result !== "unchanged") this.changed();
      },
    );
    void this.connect();
  }
  recover(explicit = true) {
    if (this.closed || !this.visible) return;
    clearTimeout(this.timer);
    if (explicit) this.retryable = true;
    if (!this.retryable) return;
    if (!this.connected) void this.connect();
  }
  setVisible(visible: boolean) {
    if (this.closed || this.visible === visible) return;
    this.visible = visible;
    clearTimeout(this.timer);
    if (!visible) return;
    // A lifecycle suspension can leave an open but unusable carrier.
    if (this.connected) {
      this.connectionGeneration++;
      const client = this.client;
      this.disconnected();
      client?.close();
    } else this.recover(false);
  }
  private scheduleReconnect() {
    clearTimeout(this.timer);
    if (this.closed || !this.visible || !this.retryable) return;
    const delay = Math.min(
      30000,
      1500 * 2 ** Math.min(this.retryFailures++, 5),
    );
    this.timer = setTimeout(() => void this.connect(), delay);
  }
  private releaseParkedAttachments() {
    for (const entries of this.parkedAttachments.values())
      for (const entry of entries.values())
        entry.retire?.();
    this.parkedAttachments.clear();
  }
  private retainedAttachmentCount() {
    const operations = new Set([
      ...this.originals.keys(),
      ...this.fileOriginals.keys(),
      ...this.attachmentPreparations.keys(),
    ]);
    for (const entries of this.parkedAttachments.values())
      for (const operationId of entries.keys()) operations.add(operationId);
    return operations.size;
  }
  close() {
    this.ownSends.clear();
    this.timeline?.stop();
    this.localTimeline = undefined;
    this.localTimelineDurable = false;
    this.closeStickers();
    this.releaseParkedAttachments();
    for (const preparation of this.attachmentPreparations.values())
      preparation.abort();
    this.attachmentPreparations.clear();
    this.discardPreview();
    this.closed = true;
    this.connected = false;
    this.connectionGeneration++;
    this.historyEpoch++;
    this.gaps = [];
    this.historySources.clear();
    this.historyObserved.clear();
    this.unconfirmedInputs.clear();
    this.historyLoadingToken = undefined;
    this.loadingOlder = false;
    this.compactGeneration++;
    this.compactPending = false;
    for (const retire of this.retirements.values())
      retire();
    this.retirements.clear();
    this.localPreviews = [];
    this.originals.clear();
    this.fileOriginals.clear();
    this.inFlight.clear();
    this.relationshipGeneration++;
    clearTimeout(this.timer);
    this.client?.close();
    this.socket?.close();
  }
  private ownSendCurrent(evidence: OwnSendEvidence) {
    const timeline = this.localTimeline;
    return (
      this.sessionGeneration === evidence.sessionGeneration &&
      !!timeline?.scopeConfirmed &&
      timeline.sessionId === this.view?.sessionId &&
      !!evidence.scope &&
      timeline.scope?.generation === evidence.scope.generation &&
      timeline.scope?.storeId === evidence.scope.storeId
    );
  }
  private beginOwnSend(id: string, generation: number, carry = false) {
    const timeline = this.localTimeline;
    const previous = this.ownSends.get(id);
    if (!this.timeline || !this.view?.sessionId) {
      this.ownSends.delete(id);
      return;
    }
    const scope =
      timeline?.scopeConfirmed && timeline.sessionId === this.view.sessionId
        ? timeline.scope
        : null;
    const sameScope =
      previous &&
      this.sessionGeneration === previous.sessionGeneration &&
      ((!scope && !previous.scope) ||
        (scope && previous.scope && this.ownSendCurrent(previous)));
    this.ownSends.set(id, {
      sessionGeneration: this.sessionGeneration,
      attemptGeneration: generation,
      scope,
      snapshot: carry && sameScope ? previous.snapshot : undefined,
      dispatched: false,
    });
  }
  private markOwnDispatched(id: string, generation: number) {
    const evidence = this.ownSends.get(id);
    if (
      evidence &&
      evidence.attemptGeneration === generation &&
      evidence.sessionGeneration === this.sessionGeneration &&
      (!evidence.scope || this.ownSendCurrent(evidence))
    )
      evidence.dispatched = true;
  }
  private save() {
    this.syncPendingWatch();
    try {
      const entries = this.pending
        .slice(-20)
        .map(({ previews: _previews, ...input }) => ({
          ...input,
          deliveryVersion: 2,
        }));
      this.storage.setItem(this.storageKey, JSON.stringify(entries));
      // Only successful writes of locally initiated attempts are evidence.
      for (const entry of entries) {
        const evidence = this.ownSends.get(entry.operationId);
        if (
          evidence &&
          evidence.attemptGeneration ===
            this.generations.get(entry.operationId) &&
          evidence.sessionGeneration === this.sessionGeneration &&
          (!evidence.scope || this.ownSendCurrent(evidence))
        )
          evidence.snapshot = JSON.stringify(entry);
      }
    } catch {
      this.error = "无法保存发送状态，请保持此页面打开。";
    }
  }
  private hydrate(sessionId: string) {
    const key = `lamplit.pending:${sessionId}`;
    if (this.storageKey === key) return;
    this.sessionGeneration++;
    this.ownSends.clear();
    this.closeStickers();
    // Only pre-dispatch inputs are locally retryable. Stale uploads remain
    // fenced by sessionGeneration; parking their originals never resends them.
    const parked = new Map<string, ParkedAttachment>();
    for (const pending of this.pending) {
      const images = this.originals.get(pending.operationId);
      const files = this.fileOriginals.get(pending.operationId);
      if (pending.dispatched === false && (images || files)) {
        this.attachmentPreparations.get(pending.operationId)?.abort();
        parked.set(pending.operationId, {
          pending: { ...pending, state: "failed" },
          images,
          files,
          retire: this.retirements.get(pending.operationId),
        });
        this.retirements.delete(pending.operationId);
      }
    }
    if (parked.size && this.storageKey)
      this.parkedAttachments.set(this.storageKey, parked);
    this.storageKey = key;
    this.error = "";
    this.compactGeneration++;
    this.compactPending = false;
    this.pending = [];
    this.older = [];
    this.before = null;
    this.historyRead = false;
    this.historyJoinAnchor = undefined;
    this.historyId = undefined;
    this.gaps = [];
    this.historySources.clear();
    this.historyObserved.clear();
    this.unconfirmedInputs.clear();
    this.historyEpoch++;
    this.historyLoadingToken = undefined;
    this.loadingOlder = false;
    this.historySyncFailed = false;
    for (const retire of this.retirements.values())
      retire();
    this.retirements.clear();
    this.localPreviews = [];
    this.inFlight.clear();
    this.checks.clear();
    this.originals.clear();
    this.fileOriginals.clear();
    this.relationshipGeneration++;
    this.relationship = undefined;
    this.relationshipHistory = {
      scope: "unloaded",
      records: [],
      nextCursor: null,
      predecessor: null,
    };
    try {
      const stored = this.storage.getItem(key) ?? "[]";
      if (stored.length > 1_000_000) throw new Error("Pending state too large");
      const raw: unknown = JSON.parse(stored);
      if (Array.isArray(raw))
        for (const item of raw.slice(0, 20)) {
          validate(OperationIdSchema, item.operationId);
          if (
            typeof item.text !== "string" ||
            item.text.length > 16000 ||
            (item.localFileCount &&
              (!Number.isInteger(item.localFileCount) ||
                item.localFileCount < 1 ||
                item.localFileCount > MAX_FILES_PER_MESSAGE)) ||
            (item.localImageCount &&
              (!Number.isInteger(item.localImageCount) ||
                item.localImageCount < 1 ||
                item.localImageCount > 6))
          )
            throw new Error("Invalid pending input");
          const input =
            (item.localImageCount || item.localFileCount) && !item.dispatched
              ? {
                  operationId: item.operationId,
                  text: item.text,
                }
              : validateSubmission({
                  operationId: item.operationId,
                  text: item.text,
                  ...(item.images ? { images: item.images } : {}),
                  ...(item.files ? { files: item.files } : {}),
                });
          if (
            typeof item.createdAt === "number" &&
            Number.isFinite(item.createdAt)
          )
            this.pending.push({
              ...input,
              logicalId: item.logicalId === undefined
                ? input.operationId
                : validate(OperationIdSchema, item.logicalId),
              dispatched: item.dispatched !== false,
              localImageCount: item.localImageCount,
              localFileCount: item.localFileCount,
              ...(Array.isArray(item.fileDrafts) &&
              item.fileDrafts.length <= MAX_FILES_PER_MESSAGE &&
              item.fileDrafts.every(
                (f: any) =>
                  typeof f.id === "string" &&
                  typeof f.name === "string" &&
                  typeof f.size === "number" &&
                  Number.isSafeInteger(f.size) &&
                  f.size >= 0 &&
                  f.size <= MAX_FILE_BYTES,
              )
                ? { fileDrafts: item.fileDrafts }
                : {}),
              ...(item.stickerInput
                ? {
                    stickerInput: validate(
                      StickerIdentitySchema,
                      item.stickerInput,
                    ),
                  }
                : {}),
              createdAt: item.createdAt,
              ...(Number.isSafeInteger(item.attempt) && item.attempt > 0
                ? { attempt: item.attempt }
                : {}),
              ...(Number.isSafeInteger(item.retryAfter) && item.retryAfter > 0
                ? { retryAfter: item.retryAfter }
                : {}),
              // Older local records used host admission as success; reconcile them again.
              state:
                item.dispatched === false
                  ? "failed"
                  : item.deliveryVersion === 2 && item.state === "failed" &&
                      Number.isSafeInteger(item.attempt) && item.attempt > 0
                    ? "failed"
                    : item.deliveryVersion === 2 && item.state === "sent"
                      ? "sent"
                      : "sending",
            });
        }
    } catch {
      this.error = "无法读取上次发送状态，请先检查聊天记录。";
    }
    const restored = this.parkedAttachments.get(key);
    if (restored) {
      this.parkedAttachments.delete(key);
      for (const [operationId, entry] of restored) {
        const existing = this.pending.findIndex(
          (p) => p.operationId === operationId,
        );
        if (existing >= 0 && this.pending[existing]!.dispatched !== false) {
          entry.retire?.();
          continue;
        }
        if (existing >= 0) this.pending[existing] = entry.pending;
        else this.pending.push(entry.pending);
        if (entry.images) this.originals.set(operationId, entry.images);
        if (entry.files) this.fileOriginals.set(operationId, entry.files);
        if (entry.retire) this.retirements.set(operationId, entry.retire);
      }
    }
  }
  private observe(view: ChatView) {
    this.hydrate(view.sessionId);
    const previous = this.view;
    if (this.timeline) {
      this.view = view;
      if (previous?.sessionId !== view.sessionId) {
        if (this.localTimeline?.sessionId !== view.sessionId) {
          this.localTimeline = undefined;
          this.localTimelineDurable = false;
        }
        this.timeline.sessionChanged(view.sessionId);
      }
      this.liveView?.(view);
      if (
        (previous?.activeTurnId && !view.activeTurnId) ||
        (previous && previous.sessionId !== view.sessionId && this.client)
      ) {
        this.panelRevision++;
        void this.refreshRelationship();
      }
      this.syncPendingWatch();
      this.changed();
      if (this.pending.length && this.client)
        void this.reconcile().catch(() => {});
      return;
    }
    const liveIds = new Set(view.messages.map((message) => message.id));
    const oldIds = new Set(previous?.messages.map((message) => message.id));
    const localPending = new Set(this.pending.map((item) => item.operationId));
    const eligible = (message: ChatMessage) =>
      !message.operationId ||
      (!localPending.has(message.operationId) &&
        !this.unconfirmedInputs.has(message.operationId));
    const oldWindow = previous?.messages.filter(eligible) ?? [];
    const newWindow = view.messages.filter(eligible);
    // A shared item alone can be a long-lived pending input. A contiguous old
    // suffix and new prefix gives the existing window a meaningful overlap.
    const overlapAt = oldWindow.findIndex(
      (message) => message.id === newWindow[0]?.id,
    );
    const overlap =
      overlapAt >= 0 &&
      oldWindow.length - overlapAt <= newWindow.length &&
      oldWindow
        .slice(overlapAt)
        .every((message, index) => message.id === newWindow[index]?.id);
    const sameWindow =
      previous !== undefined &&
      JSON.stringify(previous) === JSON.stringify(view);
    const previousTail =
      previous?.messages.findLast(
        (message) => !liveIds.has(message.id) && eligible(message),
      ) ??
      (previous?.sessionId === view.sessionId
        ? this.older.findLast(
            (message) => !liveIds.has(message.id) && eligible(message),
          )
        : undefined);
    const nextHead = view.messages.find(
      (message) => !oldIds.has(message.id) && eligible(message),
    );
    if (
      previous?.sessionId === view.sessionId &&
      previousTail &&
      nextHead &&
      !sameWindow &&
      !overlap
    ) {
      this.gaps.push({
        id: ++this.nextGapId,
        afterId: previousTail.id,
        beforeId: nextHead.id,
        cursor: view.before,
        visited: new Set(view.before ? [view.before] : []),
        status: view.before ? "pending" : "unavailable",
      });
    }
    const evicted = (
      previous?.sessionId === view.sessionId ? previous.messages : []
    ).filter((message) => !liveIds.has(message.id));
    if (this.historyId)
      for (const message of evicted) this.historyObserved.add(message.id);
    this.older = [
      ...new Map(
        [...this.older, ...evicted].map((message) => [message.id, message]),
      ).values(),
    ].filter((message) => !liveIds.has(message.id));
    this.view = view;
    this.liveView?.(view);

    if (!previous || previous.sessionId !== view.sessionId)
      this.before = view.before;
    else if (!this.historyRead && !this.loadingOlder) {
      if (!this.older.length) this.before = view.before;
      else if (!this.before && view.before && overlap && !this.gaps.length) {
        // This cursor starts at the live window, which can be in the middle
        // of messages retained as that window advanced.
        this.before = view.before;
        this.historyJoinAnchor = view.messages[0]?.id;
      }
    }
    this.retireObserved();
    if (
      (previous?.activeTurnId && !view.activeTurnId) ||
      (previous && previous.sessionId !== view.sessionId && this.client)
    ) {
      this.panelRevision++;
      void this.refreshRelationship();
    }
    this.save();
    this.changed();
    if (this.pending.length && this.client)
      void this.reconcile().catch(() => {
        this.error = "部分消息尚未核对，连接恢复后会继续核对。";
        this.changed();
      });
  }
  retryHistory() {
    void this.loadOlder();
  }
  private noteHistory(messages: ChatMessage[], historyId: string) {
    this.historyId = historyId;
    for (const message of messages) {
      this.historySources.set(message.id, message);
      if (message.operationId)
        this.unconfirmedInputs.delete(message.operationId);
    }
  }
  private canRetire(pending: PendingSend) {
    return (
      pending.state !== "failed" &&
      pending.dispatched !== false &&
      pending.retryAfter === undefined &&
      !this.inFlight.has(pending.operationId)
    );
  }
  private syncPendingWatch() {
    this.timeline?.setPending(
      this.view?.sessionId ?? null,
      this.pending.filter((p) => this.canRetire(p)).map((p) => p.operationId),
    );
  }
  private retireConfirmed(sessionId: string, ids: readonly string[]) {
    if (
      this.closed ||
      this.view?.sessionId !== sessionId ||
      this.storageKey !== `lamplit.pending:${sessionId}` ||
      !this.localTimelineDurable ||
      !this.localTimeline?.scopeConfirmed ||
      this.localTimeline.sessionId !== sessionId
    )
      return "unchanged";
    let raw: unknown;
    try {
      raw = JSON.parse(this.storage.getItem(this.storageKey) ?? "[]");
      if (!Array.isArray(raw)) throw new Error("Invalid pending state");
    } catch {
      this.error = "无法读取上次发送状态，请先检查聊天记录。";
      return "retry";
    }
    // Read the current journal so another tab's new or newer entries survive.
    const journal = raw as Array<Record<string, unknown>>;
    const observed = new Set(ids);
    const identity = (value: Record<string, unknown> | PendingSend) =>
      JSON.stringify({
        operationId: value.operationId,
        logicalId: value.logicalId ?? value.operationId,
        text: value.text,
        createdAt: value.createdAt,
        images: value.images,
        files: value.files,
        stickerInput: value.stickerInput,
        localImageCount: value.localImageCount,
        localFileCount: value.localFileCount,
        fileDrafts: value.fileDrafts,
      });
    const matches = (item: Record<string, unknown>, pending: PendingSend) => {
      const evidence = this.ownSends.get(pending.operationId);
      if (
        evidence?.snapshot &&
        evidence.dispatched &&
        pending.state === "sent" &&
        evidence.acceptedAttempt !== undefined &&
        evidence.acceptedAttempt === pending.attempt &&
        evidence.attemptGeneration ===
          this.generations.get(pending.operationId) &&
        this.ownSendCurrent(evidence) &&
        evidence.snapshot === JSON.stringify(item)
      )
        return true;
      const state =
        item.dispatched === false
          ? "failed"
          : item.deliveryVersion === 2 &&
              (item.state === "sent" || item.state === "failed")
            ? item.state
            : "sending";
      const exact =
        state === pending.state &&
        (item.attempt ?? undefined) === pending.attempt &&
        (item.retryAfter ?? undefined) === pending.retryAfter;
      // A receipt may update memory even when saving it failed. Only accept a
      // matching earlier dispatched record with no evidence of a newer retry.
      const beforeReceipt =
        item.deliveryVersion === 2 &&
        item.state === "sending" &&
        item.dispatched === true &&
        item.retryAfter === undefined &&
        pending.retryAfter === undefined &&
        pending.state === "sent" &&
        Number.isSafeInteger(pending.attempt) &&
        pending.attempt! > 0 &&
        (item.attempt === undefined ||
          (Number.isSafeInteger(item.attempt) &&
            (item.attempt as number) > 0 &&
            (item.attempt as number) <= pending.attempt!));
      return (
        item.dispatched !== false &&
        (exact || beforeReceipt) &&
        identity(item) === identity(pending)
      );
    };
    const removed = this.pending.filter(
      (p) =>
        observed.has(p.operationId) &&
        this.canRetire(p) &&
        !journal.some(
          (item) => item?.operationId === p.operationId && !matches(item, p),
        ),
    );
    if (!removed.length) return "unchanged";
    const byId = new Map(removed.map((p) => [p.operationId, p]));
    const remaining = journal.filter((item) => {
      const prior =
        item && typeof item.operationId === "string"
          ? byId.get(item.operationId)
          : undefined;
      return !prior || !matches(item, prior);
    });
    try {
      if (remaining.length !== journal.length)
        this.storage.setItem(this.storageKey, JSON.stringify(remaining));
    } catch {
      this.error = "无法保存发送状态，请保持此页面打开。";
      return "retry";
    }
    this.pending = this.pending.filter((p) => !byId.has(p.operationId));
    for (const pending of removed) {
      this.ownSends.delete(pending.operationId);
      if (
        !this.localPreviews.some(
          (preview) =>
            preview.sessionId === sessionId &&
            preview.operationId === pending.operationId,
        )
      ) {
        this.retirements.get(pending.operationId)?.();
        this.retirements.delete(pending.operationId);
      }
      this.originals.delete(pending.operationId);
      this.fileOriginals.delete(pending.operationId);
    }
    if (
      this.error === "无法读取上次发送状态，请先检查聊天记录。" ||
      this.error === "无法保存发送状态，请保持此页面打开。"
    )
      this.error = "";
    this.syncPendingWatch();
    return "retired";
  }
  private retireObserved() {
    if (this.timeline) return;
    const observed = new Map(
      [...this.older, ...(this.view?.messages ?? [])]
        .filter((message) => message.role === "user")
        .map((message) => [message.operationId, message]),
    );
    this.pending = this.pending.filter((pending) => {
      const message = observed.get(pending.operationId);
      if (!message || pending.state !== "sent") return true;
      if (
        !this.localPreviews.some(
          (preview) =>
            preview.sessionId === this.view?.sessionId &&
            preview.operationId === pending.operationId,
        )
      ) {
        this.retirements.get(pending.operationId)?.();
        this.retirements.delete(pending.operationId);
      }
      this.originals.delete(pending.operationId);
      this.fileOriginals.delete(pending.operationId);
      if (!this.historySources.has(message.id))
        this.unconfirmedInputs.add(pending.operationId);
      return false;
    });
  }
  releasePreviews(sessionId: string, operationId: string): boolean {
    if (
      this.view?.sessionId !== sessionId ||
      this.pending.some((item) => item.operationId === operationId)
    )
      return false;
    const retained = this.localPreviews.filter(
      (item) =>
        item.sessionId === sessionId && item.operationId === operationId,
    );
    if (!retained.length) return false;
    this.localPreviews = this.localPreviews.filter(
      (item) =>
        item.sessionId !== sessionId || item.operationId !== operationId,
    );
    this.retirements.get(operationId)?.();
    this.retirements.delete(operationId);
    this.changed();
    return true;
  }
  recheckPending() {
    void this.reconcile().catch(() => {});
  }
  private async reconcile() {
    const client = this.client,
      sessionId = this.view?.sessionId;
    const sessionGeneration = this.sessionGeneration;
    if (!client || !sessionId) return;
    await Promise.all(
      this.pending.map(async (input) => {
        const id = input.operationId;
        if (
          input.state !== "sending" ||
          input.dispatched === false ||
          this.checks.has(id) ||
          this.inFlight.has(id)
        )
          return;
        const generation = this.generations.get(id) ?? 0;
        this.checks.add(id);
        try {
          const receipt = await client.lookup(id);
          if (
            receipt &&
            this.client === client &&
            this.sessionGeneration === sessionGeneration &&
            this.view?.sessionId === sessionId &&
            (this.generations.get(id) ?? 0) === generation
          )
            this.applyReceipt(receipt);
        } finally {
          if (this.sessionGeneration === sessionGeneration)
            this.checks.delete(id);
        }
      }),
    );
  }
  private submission(input: PendingSend): Submission {
    return {
      operationId: input.operationId,
      text: input.text,
      ...(input.images ? { images: input.images } : {}),
      ...(input.files ? { files: input.files } : {}),
    };
  }
  async retryFailed(id: string) {
    const input = this.pending.find((p) => p.operationId === id);
    const client = this.client,
      sessionId = this.view?.sessionId;
    if (
      !input ||
      input.state !== "failed" ||
      !client ||
      !sessionId ||
      this.inFlight.has(id)
    )
      return;
    if (
      input.dispatched === false &&
      (input.localFileCount || input.localImageCount || input.stickerInput)
    ) {
      const originals = this.originals.get(id);
      const files = this.fileOriginals.get(id);
      if (input.localFileCount && !files) {
        this.setError(new ChatCapacityError(FILE_RESELECT_ERROR,
          "原文件不可用，请删除这条消息后重新选择文件发送。"));
        this.changed();
        return;
      }
      if (input.localImageCount && !originals && !input.stickerInput) {
        this.error = "原图片不可用，请删除这条消息后重新选择图片发送。";
        this.changed();
        return;
      }
      try {
        await this.send(
          input.text,
          this.retirements.get(id),
          originals ?? [],
          input,
          input.stickerInput,
          files ?? [],
        );
      } catch (error) {
        this.setError(error);
        this.changed();
      }
      return;
    }
    const sessionGeneration = this.sessionGeneration;
    const generation = (this.generations.get(id) ?? 0) + 1;
    this.generations.set(id, generation);
    this.beginOwnSend(id, generation, true);
    this.inFlight.add(id);
    this.pending = this.pending.map((p) =>
      p === input ? { ...p, state: "sending", dispatched: true, ...(p.attempt ? { retryAfter: p.attempt } : {}) } : p,
    );
    this.error = "";
    this.save();
    this.changed();
    try {
      this.markOwnDispatched(id, generation);
      const receipt = await client.submit(this.submission(input));
      if (
        this.sessionGeneration === sessionGeneration &&
        this.view?.sessionId === sessionId &&
        (this.generations.get(id) ?? 0) === generation &&
        !this.closed
      )
        this.applyReceipt(receipt);
    } catch {
      // The outcome is unknown; only a later explicit receipt can settle it.
    } finally {
      if (
        this.sessionGeneration === sessionGeneration &&
        (this.generations.get(id) ?? 0) === generation
      ) {
        this.inFlight.delete(id);
        this.syncPendingWatch();
        if (!this.closed) this.changed();
        if (this.client) void this.reconcile().catch(() => {});
      }
    }
  }
  async deleteFailed(id: string) {
    const input = this.pending.find((p) => p.operationId === id);
    if (!input || input.state !== "failed") return;
    this.removePending(input);
  }
  canDiscardPending(id: string) {
    return this.pending.some((p) => p.operationId === id && p.state === "sending" && p.dispatched !== false) && !this.inFlight.has(id);
  }
  discardPending(id: string) {
    if (!this.canDiscardPending(id)) return;
    const input = this.pending.find((p) => p.operationId === id);
    if (input) this.removePending(input);
  }
  private removePending(input: PendingSend) {
    const id = input.operationId;
    this.ownSends.delete(id);
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    this.pending = this.pending.filter((p) => p !== input);
    this.retirements.get(id)?.();
    this.retirements.delete(id);
    this.originals.delete(id);
    this.fileOriginals.delete(id);
    this.attachmentPreparations.get(id)?.abort();
    this.localPreviews = this.localPreviews.filter(
      (item) =>
        item.operationId !== id || item.sessionId !== this.view?.sessionId,
    );
    this.save();
    this.changed();
  }
  private discardPreview() {
    if (!this.view?.streamingReply) return;
    const { streamingReply: _, ...completed } = this.view;
    this.view = completed;
  }
  private disconnected = (error?: ChatConnectionError) => {
    if (this.closed) return;
    const wasConnected = this.connected;
    this.connected = false;
    this.retryable = error?.retryable !== false;
    if (!this.retryable) {
      if (this.errorCode) this.error = "";
      this.releaseParkedAttachments();
      for (const preparation of this.attachmentPreparations.values())
        preparation.abort();
      for (const retire of this.retirements.values())
        retire();
      this.retirements.clear();
      this.originals.clear();
      this.fileOriginals.clear();
      this.localPreviews = [];
      this.pending = this.pending.map((p) => ({
        ...p,
        previews: undefined,
        // An empty reference array must not suppress the missing-image state.
        ...(p.localImageCount && !p.images?.length
          ? { images: undefined }
          : {}),
        ...(p.dispatched === false && (p.localImageCount || p.localFileCount)
          ? { state: "failed" as const }
          : {}),
      }));
    }
    if (!this.view) this.error = "连接未能建立，请重试。";
    this.discardPreview();
    if (this.storageKey) this.save();
    if (this.compactPending) {
      this.compactGeneration++;
      this.compactPending = false;
      this.error = "对话整理结果尚未确认，请等待连接恢复后检查。";
    }
    this.relationshipGeneration++;
    this.closeStickers();
    this.client = undefined;
    this.historyEpoch++;
    this.gaps = this.gaps.map((gap) =>
      gap.status === "loading" ? { ...gap, status: "pending" } : gap,
    );
    this.historyLoadingToken = undefined;
    this.loadingOlder = false;
    this.changed();
    clearTimeout(this.timer);
    if (wasConnected && this.retryable && this.visible) void this.connect();
  };
  private async connect() {
    if (this.closed || this.connecting || this.connected || !this.visible)
      return;
    clearTimeout(this.timer);
    this.connecting = true;
    const generation = ++this.connectionGeneration;
    try {
      const url = new URL(CHAT_PATH, location.href);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(url);
      this.socket = socket;
      let initialView = false;
      const earlyReceipts: Receipt[] = [];
      const client = await openChat(
        socket,
        (view) => {
          if (!this.closed && generation === this.connectionGeneration) {
            this.observe(view);
            initialView = true;
            for (const receipt of earlyReceipts.splice(0)) this.applyReceipt(receipt);
          }
        },
        (error) => {
          if (generation === this.connectionGeneration)
            this.disconnected(error);
        },
        (receipt) => {
          if (this.closed || generation !== this.connectionGeneration) return;
          if (initialView) this.applyReceipt(receipt);
          else if (earlyReceipts.length < 100) earlyReceipts.push(receipt);
        },
      );
      if (
        this.closed ||
        generation !== this.connectionGeneration ||
        socket.readyState !== 1
      ) {
        client.close();
        return;
      }
      this.client = client;
      this.connected = true;
      this.retryFailures = 0;
      this.connecting = false;
      this.panelRevision++;
      void this.refreshRelationship();
      if (!this.error.includes("整理结果尚未确认")) this.error = "";
      this.changed();
      await this.reconcile().catch(() => {});
    } catch (error) {
      if (generation === this.connectionGeneration && !this.closed)
        this.disconnected(
          error instanceof ChatConnectionError ? error : undefined,
        );
    } finally {
      if (generation === this.connectionGeneration) {
        this.connecting = false;
        if (!this.connected) this.scheduleReconnect();
      }
    }
  }
  private applyReceipt(receipt: Receipt) {
    const pending = this.pending.find(
      (p) => p.operationId === receipt.operationId,
    );
    if (!pending || pending.state === "sent") return;
    if ((pending.attempt && receipt.attempt < pending.attempt) ||
        (pending.retryAfter && receipt.attempt <= pending.retryAfter)) return;
    const evidence = this.ownSends.get(receipt.operationId);
    if (
      evidence &&
      evidence.dispatched &&
      evidence.attemptGeneration ===
        this.generations.get(receipt.operationId) &&
      evidence.sessionGeneration === this.sessionGeneration &&
      (!evidence.scope || this.ownSendCurrent(evidence))
    )
      evidence.acceptedAttempt =
        receipt.state === "submitted" ? receipt.attempt : undefined;
    // A definitive result settles this attempt even if its original RPC reply
    // is delayed; a retry gets a new local generation before dispatch.
    this.inFlight.delete(receipt.operationId);
    this.pending = this.pending.map((p) =>
      p === pending
        ? { ...p, attempt: receipt.attempt, retryAfter: undefined, state: receipt.state === "submitted" ? "sent" : "failed" }
        : p,
    );
    if (receipt.state === "failed")
      this.error = receipt.error || "发送失败，请重试或删除这条消息。";
    this.retireObserved();
    this.save();
    this.changed();
  }
  async compact() {
    const client = this.client,
      sessionId = this.view?.sessionId;
    if (!client || !sessionId) {
      this.recover();
      throw new Error("连接已断开");
    }
    if (
      this.compactPending ||
      this.view?.activeTurnId ||
      this.view?.compaction?.status === "running"
    )
      throw new Error("请等待当前工作完成后整理对话。");
    const generation = ++this.compactGeneration;
    this.compactPending = true;
    this.error = "";
    this.changed();
    const current = () =>
      !this.closed &&
      this.client === client &&
      this.view?.sessionId === sessionId &&
      generation === this.compactGeneration;
    try {
      const result = await client.compact({ sessionId });
      if (!current()) throw new Error("连接已改变，请检查对话整理状态。");
      if (!result.accepted) throw new Error("请等待当前工作完成后整理对话。");
    } catch (error) {
      if (current()) {
        this.error =
          error instanceof Error && error.message.includes("等待当前")
            ? error.message
            : "对话整理结果尚未确认，请检查当前状态。";
        this.changed();
      }
      throw error;
    } finally {
      if (current()) {
        this.compactPending = false;
        this.changed();
      }
    }
  }
  async send(
    text: string,
    retired?: () => void,
    images: readonly CompanionImageDraft[] = [],
    previous?: PendingSend,
    stickerInput?: StickerIdentity,
    files: readonly ChatFileDraft[] = [],
  ) {
    if (text === "/compact") {
      if (images.length || files.length)
        throw new Error("compact-with-attachments");
      await this.compact();
      retired?.();
      return;
    }
    if (this.compactPending || this.view?.compaction?.status === "running")
      throw new Error("请等待对话整理完成。");
    const client = this.client,
      sessionId = this.view?.sessionId;
    if (!client || !sessionId) {
      this.recover();
      throw new Error("连接已断开");
    }
    if (this.pending.length >= 20 && !previous) {
      if (images.length || files.length)
        throw new ChatCapacityError(
          PENDING_MESSAGE_CAPACITY_ERROR,
          "当前会话的待确认消息已达上限，请先处理这些消息后再重试。",
        );
      throw new Error("请先核对尚未确认的消息");
    }
    const replacingRetained =
      previous &&
      !this.attachmentPreparations.has(previous.operationId) &&
      (this.originals.has(previous.operationId) ||
        this.fileOriginals.has(previous.operationId));
    if (
      (images.length || files.length) &&
      this.retainedAttachmentCount() - (replacingRetained ? 1 : 0) >=
        MAX_RETAINED_ATTACHMENT_OPERATIONS
    )
      throw new ChatCapacityError(
        ATTACHMENT_CAPACITY_ERROR,
        ATTACHMENT_CAPACITY_MESSAGE,
      );
    const operationId = previous?.dispatched === false && files.length
      ? crypto.randomUUID()
      : previous?.operationId ?? crypto.randomUUID();
    const sendGeneration = (this.generations.get(operationId) ?? 0) + 1;
    if (previous && previous.operationId !== operationId)
      this.ownSends.delete(previous.operationId);
    this.generations.set(operationId, sendGeneration);
    this.beginOwnSend(operationId, sendGeneration);
    const stickerGeneration = this.stickerGeneration;
    const sessionGeneration = this.sessionGeneration;
    const current = () =>
      this.sessionGeneration === sessionGeneration &&
      this.client === client &&
      this.view?.sessionId === sessionId &&
      !this.closed;
    const pending: PendingSend = {
      operationId,
      logicalId: previous?.logicalId ?? previous?.operationId ?? operationId,
      dispatched: false,
      localImageCount: stickerInput ? 1 : images.length,
      localFileCount: files.length,
      ...(files.length
        ? {
            fileDrafts: files.map(({ id, file }) => ({
              id,
              name: file.name,
              size: file.size,
            })),
          }
        : {}),
      ...(stickerInput ? { stickerInput } : {}),
      text,
      createdAt: Date.now(),
      state: "sending",
      ...(images.length
        ? {
            previews: images.map((draft) => ({
              id: draft.id,
              name: draft.file.name,
              previewUrl: draft.previewUrl,
            })),
          }
        : {}),
    };
    this.pending = [...this.pending.filter((p) => p !== previous), pending];
    if (previous) {
      this.originals.delete(previous.operationId);
      this.fileOriginals.delete(previous.operationId);
      this.retirements.delete(previous.operationId);
      this.localPreviews = this.localPreviews.filter(
        (item) =>
          item.sessionId !== sessionId ||
          item.operationId !== previous.operationId,
      );
    }
    const preparation =
      images.length || files.length ? new AbortController() : undefined;
    if (preparation) this.attachmentPreparations.set(operationId, preparation);
    if (images.length) this.originals.set(operationId, images);
    if (files.length) this.fileOriginals.set(operationId, files);
    if (retired) this.retirements.set(operationId, retired);
    this.inFlight.add(operationId);
    this.error = "";
    this.save();
    this.changed();
    let submitted = false;
    const sameSession = () =>
      this.sessionGeneration === sessionGeneration &&
      this.view?.sessionId === sessionId &&
      (this.generations.get(operationId) ?? 0) === sendGeneration &&
      !this.closed &&
      (submitted ||
        !stickerInput ||
        (this.client === client &&
          this.stickerGeneration === stickerGeneration));
    try {
      let refs: Submission["images"];
      if (stickerInput) {
        const stageCurrent = () =>
          current() && this.stickerGeneration === stickerGeneration;
        const stickers = new StickerClient(sessionId, stageCurrent);
        stickers.onAuthorizationLost((status) => {
          if (!stageCurrent()) return;
          for (const picker of [...this.stickerClients]) {
            if (!stageCurrent()) break;
            picker.revokeAuthorization(status);
          }
        });
        try {
          refs = [
            await stickers.stage({
              sessionId,
              operationId,
              sticker: stickerInput,
            }),
          ];
        } finally {
          stickers.close();
        }
      } else if (images.length) {
        const limits = this.view!.capabilities.images;
        if (!limits) throw new Error("图片暂不可用");
        const upload = await preparePhotoUploads(
          sessionId,
          operationId,
          images,
          limits,
        );
        if (!current()) throw new Error("连接已改变，请重新发送");
        const response = await fetch(new URL(UPLOAD_PATH, location.href), {
          method: "POST",
          credentials: "same-origin",
          signal: preparation?.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(upload),
        });
        if (!response.ok) throw new Error("图片上传失败，请重试。");
        const result = validateUploadResult(await response.json(), upload);
        if (!current()) throw new Error("连接已改变，请重新发送");
        this.localPreviews = [
          ...this.localPreviews,
          ...result.images.map((item, order) => ({
            sessionId,
            operationId,
            draftId: item.id,
            order,
            attachmentId: item.ref.attachmentId,
            previewUrl: images[order]!.previewUrl,
          })),
        ];
        refs = result.images.map((item) => item.ref);
      }
      let fileRefs: Submission["files"];
      if (files.length) {
        const limits = this.view!.capabilities.files;
        if (!limits) throw new Error("文件暂不可用");
        const result = await streamFileUploads(
          sessionId,
          operationId,
          files,
          limits,
          current,
          preparation?.signal,
        ).catch((error: unknown) => {
          if (!current()) throw error;
          throw new Error("文件上传失败，请重试。");
        });
        if (!current()) throw new Error("连接已改变，请重新发送");
        fileRefs = result.files.map((item) => item.ref);
      }
      if (!current()) throw new Error("连接已改变，请重新发送");
      const input = validateSubmission({
        operationId,
        text,
        ...(refs ? { images: refs } : {}),
        ...(fileRefs ? { files: fileRefs } : {}),
      });
      this.pending = this.pending.map((p) =>
        p.operationId === operationId
          ? { ...p, ...input, dispatched: true }
          : p,
      );
      this.save();
      this.changed();
      submitted = true;
      this.attachmentPreparations.delete(operationId);
      this.markOwnDispatched(operationId, sendGeneration);
      const receipt = await client.submit(input);
      if (sameSession()) this.applyReceipt(receipt);
    } catch (error) {
      if (!submitted) {
        if (this.ownSends.get(operationId)?.attemptGeneration === sendGeneration)
          this.ownSends.delete(operationId);
        if (sameSession()) {
          this.pending = this.pending.map((p) =>
            p.operationId === operationId
              ? { ...p, state: "failed", dispatched: false }
              : p,
          );
          this.error =
            error instanceof Error ? error.message : "消息未发送，请重试。";
          this.save();
          this.changed();
        }
      } else if (sameSession()) {
        // A transport error cannot undo durable admission or native observation.
        this.save();
        this.changed();
      }
    } finally {
      if (this.attachmentPreparations.get(operationId) === preparation)
        this.attachmentPreparations.delete(operationId);
      if ((this.generations.get(operationId) ?? 0) === sendGeneration) {
        this.inFlight.delete(operationId);
        this.syncPendingWatch();
        if (!this.closed) this.changed();
      }
      if (
        sameSession() &&
        this.client &&
        this.pending.some(
          (p) => p.operationId === operationId && p.state === "sending",
        )
      )
        void this.reconcile().catch(() => {});
    }
  }
  async stop() {
    const turn = this.view?.activeTurnId;
    if (!this.client) this.recover();
    if (!this.client || !turn) return;
    try {
      await this.client.stop(turn);
      await this.reconcile().catch(() => {
        this.error = "部分消息尚未核对，连接恢复后会继续核对。";
        this.changed();
      });
    } catch {
      this.error = "停止结果尚未确认，请等待连接恢复。";
      this.changed();
    }
  }
  private async readOlder(
    client: NonNullable<ChatController["client"]>,
    sessionId: string,
    before: string,
    current: () => boolean,
  ) {
    const page = await client.historySync({ kind: "older", sessionId, before });
    if (!current()) return;
    if (page.kind === "older") {
      return {
        messages: page.records.map(({ message }) => message),
        before: page.before,
        historyId: page.historyId,
      };
    }
    if (page.kind !== "resyncRequired")
      throw new Error("Unexpected history result");

    const start = await client.historySync({ kind: "start", sessionId });
    if (!current()) return;
    if (start.kind !== "start") throw new Error("Unexpected history result");
    const messages = start.records.map(({ message }) => message);
    const live = this.view?.messages ?? [];
    // The oldest live message anchors which snapshot records may be prepended.
    const firstLive = live[0];
    const prefixEnd = firstLive
      ? messages.findIndex(({ id }) => id === firstLive.id)
      : messages.length;
    const emptyHistory =
      messages.length === 0 &&
      start.before === null &&
      live.every(({ textState }) => textState === "streaming");
    if (prefixEnd < 0 && !emptyHistory) {
      // A short snapshot can start inside the live window. Its continuation
      // can still reach earlier history, with duplicate live records filtered.
      let matched = 0;
      for (const { id } of live) {
        if (id === messages[matched]?.id) matched++;
      }
      if (!matched || matched !== messages.length) {
        throw new Error("History snapshot does not join the live window");
      }
    }
    const older = messages.slice(0, Math.max(0, prefixEnd));
    const liveIds = new Set(live.map(({ id }) => id));
    if (older.some(({ id }) => liveIds.has(id)))
      throw new Error("History snapshot does not join the live window");
    // Returned records prove the generation; later contiguous live evictions
    // remain observations, not proof that those messages are finalized.
    // A matching live ID alone says nothing about an older rewritten prefix.
    const canRetain = (message: ChatMessage) => {
      const source = this.historySources.get(message.id);
      return (
        (source !== undefined &&
          JSON.stringify(source) === JSON.stringify(message)) ||
        this.historyObserved.has(message.id)
      );
    };
    let retainedStart = this.older.length;
    while (retainedStart && canRetain(this.older[retainedStart - 1]!))
      retainedStart--;
    const preserve =
      start.before !== null &&
      this.historyId === start.historyId &&
      !this.gaps.length &&
      (this.older.length === 0 || retainedStart < this.older.length);
    // A previously observed but unproved suffix can separate a proved range
    // from the live window. Keep the range behind the existing gap mechanism.
    let gapEnd = retainedStart;
    while (gapEnd && !canRetain(this.older[gapEnd - 1]!)) gapEnd--;
    let gapStart = gapEnd;
    while (gapStart && canRetain(this.older[gapStart - 1]!)) gapStart--;
    const gapCandidate =
      start.before !== null &&
      this.historyId === start.historyId &&
      !this.gaps.length &&
      gapEnd > gapStart &&
      live.length > 0;
    const snapshotStart = this.older.findIndex(
      ({ id }) => id === messages[0]?.id,
    );
    // A contiguous snapshot reaching the first unproved message or the
    // retained left boundary already covers the separation.
    const covered =
      gapCandidate &&
      ((snapshotStart >= 0 && snapshotStart <= gapEnd) ||
        messages.some(({ id }) => id === this.older[gapEnd - 1]!.id));
    const rejoin = gapCandidate && !covered;
    const snapshotIds = new Set(older.map(({ id }) => id));
    const retained = preserve || gapCandidate
      ? [
          ...(gapCandidate ? this.older.slice(gapStart, gapEnd) : []),
          ...(preserve ? this.older.slice(retainedStart) : []),
        ].filter(({ id }) => !snapshotIds.has(id) && !liveIds.has(id))
      : [];
    this.historyEpoch++;
    this.historyLoadingToken = undefined;
    this.loadingOlder = false;
    this.gaps = rejoin
      ? [
          {
            id: ++this.nextGapId,
            afterId: this.older[gapEnd - 1]!.id,
            beforeId:
              retained[this.older.slice(gapStart, gapEnd).length]?.id ??
              older[0]?.id ??
              live[0]!.id,
            cursor: start.before,
            visited: new Set([start.before!]),
            status: "pending",
            resumeOlder: true,
          },
        ]
      : [];
    this.older = [...retained, ...older];
    this.before = rejoin ? null : start.before;
    this.historyRead = true;
    this.historyJoinAnchor =
      (preserve || covered) && !rejoin ? messages[0]?.id : undefined;
    if (!preserve && !gapCandidate) {
      this.historySources.clear();
      this.historyObserved.clear();
    }
    this.noteHistory(messages, start.historyId);
    this.retireObserved();
    this.save();
    this.historySyncFailed = false;
    if (this.error === "加载历史失败，请重试。") this.error = "";
    this.changed();
  }
  async loadOlder() {
    if (this.timeline) {
      await this.timeline.loadOlder();
      return;
    }
    const client = this.client,
      sessionId = this.view?.sessionId,
      before = this.before,
      epoch = this.historyEpoch,
      token = Symbol();
    if (!client || !sessionId || !before || this.loadingOlder) return;
    const current = () =>
      !this.closed &&
      this.client === client &&
      this.view?.sessionId === sessionId &&
      this.historyEpoch === epoch;
    this.historyLoadingToken = token;
    this.loadingOlder = true;
    this.changed();
    try {
      const page = await this.readOlder(client, sessionId, before, current);
      if (!page || !current()) return;
      if (this.historyId && this.historyId !== page.historyId)
        throw new Error("History generation changed");
      const liveIds = new Set(this.view?.messages.map((message) => message.id));
      if (this.historyJoinAnchor) {
        const anchor = this.older.findIndex(
          ({ id }) => id === this.historyJoinAnchor,
        );
        if (anchor < 0 && !liveIds.has(this.historyJoinAnchor))
          throw new Error("History boundary is no longer retained");
        const at = anchor < 0 ? this.older.length : anchor;
        const pageIds = new Set(page.messages.map(({ id }) => id));
        const retained = (message: ChatMessage) =>
          !pageIds.has(message.id) && !liveIds.has(message.id);
        this.older = [
          ...this.older.slice(0, at).filter(retained),
          ...page.messages.filter(({ id }) => !liveIds.has(id)),
          ...this.older.slice(at).filter(retained),
        ];
        this.historyJoinAnchor = page.messages[0]?.id ?? this.historyJoinAnchor;
      } else {
        this.older = [
          ...new Map(
            [...page.messages, ...this.older]
              .filter((message) => !liveIds.has(message.id))
              .map((message) => [message.id, message]),
          ).values(),
        ];
      }
      this.noteHistory(page.messages, page.historyId);
      this.retireObserved();
      this.save();
      this.before = page.before;
      this.historyRead = true;
      this.historySyncFailed = false;
      if (this.error === "加载历史失败，请重试。") this.error = "";
    } catch {
      if (current()) {
        this.historySyncFailed = true;
        this.error = "加载历史失败，请重试。";
      }
    } finally {
      if (this.historyLoadingToken === token) {
        this.historyLoadingToken = undefined;
        this.loadingOlder = false;
        this.changed();
      }
    }
  }
  /** Fill one page of a gap on demand. */
  async fillGap(id: number) {
    if (this.timeline) return;
    const gap = this.gaps.find((item) => item.id === id);
    const client = this.client,
      session = this.view?.sessionId,
      epoch = this.historyEpoch;
    if (
      !gap ||
      gap.status === "loading" ||
      gap.status === "unavailable" ||
      !gap.cursor ||
      !client ||
      !session ||
      this.closed
    )
      return;
    // Match the host's bounded concurrent history limit; expose overload for retry.
    if (this.gaps.filter((item) => item.status === "loading").length >= 8) {
      this.gaps = this.gaps.map((item) =>
        item.id === id ? { ...item, status: "error" } : item,
      );
      this.changed();
      return;
    }
    const cursor = gap.cursor;
    const current = () =>
      !this.closed &&
      this.client === client &&
      this.historyEpoch === epoch &&
      this.view?.sessionId === session &&
      this.gaps.some(
        (item) =>
          item.id === id && item.cursor === cursor && item.status === "loading",
      );
    const update = (patch: Partial<GapState>) => {
      this.gaps = this.gaps.map((item) =>
        item.id === id ? { ...item, ...patch } : item,
      );
      this.changed();
    };
    update({ status: "loading" });
    try {
      const page = await this.readOlder(client, session, cursor, current);
      if (!page || !current()) return;
      if (this.historyId && this.historyId !== page.historyId)
        throw new Error("History generation changed");
      const anchor = this.older.findIndex((item) => item.id === gap.afterId);
      if (anchor < 0) {
        update({ status: "error" });
        return;
      }
      const boundary = page.messages.findIndex(
        (item) => item.id === gap.afterId,
      );
      let preceding: ChatMessage[] = [];
      if (boundary >= 0 && gap.resumeOlder) {
        const retainedIds = new Set(this.older.map(({ id }) => id));
        const firstRetained = page.messages.findIndex(({ id }) =>
          retainedIds.has(id),
        );
        preceding = page.messages.slice(0, firstRetained);
      }
      const known = new Map(
        [...this.older, ...(this.view?.messages ?? [])].map((item, index) => [
          item.id,
          index,
        ]),
      );
      const candidates =
        boundary < 0 ? page.messages : page.messages.slice(boundary + 1);
      const fresh: ChatMessage[] = [];
      let overlap = false,
        lastKnown = anchor;
      for (const item of candidates) {
        const position = known.get(item.id);
        if (position === undefined) {
          if (overlap) {
            update({ status: "error" });
            return;
          }
          fresh.push(item);
        } else {
          if (position <= lastKnown) {
            update({ status: "error" });
            return;
          }
          overlap = true;
          lastKnown = position;
        }
      }
      if (boundary < 0 && (!page.before || gap.visited.has(page.before))) {
        update({ status: "unavailable" });
        return;
      }
      this.older = [
        ...preceding,
        ...this.older.slice(0, anchor + 1),
        ...fresh,
        ...this.older.slice(anchor + 1),
      ];
      this.noteHistory(page.messages, page.historyId);
      if (boundary >= 0) {
        this.gaps = this.gaps.filter((item) => item.id !== id);
        if (gap.resumeOlder) {
          this.before = page.before;
          this.historyJoinAnchor = page.messages[0]?.id;
        }
      } else
        this.gaps = this.gaps.map((item) =>
          item.id === id
            ? {
                ...item,
                beforeId: fresh[0]?.id ?? item.beforeId,
                cursor: page.before,
                visited: new Set([...item.visited, page.before!]),
                status: "pending",
              }
            : item,
        );
      this.retireObserved();
      this.save();
      this.changed();
    } catch {
      if (current()) update({ status: "error" });
    }
  }
}
