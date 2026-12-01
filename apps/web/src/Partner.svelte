<script lang="ts">
  import {
    APPEARANCE_PATH,
    chatImageThumbnailUrl,
    validateChatAppearance,
    type ChatAppearance,
    mediaUrl,
  } from "@lamplit/contracts";
  import { affinityStage } from "./lib/companion/domain.ts";
  import { getContext, onMount } from "svelte";
  import Companion from "./lib/companion/client/Companion.svelte";
  import { route } from "./router.ts";
  import { CompanionNotifications } from "./lib/companion/client/notifications.ts";
  import { makeBrowserTimeline } from "./lib/cfl-livestore/browser";
  import { LocalChatDisplay, type DisplayMessage } from "./lib/cfl-livestore/display";
  import { ChatController } from "./lib/chat-controller.ts";
  import type {
    CompanionProjection,
    TimelineMessageUnit,
  } from "./lib/companion/projection.ts";
  import type { CompanionActions } from "./lib/companion/client/companion-bridge.ts";
  import { CompanionPreControllerError } from "./lib/companion/client/admission.ts";
  import { companionTranslate } from "./lib/companion/client/locale.ts";
  import {
    initialPreferences,
    resolveScheme,
    writePreference,
    LANGUAGE_STORAGE_KEY,
    APPEARANCE_STORAGE_KEY,
    type CompanionLanguage,
    type CompanionAppearance,
  } from "./lib/companion/client/preferences.ts";
  let revision = $state(0);
  let backgroundVersion = $state(0);
  let refreshBackgrounds = $state<() => Promise<boolean>>(async () => false);
  let profile = $state<ChatAppearance>();
  let controller: ChatController;
  const usesLocalChat = getContext<() => boolean>("cfl-signed-in")?.() ?? false;
  const preferences = initialPreferences();
  let language = $state<CompanionLanguage>(preferences.language);
  let appearance = $state<CompanionAppearance>(preferences.appearance);
  let systemDark = $state(preferences.systemDark);
  const scheme = $derived(resolveScheme(appearance, systemDark));
  const t = $derived(companionTranslate(language));
  const stageKeys = {
    疏离: "affinity.distant",
    生疏: "affinity.unfamiliar",
    熟悉: "affinity.familiar",
    亲近: "affinity.close",
    深厚: "affinity.deep",
  } as const;
  $effect(() => {
    document.documentElement.lang = language === "zh" ? "zh-Hans" : "en";
    const dark = scheme === "dark";
    document.documentElement.classList.toggle("dark", dark);
  });
  const chatState = $derived.by(() => {
    void revision;
    return controller
      ? {
          view: controller.view,
          compactPending: controller.compactPending,
          older: controller.older,
          timeline: controller.localTimeline,
          durable: controller.localTimelineDurable,
          pending: controller.pending,
          localPreviews: controller.localPreviews,
          connected: controller.connected,
          before: controller.before,
          loadingOlder: controller.loadingOlder,
          historyGaps: controller.historyGaps,
          historySyncFailed: controller.historySyncFailed,
          error: controller.error,
          errorCode: controller.errorCode,
          relationship: controller.relationship,
          history: controller.relationshipHistory,
          relationshipStatus: controller.relationshipStatus,
          loadingEarlier: controller.loadingRelationshipHistory,
          panelRevision: controller.panelRevision,
        }
      : undefined;
  });
  const localChatDisplay = usesLocalChat ? new LocalChatDisplay() : undefined;
  const messages = $derived.by((): DisplayMessage[] => {
    if (localChatDisplay)
      return localChatDisplay.messages(chatState?.timeline, chatState?.connected ? chatState.view : undefined);
    const history = [...(chatState?.older ?? []), ...(chatState?.view?.messages ?? [])];
    return [...new Map(history.map((m) => [m.id, m])).values()].map((m) => ({ ...m, rowKey: m.id }));
  });
  const readiness = $derived(
    (chatState?.view || chatState?.timeline?.rows.length || chatState?.durable) ? "ready" : chatState?.error ? "error" : "loading",
  );
  // Keep optimistic sends at their original point until the server supplies
  // their authoritative position. Keys survive a retry's new operation ID.
  const pendingAnchors = new Map<string, {
    sessionId: string;
    after: string | null;
    predecessor?: { logicalId: string; operationId: string };
  }>();
  const projection = $derived.by((): CompanionProjection => {
    const view = chatState?.view;
    const pending = chatState?.pending ?? [];
    const previews = chatState?.localPreviews ?? [];
    const active = new Set(pending.map((p) => p.logicalId ?? p.operationId));
    for (const [key, anchor] of pendingAnchors) {
      if (anchor.sessionId !== view?.sessionId || !active.has(key)) pendingAnchors.delete(key);
    }
    // A live item alone does not confirm delivery; keep the local bubble until
    // its receipt establishes that the native host accepted it.
    const visible = messages.filter((message) => !pending.some(
      (p) => p.operationId === message.operationId && p.state !== "sent",
    ));
    const units: TimelineMessageUnit[] = visible.map((m) => {
      const local = previews.filter((preview) =>
        preview.sessionId === view?.sessionId && preview.operationId === m.operationId,
      );
      const unitId = local.length ? `local:${local[0]!.draftId}` : m.rowKey;
      const mediaId = m.imageState ? `${m.id}:image:` : undefined;
      return {
        id: unitId,
        sourceId: m.id,
        answer: m.role === "agent" && !m.source && !m.imageState && !m.voice && m.ui === undefined,
        streaming: m.textState === "streaming",
        thinking: m.role === "agent" ? m.thinking : undefined,
        alarm: m.source?.kind === "reminder",
        keet: m.source?.kind === "keet" ? m.source : undefined,
        matrix: m.source?.kind === "matrix" ? m.source : undefined,
        post: m.source?.kind === "post" ? m.source : undefined,
        side: m.role === "user" && !m.source ? "outgoing" : "incoming",
        time: m.createdAt,
        items: [
          ...(m.imageState && m.imageState !== "ready"
            ? [
                {
                  id: mediaId!,
                  messageKey: unitId,
                  kind: "image" as const,
                  side: "incoming" as const,
                  state:
                    m.imageState === "preparing"
                      ? ("running" as const)
                      : ("failed" as const),
                  alt: t("image.preview"),
                  ...(m.imageState === "unknown"
                    ? { error: t("image.statusUnknown") }
                    : {}),
                },
              ]
            : []),
          ...(m.images ?? []).map((image) => {
            const localImage = local.find(
              (preview) => preview.attachmentId === image.attachmentId,
            );
            return {
              id:
                mediaId ??
                (localImage
                  ? `${unitId}:${localImage.draftId}`
                  : `${m.id}:${image.attachmentId}`),
              messageKey: unitId,
              kind: "image" as const,
              side:
                m.role === "user" && !m.source
                  ? ("outgoing" as const)
                  : ("incoming" as const),
              state:
                image.availability === "available"
                  ? ("ready" as const)
                  : ("failed" as const),
              attachment: image,
              ...(localImage ? { previewUrl: localImage.previewUrl } : {}),
              alt: image.name,
            };
          }),
          ...(m.files ?? []).map((file) => ({
            id: `${m.id}:file:${file.attachmentId}`,
            messageKey: unitId,
            kind: "file" as const,
            side:
              m.role === "user" && !m.source
                ? ("outgoing" as const)
                : ("incoming" as const),
            name: file.name,
            size: file.size,
            attachment: file,
          })),
          ...(m.text
            ? [
                {
                  id: local.length ? `${unitId}:text:` : m.rowKey,
                  messageKey: unitId,
                  kind: m.role === "notice" ? "notice" : "text",
                  side:
                    m.role === "user" && !m.source ? "outgoing" : "incoming",
                  text: m.text,
                  ...(m.publishedSegment ? { publishedSegment: true } : {}),
                  ...(m.ends ? { ends: m.ends } : {}),
                },
              ]
            : []),
          ...(m.ui !== undefined
            ? [{ id: `${m.id}:ui:`, messageKey: unitId, kind: "ui" as const, side: "incoming" as const, payload: m.ui }]
            : []),
          ...(m.voice
            ? [
                {
                  id: `${m.id}:voice:`,
                  messageKey: m.id,
                  kind: "voice" as const,
                  side: "incoming" as const,
                  url: `/api/audio/${m.voice.id}.mp3`,
                  time: m.createdAt,
                },
              ]
            : []),
        ],
      } as TimelineMessageUnit;
    });
    const positions: Array<{
      kind: "message" | "pending";
      id: string;
      sourceId?: string;
    }> = visible.map((m) => ({ kind: "message", id: m.id, sourceId: m.rowKey }));
    const tails = new Map<string | null, string>();
    for (const p of pending)
      if (!visible.some((m) => m.operationId === p.operationId)) {
        // Staging has no image reference yet. Showing a missing-image bubble
        // here would falsely look like failure while the sticker is prepared.
        if (p.stickerInput && !p.images && p.state === "sending") continue;
        const logicalId = p.logicalId ?? p.operationId;
        if (!pendingAnchors.has(logicalId) && view)
          pendingAnchors.set(logicalId, {
            sessionId: view.sessionId,
            after: messages.at(-1)?.rowKey ?? null,
          });
        const unitId = p.previews?.length
          ? `local:${p.previews[0]!.id}`
          : (p.logicalId ?? p.operationId);
        const unit: TimelineMessageUnit = {
          id: unitId,
          side: "outgoing",
          time: p.createdAt,
          failed: p.state === "failed",
          removable: controller.canDiscardPending(p.operationId),
          actionId: p.operationId,
          items: [
            ...(p.previews
              ? p.previews.map((image) => ({
                  id: `${unitId}:${image.id}`,
                  messageKey: unitId,
                  kind: "image" as const,
                  side: "outgoing" as const,
                  state: "ready" as const,
                  previewUrl: image.previewUrl,
                  alt: image.name,
                }))
              : (p.images ?? []).map((image) => ({
                  id: `${p.operationId}:${image.attachmentId}`,
                  messageKey: p.logicalId ?? p.operationId,
                  kind: "image" as const,
                  side: "outgoing" as const,
                  state: "ready" as const,
                  attachment: image,
                  alt: image.name,
                }))),
            ...(!p.previews && !p.images && p.localImageCount
              ? Array.from({ length: p.localImageCount }, (_, index) => ({
                  id: `${p.operationId}:missing:${index}`,
                  messageKey: p.logicalId ?? p.operationId,
                  kind: "image" as const,
                  side: "outgoing" as const,
                  state: "failed" as const,
                  alt: t("image.failed"),
                }))
              : []),
            ...(p.files ?? p.fileDrafts ?? []).map((file, index) => ({
              id: `${unitId}:file:${index}`,
              messageKey: unitId,
              kind: "file" as const,
              side: "outgoing" as const,
              name: file.name,
              size: file.size,
              ...("attachmentId" in file ? { attachment: file } : {}),
            })),
            ...(p.text
              ? [
                  {
                    id: p.previews?.length ? `${unitId}:text:` : p.operationId,
                    messageKey: unitId,
                    kind: "text" as const,
                    side: "outgoing" as const,
                    text: p.text,
                  },
                ]
              : []),
          ],
        };
        const observed = messages.findIndex(
          (m) => m.operationId === p.operationId,
        );
        let at = units.length;
        if (observed >= 0) {
          for (const next of messages.slice(observed + 1)) {
            const index = positions.findIndex(
              (position) => position.sourceId === next.rowKey,
            );
            if (index >= 0) {
              at = index;
              break;
            }
          }
        } else {
          const anchor = pendingAnchors.get(logicalId);
          const after = anchor?.after ?? null;
          const predecessor = anchor?.predecessor;
          const previousPending = pending.find(
            (item) =>
              (item.logicalId ?? item.operationId) === predecessor?.logicalId,
          );
          if (predecessor && previousPending)
            predecessor.operationId = previousPending.operationId;
          const previousMessage =
            predecessor &&
            messages.find(
              (message) => message.operationId === predecessor.operationId,
            );
          const previousIndex = predecessor
            ? positions.findIndex(
                (position) =>
                  (position.kind === "pending" &&
                    position.id === predecessor.logicalId) ||
                  (previousMessage && position.sourceId === previousMessage.rowKey),
              )
            : -1;
          const tail = tails.get(after);
          const index = tail
            ? positions.findIndex(
                (position) =>
                  position.kind === "pending" && position.id === tail,
              )
            : positions.findIndex((position) => position.sourceId === after);
          const latestIndex = Math.max(previousIndex, index);
          at = latestIndex >= 0 ? latestIndex + 1 : after === null && !tail ? 0 : units.length;
          tails.set(after, logicalId);
        }
        units.splice(at, 0, unit);
        positions.splice(at, 0, {
          kind: "pending",
          id: logicalId,
          ...(observed >= 0 ? { sourceId: messages[observed]!.rowKey } : {}),
        });
      }
    const preview = !usesLocalChat && chatState?.connected ? view?.streamingReply : undefined;
    if (preview?.text && !messages.some((message) => message.id === preview.id)) {
      const key = preview.id;
      const position = units.findIndex(
        (unit) => (unit.time ?? 0) > preview.createdAt,
      );
      units.splice(position < 0 ? units.length : position, 0, {
        id: key,
        side: "incoming",
        time: preview.createdAt,
        answer: true,
        streaming: true,
        items: [
          {
            id: key,
            messageKey: key,
            kind: "text",
            side: "incoming",
            text: preview.text,
            ends: preview.ends,
          },
        ],
      });
    }
    const compacting =
      !!chatState?.compactPending || view?.compaction?.status === "running";
    return {
      waitingForChatSync: usesLocalChat && !(chatState?.timeline?.scopeConfirmed && chatState.durable && chatState.timeline.previewCovered),
      items: units.flatMap((u) => u.items),
      messageUnits: units,
      historyGaps: chatState?.historyGaps ?? [],
      pendingCount: chatState?.pending.length ?? 0,
      running: !!view?.activeTurnId,
      replyCompleted:
        !!view?.activeTurnId && view.replyCompletedTurnId === view.activeTurnId,
      canSubmit: !!chatState?.connected && !compacting,
      status: !chatState?.connected
        ? "offline"
        : view?.activeTurnId || compacting
          ? "working"
          : "ready",
      openState: readiness === "ready" ? "open" : readiness === "error" ? "error" : "loading",
      hasMore: usesLocalChat ? !!chatState?.durable && !!chatState.timeline?.hasOlder : !!chatState?.before,
      loadingOlder: !!chatState?.loadingOlder,
      historySyncFailed: !!chatState?.historySyncFailed,
      promptError: chatState?.error,
      promptErrorCode: chatState?.errorCode,
    };
  });
  $effect(() => {
    const state = chatState;
    if (!state?.view) return;
    const retained = new Set([
      ...messages.map((message) => message.operationId),
      ...state.pending.map((item) => item.operationId),
    ]);
    for (const operationId of new Set(
      state.localPreviews.map((item) => item.operationId),
    )) {
      if (!retained.has(operationId))
        controller.releasePreviews(state.view.sessionId, operationId);
    }
  });
  const actions: CompanionActions = {
    openStickers: () => controller.openStickers(),
    sendSticker: (sticker) => controller.sendSticker(sticker),
    async send(text, images, retire, files) {
      if (!controller?.connected)
        throw new CompanionPreControllerError("请等待连接恢复后发送文字。");
      if (controller.pending.length >= 20 && !images.length && !files?.length)
        throw new CompanionPreControllerError("请先核对尚未确认的消息。");
      const originSession = controller.view?.sessionId;
      try {
        const previous = new Set(
          controller.pending.map((p) => p.logicalId ?? p.operationId),
        );
        const predecessor = controller.pending.at(-1);
        const after = messages.at(-1)?.rowKey ?? null;
        const send = controller.send(
          text,
          retire,
          images,
          undefined,
          undefined,
          files,
        );
        for (const p of controller.pending) {
          const key = p.logicalId ?? p.operationId;
          if (!previous.has(key) && originSession)
            pendingAnchors.set(key, {
              sessionId: originSession,
              after,
              ...(predecessor
                ? {
                    predecessor: {
                      logicalId:
                        predecessor.logicalId ?? predecessor.operationId,
                      operationId: predecessor.operationId,
                    },
                  }
                : {}),
            });
        }
        await send;
      } catch (error) {
        if (controller.view?.sessionId !== originSession)
          throw new CompanionPreControllerError("会话已改变");
        controller.setError(error);
        revision += 1;
        throw new CompanionPreControllerError(controller.error, controller.errorCode);
      }
    },
    retryFailed: (key) => controller.retryFailed(key),
    deleteFailed: (key) => controller.deleteFailed(key),
    discardPending: (key) => controller.discardPending(key),
    attachmentUrl: async (attachment, variant, signal) => {
      const thumbnail = variant === "thumbnail";
      const url = thumbnail
        ? chatImageThumbnailUrl(attachment.attachmentId)
        : mediaUrl(attachment.attachmentId);
      const response = await fetch(url, {
        credentials: "same-origin",
        redirect: "error",
        signal,
      });
      if (!response.ok) throw new Error("Missing image");
      const image = await response.blob();
      if (thumbnail && (image.type !== "image/webp" || image.size === 0 || image.size > 1024 * 1024))
        throw new Error("Invalid image thumbnail");
      return URL.createObjectURL(image);
    },
    search: (input) => controller.readSearch("search", input),
    searchRead: (input) => controller.readSearch("searchRead", input),
    readPanel: (method, input) => controller.readPanel(method, input),
    refreshRelationship: (history) => controller.refreshRelationship(history),
    retryHistory: () => void controller.refreshRelationship(true),
    retryChatHistory: () => controller.retryHistory(),
    loadEarlierHistory: () => controller.loadRelationshipHistory(),
    stop: () => controller.stop(),
    loadOlder: () => controller.loadOlder(),
    fillHistoryGap: (id) => controller.fillGap(id),
  };
  onMount(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const updateScheme = () => {
      systemDark = media.matches;
    };
    updateScheme();
    media.addEventListener("change", updateScheme);
    const abort = new AbortController();
    let appearanceRequest = 0;
    refreshBackgrounds = async () => {
      const current = ++appearanceRequest;
      try {
        const response = await fetch(APPEARANCE_PATH, {
          signal: abort.signal,
          cache: "no-store",
        });
        if (!response.ok) throw new Error("Appearance unavailable");
        const value = validateChatAppearance(await response.json());
        if (abort.signal.aborted || current !== appearanceRequest) return false;
        profile = value;
        backgroundVersion += 1;
        return true;
      } catch {
        return false;
      }
    };
    void refreshBackgrounds();
    const notifications = new CompanionNotifications(window, document, () => ({
      title: profile?.companionName || controller.view?.name || "Lamplit",
      body: t("notifications.newMessage"),
    }));
    controller = new ChatController(
      () => {
        revision += 1;
      },
      localStorage,
      (view) => notifications.observe(view),
      usesLocalChat ? makeBrowserTimeline() : undefined,
    );
    revision += 1;
    controller.setVisible(!document.hidden);
    controller.start();
    const visibility = () => controller.setVisible(!document.hidden);
    const recover = () => controller.recover(false);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("online", recover);
    window.addEventListener("pageshow", recover);
    document.addEventListener("pointerdown", recover);
    document.addEventListener("keydown", recover);
    return () => {
      media.removeEventListener("change", updateScheme);
      abort.abort();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("online", recover);
      window.removeEventListener("pageshow", recover);
      document.removeEventListener("pointerdown", recover);
      document.removeEventListener("keydown", recover);
      notifications.close();
      controller.close();
    };
  });
