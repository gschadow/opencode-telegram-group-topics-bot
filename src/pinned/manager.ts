import type { Api } from "grammy";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { logger } from "../utils/logger.js";
import { opencodeClient } from "../opencode/client.js";
import {
  getScopedPinnedMessageId,
  setScopedPinnedMessageId,
  clearScopedPinnedMessageId,
  getCurrentProject,
} from "../settings/manager.js";
import { readSessionModel } from "../model/session-state.js";
import { getCurrentSession, setCurrentSession } from "../session/manager.js";
import type { FileChange, PinnedMessageState, TokensInfo } from "./types.js";
import { t } from "../i18n/index.js";
import {
  getThreadIdFromScopeKey,
  getThreadSendOptions,
  parseScopeKey,
  SCOPE_CONTEXT,
} from "../bot/scope.js";
import { contextStateManager } from "../context/manager.js";
import { getTelegramRetryAfterMs } from "../bot/utils/send-with-markdown-fallback.js";
import { formatCost, formatTokenCount } from "../bot/utils/format.js";

interface ScopeContext {
  api: Api | null;
  chatId: number | null;
  state: PinnedMessageState;
  contextLimit: number | null;
  /** Model bound to the session, as reported by the backend (never bot state). */
  sessionModelLabel: string | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
}

class PinnedMessageManager {
  private contexts = new Map<string, ScopeContext>();
  private createDefaultState(scopeKey: string): PinnedMessageState {
    return {
      scopeKey,
      messageId: null,
      chatId: null,
      threadId: null,
      sessionId: null,
      sessionTitle: t("pinned.default_session_title"),
      projectName: "",
      projectBranch: null,
      tokensUsed: 0,
      tokensLimit: 0,
      assistantCost: 0,
      lastUpdated: 0,
      changedFiles: [],
    };
  }

  private async retryTelegramCall<T>(label: string, run: () => Promise<T>): Promise<T> {
    while (true) {
      try {
        return await run();
      } catch (error) {
        const retryAfterMs = getTelegramRetryAfterMs(error);
        if (!retryAfterMs) {
          throw error;
        }

        logger.info(`[PinnedManager] Telegram rate limit; retrying ${label} in ${retryAfterMs}ms`);
        await new Promise((resolve) => setTimeout(resolve, retryAfterMs + 100));
      }
    }
  }

  private getContext(scopeKey: string): ScopeContext {
    const existing = this.contexts.get(scopeKey);
    if (existing) {
      return existing;
    }

    const savedId = getScopedPinnedMessageId(scopeKey);
    const context: ScopeContext = {
      api: null,
      chatId: null,
      state: {
        ...this.createDefaultState(scopeKey),
        messageId: savedId ?? null,
      },
      contextLimit: null,
      sessionModelLabel: null,
      debounceTimer: null,
    };
    this.contexts.set(scopeKey, context);
    return context;
  }

  initialize(
    api: Api,
    chatId: number,
    scopeKey: string = "global",
    threadId: number | null = null,
  ): void {
    const context = this.getContext(scopeKey);
    const scopeThreadId = getThreadIdFromScopeKey(scopeKey);
    const resolvedThreadId = threadId ?? scopeThreadId ?? context.state.threadId;
    context.api = api;
    context.chatId = chatId;
    context.state.chatId = chatId;
    context.state.threadId = resolvedThreadId;
  }

  private persistPinnedId(scopeKey: string, messageId: number): void {
    setScopedPinnedMessageId(scopeKey, messageId);
  }

  private clearPersistedPinnedId(scopeKey: string): void {
    clearScopedPinnedMessageId(scopeKey);
  }

