import type { ChatMessage, ChatView } from "@lamplit/contracts";
import { storedChatMessage, type LocalTimeline } from "./timeline";

export type DisplayMessage = ChatMessage & {
  rowKey: string;
  publishedSegment?: true;
};

function replyKey(sessionId: string, id: string, index: number) {
  return JSON.stringify(["reply", sessionId, id, index]);
}

/** The local page owns history and ordering. Chord can supply live reply ranges
 * ahead of the replica, with the same render identity as their stored rows. */
export class LocalChatDisplay {
  private storeId?: string;
  private replies = new Map<string, ChatMessage>();

  messages(
    timeline: LocalTimeline | undefined,
    live?: ChatView,
  ): DisplayMessage[] {
    const storeId = timeline?.scopeConfirmed
      ? timeline.scope?.storeId
      : undefined;
    if (
      this.storeId !== storeId ||
      (live && live.sessionId !== timeline?.sessionId)
    )
      this.replies.clear();
    this.storeId = storeId;
    if (!timeline) return [];
    const messages: DisplayMessage[] = [];
    const latest = new Map<string, number>();
    for (const row of timeline.rows) {
      const message = storedChatMessage(row);
      if (row.segmentIndex >= 0) {
        latest.set(row.messageId, row.segmentIndex);
        messages.push({
          ...message,
          rowKey: replyKey(row.sessionId, row.messageId, row.segmentIndex),
          publishedSegment: true,
        });
      } else {
        messages.push({ ...message, rowKey: message.id });
      }
    }
    if (!storeId || (live && live.sessionId !== timeline.sessionId))
      return messages;
    const observed = new Set<string>();
    for (const message of live?.messages ?? []) {
      if (
        message.role === "agent" &&
        (message.textState === "streaming" || this.replies.has(message.id))
      ) {
        this.replies.set(message.id, message);
        observed.add(message.id);
      }
    }
    const preview = live?.streamingReply;
    if (preview && !observed.has(preview.id)) {
      this.replies.set(preview.id, {
        ...preview,
        role: "agent",
        operationId: null,
        textState: "streaming",
      });
      observed.add(preview.id);
    }
    for (const stream of this.replies.values()) {
      if (stream.textState === "streaming" && !observed.has(stream.id)) {
        this.replies.delete(stream.id);
        continue;
      }
      const last = latest.get(stream.id) ?? -1;
      const ends = stream.ends ?? [];
      const extra: DisplayMessage[] = [];
      for (let i = last + 1; i < ends.length; i++) {
        extra.push({
          ...stream,
          text: stream.text.slice(i ? ends[i - 1] : 0, ends[i]),
          ends: undefined,
          images: i === 0 ? stream.images : undefined,
          files: i === 0 ? stream.files : undefined,
          thinking: i === 0 ? stream.thinking : undefined,
          rowKey: replyKey(timeline.sessionId, stream.id, i),
          publishedSegment: true,
        });
      }
      if (!extra.length) {
        if (stream.textState !== "streaming" && timeline.previewCovered)
          this.replies.delete(stream.id);
        continue;
      }
      const preceding = messages.findLastIndex((m) => m.id === stream.id);
      const following =
        preceding >= 0
          ? preceding + 1
          : messages.findIndex((m) => m.createdAt > stream.createdAt);
      messages.splice(following < 0 ? messages.length : following, 0, ...extra);
    }
    return messages;
  }
}