</script>

<svelte:head
  ><title>{profile?.companionName || chatState?.view?.name || "Lamplit"}</title
  ></svelte:head
>
<Companion
  navigationPath={route.pathname}
  navigationDiaryEntry={route.params.entry}
  on:recovery={() => controller.recover()}
  {projection}
  backgrounds={profile?.backgrounds}
  {backgroundVersion}
  {refreshBackgrounds}
  continuity={{
    contextPressure: chatState?.view?.contextUsage,
    lifecycle: chatState?.view?.compaction,
  }}
  {actions}
  {t}
  locale={language}
  {appearance}
  panelRevision={chatState?.panelRevision ?? 0}
  history={{
    status: chatState?.relationshipStatus ?? "loading",
    records: chatState?.history.records ?? [],
    hasEarlier: !!chatState?.history.nextCursor,
    predecessor: chatState?.history.predecessor ?? undefined,
    loadingEarlier: chatState?.loadingEarlier,
  }}
  onLanguageChange={(value) => {
    language = value;
    writePreference(LANGUAGE_STORAGE_KEY, value);
  }}
  onAppearanceChange={(value) => {
    appearance = value;
    writePreference(APPEARANCE_STORAGE_KEY, value);
  }}
  imageLimits={chatState?.view?.capabilities.images || undefined}
  fileLimits={chatState?.view?.capabilities.files || undefined}
  workspaceImages={chatState?.view?.capabilities.workspaceImages === true}
  onHistoryOpenChange={undefined}
  sessionId={chatState?.view?.sessionId ?? chatState?.timeline?.sessionId}
  identity={{
    companionName: profile?.companionName || chatState?.view?.name || "Lamplit",
    companionAvatar: profile?.companionAvatar,
    userAvatar: profile?.userAvatar,
    userName: profile?.userName || t("you"),
    preferredAddress: profile?.userName || t("you"),
    signature: chatState?.relationship?.current.signature ?? t("loading"),
    moodLabel: chatState?.relationship
      ? t(`mood.${chatState.relationship.current.mood}`)
      : t(
          chatState?.relationshipStatus === "error"
            ? "relationship.failed"
            : "loading",
        ),
    mood: chatState?.relationship?.current.mood ?? "neutral",
    moodNote: chatState?.relationship?.current.note,
    affinity: chatState?.relationship?.current.affinity,
    affinityStage: chatState?.relationship
      ? t(stageKeys[affinityStage(chatState.relationship.current.affinity)])
      : undefined,
  }}
  workspaceReadiness={readiness}
  sessionReadiness={readiness}
/>