  async onSessionChange(
    sessionId: string,
    sessionTitle: string,
    scopeKey: string = "global",
  ): Promise<void> {
    const context = this.getContext(scopeKey);
    const state = context.state;
    state.tokensUsed = 0;
    state.assistantCost = 0;
    state.sessionId = sessionId;
    state.sessionTitle = sessionTitle || t("pinned.default_session_title");

    const project = getCurrentProject(scopeKey);
    await this.refreshProjectMetadata(scopeKey);

    await this.fetchContextLimit(scopeKey);
    this.syncSharedContext(scopeKey);

    state.changedFiles = [];
    await this.unpinOldMessage(scopeKey);
    await this.createPinnedMessage(scopeKey);
    if (project?.worktree) {
      await this.loadContextFromHistory(sessionId, project.worktree, scopeKey);
    }
    await this.loadDiffsFromApi(sessionId, scopeKey);
  }

  /**
   * Re-attach an already-bound session to the pinned state without recreating
   * the pin. The bot only learns a session's identity via `onSessionChange`
   * (new sessions) or title events, so after a restart an existing binding left
   * `sessionId` unset and `sessionTitle` at the default; `refreshSessionTitle`
   * then could not run and the pin stayed "new session" forever. The stored
   * title may also be stale (opencode V2 starts sessions with an empty title,
   * and rename events missed while the bot was down are not replayed), so it is
   * re-read and persisted when it changed.
   */
  async onExistingSession(
    sessionId: string,
    sessionTitle: string,
    directory: string,
    scopeKey: string = "global",
  ): Promise<void> {
    const context = this.getContext(scopeKey);
    context.state.sessionId = sessionId;

    let title = sessionTitle;
    try {
      const { data } = await opencodeClient.session.get({ sessionID: sessionId, directory });
      if (data?.title) {
        title = data.title;
      }
    } catch {
      // Keep the stored title when the lookup fails.
    }

    if (title && title !== sessionTitle) {
      setCurrentSession({ id: sessionId, title, directory }, scopeKey);
    }

    const nextTitle = title || t("pinned.default_session_title");
    if (context.state.sessionTitle !== nextTitle) {
      context.state.sessionTitle = nextTitle;
      await this.updatePinnedMessage(scopeKey);
    }
  }

  async onSessionTitleUpdate(newTitle: string, scopeKey: string = "global"): Promise<void> {
    const state = this.getContext(scopeKey).state;
    if (state.sessionTitle !== newTitle && newTitle) {
      state.sessionTitle = newTitle;
      await this.updatePinnedMessage(scopeKey);
    }
  }

  async loadContextFromHistory(
    sessionId: string,
    directory: string,
    scopeKey: string = "global",
    options: { includeSummaries?: boolean } = {},
  ): Promise<void> {
    const context = this.getContext(scopeKey);
    try {
      const { data: messagesData, error } = await opencodeClient.session.messages({
        sessionID: sessionId,
        directory,
        // Oldest-first: the summary-detection below walks forward and keeps the
        // state of the LAST message in the list.
        order: "asc",
      });
      if (error || !Array.isArray(messagesData)) {
        return;
      }

      let maxContextSize = 0;
      let totalAssistantCost = 0;
      let lastRawContextSize = 0;
      let summaryIsMostRecent = false;
      messagesData.forEach(({ info }) => {
        if (info.role !== "assistant") {
          return;
        }

        const assistantInfo = info as {
          summary?: boolean;
          cost?: number;
          tokens?: { input: number; cache?: { read: number } };
        };
        const contextSize =
          (assistantInfo.tokens?.input || 0) + (assistantInfo.tokens?.cache?.read || 0);
        if (assistantInfo.summary) {
          // The server records the post-compaction context estimate on the summary
          // message; its own usage would describe the pre-compaction head. Use it as
          // the current size until a real provider turn supersedes it.
          lastRawContextSize = contextSize;
          summaryIsMostRecent = true;
          if (!options.includeSummaries) {
            return;
          }
        } else {
          summaryIsMostRecent = false;
        }

        if (contextSize > maxContextSize) {
          maxContextSize = contextSize;
        }

        totalAssistantCost += assistantInfo.cost || 0;
      });

      context.state.tokensUsed = summaryIsMostRecent ? lastRawContextSize : maxContextSize;
      context.state.assistantCost = totalAssistantCost;
      try {
        const { data: sessionInfo } = await opencodeClient.session.get({ sessionID: sessionId, directory });
        const budget = (sessionInfo as { metadata?: { budget?: { maxCost?: number } } } | undefined)?.metadata
          ?.budget;
        context.state.costLimit = typeof budget?.maxCost === "number" ? budget.maxCost : undefined;
      } catch {
        // Budget metadata is optional; leave the previous limit untouched.
      }
      context.state.sessionId = sessionId;
      this.syncSharedContext(scopeKey);
      await this.updatePinnedMessage(scopeKey);
    } catch (err) {
      logger.error("[PinnedManager] Error loading context from history:", err);
    }
  }

  async onSessionCompacted(
    sessionId: string,
    directory: string,
    scopeKey: string = "global",
  ): Promise<void> {
    await this.loadContextFromHistory(sessionId, directory, scopeKey, {
      includeSummaries: true,
    });
  }

  async onMessageComplete(
    tokens: TokensInfo,
    scopeKey: string = "global",
    sessionId?: string,
  ): Promise<void> {
    const context = this.getContext(scopeKey);

    // The panel reports on the conversation that is actually running. A scope
    // can still be bound to an older session (session picker, second client,
    // stale settings), and then the panel froze on that session's numbers.
    if (sessionId && context.state.sessionId !== sessionId) {
      context.state.sessionId = sessionId;
      context.state.assistantCost = 0;
      context.state.changedFiles = [];
      await this.fetchContextLimit(scopeKey, sessionId);
    }

    if (this.getContextLimit(scopeKey) === 0) {
      await this.fetchContextLimit(scopeKey, sessionId);
    }

    context.state.tokensUsed = tokens.input + tokens.cacheRead;
    context.state.assistantCost += tokens.cost;
    await this.refreshSessionTitle(scopeKey);
    this.syncSharedContext(scopeKey);

    // Refresh the pinned panel once the assistant message has settled. The
    // streaming redesign moved the refresh to final delivery only, so the panel
    // kept the numbers of the turn that created it whenever final delivery was
    // skipped (resumed sessions, restarted bot, refusals).
    this.scheduleDebouncedUpdate(scopeKey, 1200);
  }

  getContextInfo(scopeKey: string = "global"): { tokensUsed: number; tokensLimit: number } | null {
    const context = this.getContext(scopeKey);
    const limit =
      context.state.tokensLimit > 0 ? context.state.tokensLimit : context.contextLimit || 0;
    if (limit === 0) {
      return null;
    }

    return { tokensUsed: context.state.tokensUsed, tokensLimit: limit };
  }

  getContextLimit(scopeKey: string = "global"): number {
    const context = this.getContext(scopeKey);
    return context.contextLimit || context.state.tokensLimit || 0;
  }

  async refreshContextLimit(scopeKey: string = "global"): Promise<void> {
    await this.fetchContextLimit(scopeKey);
    this.syncSharedContext(scopeKey);
  }

  async onSessionDiff(diffs: FileChange[], scopeKey: string = "global"): Promise<void> {
    const context = this.getContext(scopeKey);
    if (diffs.length === 0 && context.state.changedFiles.length > 0) {
      return;
    }

    context.state.changedFiles = diffs;
  }

  addFileChange(change: FileChange, scopeKey: string = "global"): void {
    const context = this.getContext(scopeKey);
    const existing = context.state.changedFiles.find((f) => f.file === change.file);
    if (existing) {
      existing.additions += change.additions;
      existing.deletions += change.deletions;
    } else {
      context.state.changedFiles.push(change);
    }
  }

  async flush(scopeKey: string = "global"): Promise<void> {
    await this.refreshProjectMetadata(scopeKey);
    await this.updatePinnedMessage(scopeKey);
  }

  private syncSharedContext(scopeKey: string): void {
    const contextInfo = this.getContextInfo(scopeKey);
    if (!contextInfo) {
      contextStateManager.clear(scopeKey);
      return;
    }

    contextStateManager.update(contextInfo.tokensUsed, contextInfo.tokensLimit, scopeKey);
  }

  private scheduleDebouncedUpdate(scopeKey: string, delayMs: number = 1500): void {
    const context = this.getContext(scopeKey);
    if (context.debounceTimer) {
      clearTimeout(context.debounceTimer);
    }

    context.debounceTimer = setTimeout(() => {
      context.debounceTimer = null;
      void this.updatePinnedMessage(scopeKey);
    }, delayMs);
  }

  private async loadDiffsFromApi(sessionId: string, scopeKey: string): Promise<void> {
    try {
      const project = getCurrentProject(scopeKey);
      if (!project) {
        return;
      }

      const { data, error } = await opencodeClient.session.diff({
        sessionID: sessionId,
        directory: project.worktree,
      });
      const context = this.getContext(scopeKey);

      if (!error && data && data.length > 0) {
        context.state.changedFiles = data.map((d) => ({
          file: d.file,
          additions: d.additions,
          deletions: d.deletions,
        }));
        await this.updatePinnedMessage(scopeKey);
      }
    } catch (err) {
      logger.debug("[PinnedManager] Could not load diffs from API:", err);
    }
  }

  private async refreshSessionTitle(scopeKey: string): Promise<void> {
    const context = this.getContext(scopeKey);
    const bound = context.state.sessionId ? { id: context.state.sessionId } : getCurrentSession(scopeKey);
    const project = getCurrentProject(scopeKey);
    if (!bound || !project) {
      return;
    }

    try {
      const { data: sessionData } = await opencodeClient.session.get({
        sessionID: bound.id,
        directory: project.worktree,
      });
      if (!sessionData) {
        return;
      }

      context.state.sessionId = bound.id;
      if (!sessionData.title || sessionData.title === context.state.sessionTitle) {
        return;
      }

      context.state.sessionTitle = sessionData.title;
      const stored = getCurrentSession(scopeKey);
      if (stored && stored.id === bound.id && stored.title !== sessionData.title) {
        setCurrentSession({ ...stored, title: sessionData.title }, scopeKey);
      }
      await this.updatePinnedMessage(scopeKey);
    } catch {
      // Ignore refresh failures.
    }
  }

  private async refreshProjectMetadata(scopeKey: string): Promise<void> {
    const context = this.getContext(scopeKey);
    const project = getCurrentProject(scopeKey);
    const projectName =
      project?.name || this.extractProjectName(project?.worktree) || t("pinned.unknown");
    context.state.projectName = project?.id.includes(":")
      ? `${projectName} [worktree]`
      : projectName;
    context.state.projectBranch = await this.getGitBranchName(project?.worktree);
  }

  private async getGitBranchName(worktree: string | undefined): Promise<string | null> {
    if (!worktree) {
      return null;
    }

    try {
      const gitDir = await this.resolveGitDir(worktree);
      if (!gitDir) {
        return null;
      }

      const headPath = path.join(gitDir, "HEAD");
      const headContent = (await readFile(headPath, "utf-8")).trim();
      const match = headContent.match(/^ref:\s+refs\/heads\/(.+)$/);
      return match?.[1] ?? null;
    } catch (err) {
      logger.debug("[PinnedManager] Could not resolve git branch:", err);
      return null;
    }
  }

  private async resolveGitDir(worktree: string): Promise<string | null> {
    const gitPath = path.join(worktree, ".git");

    try {
      const gitStat = await stat(gitPath);
      if (gitStat.isDirectory()) {
        return gitPath;
      }

      if (!gitStat.isFile()) {
        return null;
      }

      const gitPointer = (await readFile(gitPath, "utf-8")).trim();
      const match = gitPointer.match(/^gitdir:\s*(.+)$/i);
      if (!match) {
        return null;
      }

      return path.resolve(worktree, match[1].trim());
    } catch {
      return null;
    }
  }

  private extractProjectName(worktree: string | undefined): string {
    if (!worktree) {
      return "";
    }

    const parts = worktree.replace(/\\/g, "/").split("/");
    return parts[parts.length - 1] || "";
  }

  private makeRelativePath(filePath: string, scopeKey: string): string {
    const normalized = filePath.replace(/\\/g, "/");
    const project = getCurrentProject(scopeKey);
    if (!project?.worktree) {
      return normalized;
    }

    const worktree = project.worktree.replace(/\\/g, "/");
    if (normalized.startsWith(worktree)) {
      let relative = normalized.slice(worktree.length);
      if (relative.startsWith("/")) {
        relative = relative.slice(1);
      }
      return relative || normalized;
    }

    const segments = normalized.split("/");
    if (segments.length <= 3) {
      return normalized;
    }

    return ".../" + segments.slice(-3).join("/");
  }

  private async fetchContextLimit(scopeKey: string, sessionId?: string): Promise<void> {
    const context = this.getContext(scopeKey);
    try {
      const session = getCurrentSession(scopeKey);
      const boundSessionId = sessionId ?? session?.id;
      const directory = getCurrentProject(scopeKey)?.worktree ?? session?.directory;
      const model = boundSessionId
        ? await readSessionModel(boundSessionId, directory)
        : null;

      context.sessionModelLabel =
        model?.providerID && model.modelID ? `${model.providerID}/${model.modelID}` : null;

      if (!model?.providerID || !model.modelID) {
        context.contextLimit = null;
        context.state.tokensLimit = 0;
        this.syncSharedContext(scopeKey);
        return;
      }

      const { data: providersData, error } = await opencodeClient.config.providers();
      if (error || !providersData || !Array.isArray(providersData.providers)) {
        context.contextLimit = 200000;
        context.state.tokensLimit = context.contextLimit;
        this.syncSharedContext(scopeKey);
        return;
      }

      for (const provider of providersData.providers) {
        if (provider.id !== model.providerID) {
          continue;
        }

        const modelInfo = provider.models[model.modelID];
        if (modelInfo?.limit?.context) {
          context.contextLimit = modelInfo.limit.context;
          context.state.tokensLimit = context.contextLimit;
          this.syncSharedContext(scopeKey);
          return;
        }
      }

      context.contextLimit = 200000;
      context.state.tokensLimit = context.contextLimit;
      this.syncSharedContext(scopeKey);
    } catch {
      context.contextLimit = 200000;
      context.state.tokensLimit = context.contextLimit;
      this.syncSharedContext(scopeKey);
    }
  }

  private formatMessage(scopeKey: string): string {
    const context = this.getContext(scopeKey);
    const state = context.state;
    const percentage =
      state.tokensLimit > 0 ? Math.round((state.tokensUsed / state.tokensLimit) * 100) : 0;
    const modelName = context.sessionModelLabel ?? t("pinned.unknown");
    const projectDisplayName = state.projectBranch
      ? `${state.projectName}: ${state.projectBranch}`
      : state.projectName;

    const lines: string[] = [];

    // In a forum topic the topic title *is* the session title (kept in sync by
    // the title sync), so repeating it in the panel wastes the first line. The
    // General lane and DMs have no topic title, so they keep it.
    const isForumTopic = parseScopeKey(scopeKey)?.context === SCOPE_CONTEXT.GROUP_TOPIC;
    if (!isForumTopic) {
      lines.push(`${state.sessionTitle}`);
    }

    lines.push(
      t("pinned.line.project", { project: projectDisplayName }),
      t("pinned.line.model", { model: modelName }),
      t("pinned.line.context", {
        used: formatTokenCount(state.tokensUsed),
        limit: formatTokenCount(state.tokensLimit),
        percent: percentage,
      }),
      t("pinned.line.cost", {
        cost:
          state.costLimit !== undefined
            ? `${formatCost(state.assistantCost)} / ${formatCost(state.costLimit)}`
            : formatCost(state.assistantCost),
      }),
    );

    if (state.changedFiles.length > 0) {
      const maxFiles = 10;
      const filesToShow = state.changedFiles.slice(0, maxFiles);
      lines.push("");
      lines.push(t("pinned.files.title", { count: state.changedFiles.length }));

      for (const fileChange of filesToShow) {
        const parts: string[] = [];
        if (fileChange.additions > 0) parts.push(`+${fileChange.additions}`);
        if (fileChange.deletions > 0) parts.push(`-${fileChange.deletions}`);
        const diff = parts.length > 0 ? ` (${parts.join(" ")})` : "";
        lines.push(
          t("pinned.files.item", { path: this.makeRelativePath(fileChange.file, scopeKey), diff }),
        );
      }

      if (state.changedFiles.length > maxFiles) {
        lines.push(t("pinned.files.more", { count: state.changedFiles.length - maxFiles }));
      }
    }

    return lines.join("\n");
  }

  private async createPinnedMessage(scopeKey: string): Promise<void> {
    const context = this.getContext(scopeKey);
    if (!context.api || !context.chatId) {
      return;
    }

    const threadId = context.state.threadId ?? getThreadIdFromScopeKey(scopeKey);

    const sent = await this.retryTelegramCall(
      "pinned message send",
      async () =>
        await context.api!.sendMessage(context.chatId!, this.formatMessage(scopeKey), {
          ...getThreadSendOptions(threadId),
        }),
    );

    context.state.messageId = sent.message_id;
    context.state.lastUpdated = Date.now();
    this.persistPinnedId(scopeKey, sent.message_id);

    await this.retryTelegramCall(
      "pin chat message",
      async () =>
        await context.api!.pinChatMessage(context.chatId!, sent.message_id, {
          disable_notification: true,
        }),
    );
  }

  private async updatePinnedMessage(scopeKey: string): Promise<void> {
    const context = this.getContext(scopeKey);
    if (!context.api || !context.chatId || !context.state.messageId) {
      return;
    }

    try {
      await this.retryTelegramCall(
        "pinned message edit",
        async () =>
          await context.api!.editMessageText(
            context.chatId!,
            context.state.messageId!,
            this.formatMessage(scopeKey),
          ),
      );
      context.state.lastUpdated = Date.now();
    } catch (err) {
      if (err instanceof Error && err.message.includes("message is not modified")) {
        return;
      }

      if (err instanceof Error && err.message.includes("message to edit not found")) {
        context.state.messageId = null;
        this.clearPersistedPinnedId(scopeKey);
        await this.createPinnedMessage(scopeKey);
        return;
      }

      logger.error("[PinnedManager] Error updating pinned message:", err);
    }
  }

  private async unpinOldMessage(scopeKey: string): Promise<void> {
    const context = this.getContext(scopeKey);
    if (!context.api || !context.chatId) {
      return;
    }

    try {
      if (context.state.messageId) {
        await this.retryTelegramCall(
          "unpin chat message",
          async () =>
            await context.api!.unpinChatMessage(context.chatId!, context.state.messageId!),
        ).catch(() => {});
      }
    } finally {
      context.state.messageId = null;
      this.clearPersistedPinnedId(scopeKey);
    }
  }

  getState(scopeKey: string = "global"): PinnedMessageState {
    return { ...this.getContext(scopeKey).state };
  }

  isInitialized(scopeKey: string = "global"): boolean {
    const context = this.contexts.get(scopeKey);
    return Boolean(context?.api && context?.chatId);
  }

  async clear(scopeKey: string = "global"): Promise<void> {
    const context = this.getContext(scopeKey);
    if (context.api && context.chatId && context.state.messageId) {
      await this.retryTelegramCall(
        "clear pinned unpin",
        async () => await context.api!.unpinChatMessage(context.chatId!, context.state.messageId!),
      ).catch(() => {});
      await this.retryTelegramCall(
        "clear pinned delete",
        async () => await context.api!.deleteMessage(context.chatId!, context.state.messageId!),
      ).catch(() => {});
    }

    if (context.debounceTimer) {
      clearTimeout(context.debounceTimer);
      context.debounceTimer = null;
    }

    context.state = this.createDefaultState(scopeKey);
    this.clearPersistedPinnedId(scopeKey);
  }
}

export const pinnedMessageManager = new PinnedMessageManager();
