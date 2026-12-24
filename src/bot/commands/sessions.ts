import { CommandContext, Context } from "grammy";
import { InlineKeyboard } from "grammy";
import { opencodeClient } from "../../opencode/client.js";
import { resolveProjectAgent } from "../../agent/manager.js";
import { setCurrentSession, SessionInfo } from "../../session/manager.js";
import {
  TOPIC_SESSION_STATUS,
  getCurrentProject,
  setCurrentAgent,
  setCurrentProject,
} from "../../settings/manager.js";
import { clearAllInteractionState } from "../../interaction/cleanup.js";
import { INTERACTION_CLEAR_REASON } from "../../interaction/constants.js";
import { summaryAggregator } from "../../summary/aggregator.js";
import { pinnedMessageManager } from "../../pinned/manager.js";
import { keyboardManager } from "../../keyboard/manager.js";
import {
  appendInlineMenuCancelButton,
  ensureActiveInlineMenu,
  replyWithInlineMenu,
} from "../handlers/inline-menu.js";
import { logger } from "../../utils/logger.js";
import { safeBackgroundTask } from "../../utils/safe-background-task.js";
import { config } from "../../config.js";
import { getDateLocale, t } from "../../i18n/index.js";
import { getStoredAgent } from "../../agent/manager.js";
import { getStoredModel } from "../../model/manager.js";
import { createMainKeyboard } from "../utils/keyboard.js";
import { formatVariantForButton } from "../../variant/manager.js";
import {
  createScopeKeyFromParams,
  GENERAL_TOPIC_THREAD_ID,
  GLOBAL_SCOPE_KEY,
  SCOPE_CONTEXT,
  getScopeFromContext,
  getScopeKeyFromContext,
  getThreadSendOptions,
  isTopicScope,
  type ConversationScope,
} from "../scope.js";
import {
  BOT_I18N_KEY,
  CHAT_TYPE,
  TELEGRAM_CHAT_FIELD,
  TELEGRAM_ERROR_MARKER,
} from "../constants.js";
import { getTopicBindingBySessionId, registerTopicSessionBinding } from "../../topic/manager.js";
import { TOPIC_COLORS } from "../../topic/colors.js";
import { formatTopicTitle } from "../../topic/title-format.js";
import { buildTopicThreadLink, buildTopicThreadLinkForChatId } from "../utils/topic-link.js";
import { sendLastSessionMessage } from "./last-message.js";
import { deepSearchSessions, searchSessionTitles, type SessionSearchHit } from "../../session/search.js";

const SESSION_CALLBACK_PREFIX = "session:";
const SESSION_PAGE_CALLBACK_PREFIX = "session:page:";
const SESSION_FETCH_EXTRA_COUNT = 1;

type SessionListItem = {
  id: string;
  title: string;
  directory: string;
  time: {
    created: number;
  };
};

type SessionPage = {
  sessions: SessionListItem[];
  hasNext: boolean;
  page: number;
};

function buildSessionPageCallback(page: number): string {
  return `${SESSION_PAGE_CALLBACK_PREFIX}${page}`;
}

function parseSessionPageCallback(data: string): number | null {
  if (!data.startsWith(SESSION_PAGE_CALLBACK_PREFIX)) {
    return null;
  }

  const rawPage = data.slice(SESSION_PAGE_CALLBACK_PREFIX.length);
  const page = Number(rawPage);
  if (!Number.isInteger(page) || page < 0) {
    return null;
  }

  return page;
}

function parseSessionIdCallback(data: string): string | null {
  if (!data.startsWith(SESSION_CALLBACK_PREFIX)) {
    return null;
  }

  if (data.startsWith(SESSION_PAGE_CALLBACK_PREFIX)) {
    return null;
  }

  const sessionId = data.slice(SESSION_CALLBACK_PREFIX.length);
  return sessionId.length > 0 ? sessionId : null;
}

function formatSessionsSelectText(page: number): string {
  if (page === 0) {
    return t("sessions.select");
  }

  return t("sessions.select_page", { page: page + 1 });
}

function isGeneralForumScope(ctx: Context): boolean {
  const scope = getScopeFromContext(ctx);
  const isForumEnabled =
    ctx.chat?.type === CHAT_TYPE.SUPERGROUP &&
    Reflect.get(ctx.chat, TELEGRAM_CHAT_FIELD.IS_FORUM) === true;

  return Boolean(
    isForumEnabled &&
    scope?.context === SCOPE_CONTEXT.GROUP_GENERAL &&
    (scope.threadId === null || scope.threadId === GENERAL_TOPIC_THREAD_ID),
  );
}

function getErrorText(error: unknown): string {
  if (error instanceof Error) {
    return error.message.toLowerCase();
  }

  const description =
    typeof error === "object" && error !== null ? Reflect.get(error, "description") : null;
  if (typeof description === "string") {
    return description.toLowerCase();
  }

  return String(error).toLowerCase();
}

function clearInteractionWithScope(reason: string, scopeKey: string): void {
  if (scopeKey === GLOBAL_SCOPE_KEY) {
    clearAllInteractionState(reason);
    return;
  }

  clearAllInteractionState(reason, scopeKey);
}

async function loadSessionPage(
  directory: string,
  page: number,
  pageSize: number,
): Promise<SessionPage> {
  const startIndex = page * pageSize;
  const endExclusive = startIndex + pageSize;

  const { data: sessions, error } = await opencodeClient.session.list({
    directory,
    limit: endExclusive + SESSION_FETCH_EXTRA_COUNT,
    roots: true,
  });

  if (error || !Array.isArray(sessions)) {
    throw error || new Error("No data received from server");
  }

  const hasNext = sessions.length > endExclusive;
  const pagedSessions = sessions.slice(startIndex, endExclusive);

  logger.debug(
    `[Sessions] Loaded page=${page + 1}, startIndex=${startIndex}, endExclusive=${endExclusive}, pageSize=${pageSize}, items=${pagedSessions.length}, hasNext=${hasNext}`,
  );

  return {
    sessions: pagedSessions as SessionListItem[],
    hasNext,
    page,
  };
}

function buildSessionsKeyboard(pageData: SessionPage, pageSize: number): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  const localeForDate = getDateLocale();
  const pageStartIndex = pageData.page * pageSize;

  pageData.sessions.forEach((session, index) => {
    const date = new Date(session.time.created).toLocaleDateString(localeForDate);
    const label = `${pageStartIndex + index + 1}. ${session.title} (${date})`;
    keyboard.text(label, `${SESSION_CALLBACK_PREFIX}${session.id}`).row();
  });

  if (pageData.page > 0) {
    keyboard.text(t("sessions.button.prev_page"), buildSessionPageCallback(pageData.page - 1));
  }

  if (pageData.hasNext) {
    keyboard.text(t("sessions.button.next_page"), buildSessionPageCallback(pageData.page + 1));
  }

  if (pageData.page > 0 || pageData.hasNext) {
    keyboard.row();
  }

  return keyboard;
}

export async function sessionsCommand(ctx: CommandContext<Context>) {
  try {
    const scope = getScopeFromContext(ctx);
    const scopeKey = scope?.key ?? GLOBAL_SCOPE_KEY;
    const query = (ctx.match ?? "").trim();

    // `/sessions <keyword>` is a lookup, so it also works inside a topic, where
    // plain `/sessions` is refused: a bound topic cannot switch sessions, but the
    // user still needs to find sessions and get their topic links.
    if (query.length > 0) {
      await searchSessions(ctx, scope, scopeKey, query);
      return;
    }

    if (isTopicScope(scope)) {
      await ctx.reply(
        t(BOT_I18N_KEY.SESSIONS_TOPIC_LOCKED),
        getThreadSendOptions(scope?.threadId ?? null),
      );
      return;
    }

    const pageSize = config.bot.sessionsListLimit;
    const currentProject = getCurrentProject(scopeKey);

    if (!currentProject) {
      await ctx.reply(t("sessions.project_not_selected"));
      return;
    }

    logger.debug(`[Sessions] Fetching sessions for directory: ${currentProject.worktree}`);

    const firstPage = await loadSessionPage(currentProject.worktree, 0, pageSize);

    logger.debug(`[Sessions] Found ${firstPage.sessions.length} sessions on page 1`);
    firstPage.sessions.forEach((session) => {
      logger.debug(`[Sessions] Session: ${session.title} | ${session.directory}`);
    });

    if (firstPage.sessions.length === 0) {
      await ctx.reply(t("sessions.empty"));
      return;
    }

    const keyboard = buildSessionsKeyboard(firstPage, pageSize);

    await replyWithInlineMenu(ctx, {
      menuKind: "session",
      text: formatSessionsSelectText(firstPage.page),
      keyboard,
    });
  } catch (error) {
    logger.error("[Sessions] Error fetching sessions:", error);
    await ctx.reply(t("sessions.fetch_error"));
  }
}

const SEARCH_RESULTS_MAX = 15;

function formatSearchDate(updated: number): string {
  if (!updated) {
    return "—";
  }

  return new Date(updated).toLocaleDateString(getDateLocale());
}

function buildSearchKeyboard(hits: SessionSearchHit[]): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  const localeForDate = getDateLocale();

  hits.slice(0, SEARCH_RESULTS_MAX).forEach((hit, index) => {
    const date = new Date(hit.updated).toLocaleDateString(localeForDate);
    keyboard
      .text(`${index + 1}. ${hit.title} (${date})`, `${SESSION_CALLBACK_PREFIX}${hit.id}`)
      .row();
  });

  return keyboard;
}

function topicLinkForSession(ctx: Context, sessionId: string): string | null {
  if (!ctx.chat) {
    return null;
  }

  const binding = getTopicBindingBySessionId(sessionId);
  if (!binding) {
    return null;
  }

  // A hit usually lives in another group than the one being typed in, so build
  // the link from the binding's chat id rather than from the current chat.
  return binding.chatId === ctx.chat.id
    ? buildTopicThreadLink(ctx.chat, binding.threadId)
    : buildTopicThreadLinkForChatId(binding.chatId, binding.threadId);
}

/** Telegram rejects a message longer than 4096 UTF-16 code units. Keep a
 * margin for the header and hint and stop adding hits when the budget is gone:
 * 15 hits with title + path + link + snippet overflow easily, and an overflow
 * is not a shortened message but a failed send ("message is too long"). */
const SEARCH_TEXT_BUDGET = 3600;
const SEARCH_SNIPPET_MAX = 140;

function formatSearchHit(ctx: Context, hit: SessionSearchHit): string {
  const lines = [
    t("sessions.search.item", {
      title: hit.title,
      project: hit.directory,
      date: formatSearchDate(hit.updated),
      id: hit.id,
    }),
  ];

  const url = topicLinkForSession(ctx, hit.id);
  if (url) {
    lines.push(t("sessions.search.topic_link", { url }));
  }

  if (hit.snippet) {
    const snippet =
      hit.snippet.length > SEARCH_SNIPPET_MAX
        ? `${hit.snippet.slice(0, SEARCH_SNIPPET_MAX).trimEnd()}…`
        : hit.snippet;
    lines.push(t("sessions.search.snippet", { snippet }));
  }

  return lines.join("\n");
}

/**
 * Format as many hits as fit in `budget` characters. Returns how many were
 * shown so the caller can say "…and N more" instead of letting Telegram reject
 * the whole message.
 */
function formatSearchHits(
  ctx: Context,
  hits: SessionSearchHit[],
  budget: number = SEARCH_TEXT_BUDGET,
): { text: string; shown: number } {
  const blocks: string[] = [];
  let used = 0;

  for (const hit of hits.slice(0, SEARCH_RESULTS_MAX)) {
    const block = formatSearchHit(ctx, hit);
    const cost = block.length + (blocks.length > 0 ? 2 : 0);
    if (blocks.length > 0 && used + cost > budget) {
      break;
    }
    blocks.push(block);
    used += cost;
  }

  return { text: blocks.join("\n\n"), shown: blocks.length };
}

async function editOrReplySearchResult(
  ctx: Context,
  messageId: number | null,
  text: string,
  threadId: number | null,
): Promise<void> {
  if (messageId !== null) {
    try {
      await ctx.api.editMessageText(ctx.chat!.id, messageId, text);
      return;
    } catch (err) {
      logger.debug("[Sessions] Failed to edit search message, sending a new one:", err);
    }
  }

  await ctx.reply(text, getThreadSendOptions(threadId));
}

/**
 * `/sessions <keyword>`: title search on the current project first (one API call,
 * server-side), then across projects, then a bounded scan of the start and end of
 * the most recent sessions. Results are always listed, never auto-opened: in
 * General as a selectable inline menu; in a topic with their topic links, because
 * a bound topic cannot switch sessions.
 */
async function searchSessions(
  ctx: CommandContext<Context>,
  scope: ConversationScope | null,
  scopeKey: string,
  query: string,
): Promise<void> {
  const threadId = scope?.threadId ?? null;
  const sendOptions = getThreadSendOptions(threadId);
  const currentProject = getCurrentProject(scopeKey);
  const projectLabel = currentProject?.name || currentProject?.worktree || "—";

  const localHits = currentProject
    ? await searchSessionTitles(query, currentProject.worktree)
    : [];

  if (localHits.length > 0) {
    if (isTopicScope(scope)) {
      const header = t("sessions.search.header", { query, project: projectLabel });
      const hint = t("sessions.search.topic_hint", {
        query,
        project: projectLabel,
      });
      await ctx.reply(
        composeSearchMessage(ctx, header, localHits, [hint]),
        sendOptions,
      );
      return;
    }

    await replyWithInlineMenu(ctx, {
      menuKind: "session",
      text: t("sessions.search.header", { query, project: projectLabel }),
      keyboard: buildSearchKeyboard(localHits),
    });
    return;
  }

  // Nothing in this project by title: look across projects before the slow scan.
  const globalHits = await searchSessionTitles(query);
  const otherProjectHits = globalHits.filter(
    (hit) => !currentProject || hit.directory !== currentProject.worktree,
  );

  if (otherProjectHits.length > 0) {
    await ctx.reply(
      composeSearchMessage(
        ctx,
        [
          t("sessions.search.no_local", { query, project: projectLabel }),
          t("sessions.search.header_other", { query }),
        ].join("\n\n"),
        otherProjectHits,
        [t("sessions.search.switch_project")],
      ),
      sendOptions,
    );
    return;
  }

  const loading = await ctx.reply(t("sessions.search.loading", { query }), sendOptions);
  const { hits, truncated } = await deepSearchSessions(query, {
    directory: currentProject?.worktree,
  });

  if (hits.length === 0) {
    let empty = t("sessions.search.empty", { query });
    if (truncated) {
      empty += `\n\n${t("sessions.search.truncated")}`;
    }
    await editOrReplySearchResult(ctx, loading.message_id, empty, threadId);
    return;
  }

  const footers: string[] = [];
  if (truncated) {
    footers.push(t("sessions.search.truncated"));
  }
  if (isTopicScope(scope)) {
    footers.push(t("sessions.search.topic_hint", { query, project: projectLabel }));
  }

  await editOrReplySearchResult(
    ctx,
    loading.message_id,
    composeSearchMessage(ctx, t("sessions.search.header_deep", { query }), hits, footers),
    threadId,
  );
}

/**
 * Header, as many hits as fit in one Telegram message, footer. The bot used to
 * join everything and let the API reject it ("message is too long"), which
 * surfaced as "OpenCode Server is unavailable" for a perfectly good search.
 */
export function composeSearchMessage(
  ctx: Context,
  header: string,
  hits: SessionSearchHit[],
  footers: string[],
): string {
  const footer = footers.filter(Boolean).join("\n\n");
  const budget = Math.max(SEARCH_TEXT_BUDGET - header.length - footer.length - 8, 400);
  const { text, shown } = formatSearchHits(ctx, hits, budget);
  const remaining = hits.length - shown;

  return [
    header,
    text,
    remaining > 0 ? `… +${remaining} more` : "",
    footer,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export async function handleSessionSelect(ctx: Context): Promise<boolean> {
  const scopeKey = getScopeKeyFromContext(ctx);
  const scope = getScopeFromContext(ctx);
  const callbackQuery = ctx.callbackQuery;
  if (!callbackQuery?.data || !callbackQuery.data.startsWith(SESSION_CALLBACK_PREFIX)) {
    return false;
  }

  const page = parseSessionPageCallback(callbackQuery.data);
  const sessionId = parseSessionIdCallback(callbackQuery.data);

  const isActiveMenu = await ensureActiveInlineMenu(ctx, "session");
  if (!isActiveMenu) {
    return true;
  }

  try {
    const currentProject = getCurrentProject(scopeKey);

    if (!currentProject) {
      clearInteractionWithScope("session_select_project_missing", scopeKey);
      await ctx.answerCallbackQuery();
      await ctx.reply(
        t("sessions.select_project_first"),
        getThreadSendOptions(scope?.threadId ?? null),
      );
      return true;
    }

    if (page !== null) {
      try {
        const pageSize = config.bot.sessionsListLimit;
        const pageData = await loadSessionPage(currentProject.worktree, page, pageSize);
        if (pageData.sessions.length === 0) {
          await ctx.answerCallbackQuery({ text: t("sessions.page_empty_callback") });
          return true;
        }

        const keyboard = buildSessionsKeyboard(pageData, pageSize);
        appendInlineMenuCancelButton(keyboard, "session");
        await ctx.editMessageText(formatSessionsSelectText(pageData.page), {
          reply_markup: keyboard,
        });
        await ctx.answerCallbackQuery();
      } catch (error) {
        logger.error("[Sessions] Error loading sessions page:", error);
        await ctx.answerCallbackQuery({ text: t("sessions.page_load_error_callback") });
      }

      return true;
    }

    if (!sessionId) {
      await ctx.answerCallbackQuery({ text: t("callback.processing_error") });
      return true;
    }

    return await activateSession(ctx, sessionId);
  } catch (error) {
    clearInteractionWithScope(INTERACTION_CLEAR_REASON.SESSION_SELECT_ERROR, scopeKey);
    logger.error("[Sessions] Error selecting session:", error);
    await answerCallbackQuerySafely(ctx);
    await replySessionSelectError(ctx, scope, error);
  }

  return true;
}

/**
 * Open a session in this chat: jump to its existing topic in a forum group,
 * otherwise switch the current lane to it. Shared by the session menu and by
 * `/sessions <keyword>` auto-engagement so both paths behave identically.
 */
export async function activateSession(ctx: Context, sessionId: string): Promise<boolean> {
  const scopeKey = getScopeKeyFromContext(ctx);
  const scope = getScopeFromContext(ctx);
  const usePinned = ctx.chat?.type !== CHAT_TYPE.PRIVATE;

  try {
    const currentProject = getCurrentProject(scopeKey);

    if (!currentProject) {
      clearInteractionWithScope("session_select_project_missing", scopeKey);
      await answerCallbackQuerySafely(ctx);
      await ctx.reply(
        t("sessions.select_project_first"),
        getThreadSendOptions(scope?.threadId ?? null),
      );
      return true;
    }

    const { data: session, error } = await opencodeClient.session.get({
      sessionID: sessionId,
      directory: currentProject.worktree,
    });

    if (error || !session) {
      throw error || new Error("Failed to get session details");
    }

    const inGeneralForum = Boolean(ctx.chat && isGeneralForumScope(ctx));
    if (inGeneralForum && ctx.chat) {
      const existingBinding = getTopicBindingBySessionId(session.id);
      if (existingBinding && existingBinding.chatId === ctx.chat.id) {
        const existingLink = buildTopicThreadLink(ctx.chat, existingBinding.threadId);
        if (existingLink) {
          clearInteractionWithScope(INTERACTION_CLEAR_REASON.SESSION_SWITCHED, scopeKey);
          await answerCallbackQuerySafely(ctx);
          await ctx.reply(
            t(BOT_I18N_KEY.SESSIONS_BOUND_TOPIC_LINK, {
              title: session.title,
              topic: existingBinding.topicName ?? String(existingBinding.threadId),
              url: existingLink,
            }),
            getThreadSendOptions(scope?.threadId ?? null),
          );
          await ctx.deleteMessage().catch(() => {});
          return true;
        }
      }

      const createdTopic = await ctx.api.createForumTopic(
        ctx.chat.id,
        formatTopicTitle(session.title, session.title),
        {
          icon_color: TOPIC_COLORS.BLUE,
        },
      );

      const topicThreadId = createdTopic.message_thread_id;
      const topicScopeKey = createScopeKeyFromParams({
        chatId: ctx.chat.id,
        threadId: topicThreadId,
        context: SCOPE_CONTEXT.GROUP_TOPIC,
      });

      const sessionInfo: SessionInfo = {
        id: session.id,
        title: session.title,
        directory: currentProject.worktree,
      };

      setCurrentProject(currentProject, topicScopeKey);
      setCurrentSession(sessionInfo, topicScopeKey);
      setCurrentAgent(await resolveProjectAgent(getStoredAgent(scopeKey), scopeKey), topicScopeKey);

      registerTopicSessionBinding({
        scopeKey: topicScopeKey,
        chatId: ctx.chat.id,
        threadId: topicThreadId,
        sessionId: session.id,
        projectId: currentProject.id,
        projectWorktree: currentProject.worktree,
        topicName: formatTopicTitle(session.title, session.title),
        status: TOPIC_SESSION_STATUS.ACTIVE,
      });

      summaryAggregator.setSession(session.id);
      clearInteractionWithScope(INTERACTION_CLEAR_REASON.SESSION_SWITCHED, scopeKey);
      clearInteractionWithScope(INTERACTION_CLEAR_REASON.SESSION_SWITCHED, topicScopeKey);

      if (!pinnedMessageManager.isInitialized(topicScopeKey)) {
        pinnedMessageManager.initialize(ctx.api, ctx.chat.id, topicScopeKey, topicThreadId);
      }

      keyboardManager.initialize(ctx.api, ctx.chat.id, topicScopeKey);

      try {
        await pinnedMessageManager.onSessionChange(session.id, session.title, topicScopeKey);
        await pinnedMessageManager.loadContextFromHistory(
          session.id,
          currentProject.worktree,
          topicScopeKey,
        );
      } catch (err) {
        logger.error("[Sessions] Error preparing topic pinned message", err);
      }

      const topicContextInfo =
        pinnedMessageManager.getContextInfo(topicScopeKey) ??
        keyboardManager.getContextInfo(topicScopeKey) ??
        (pinnedMessageManager.getContextLimit(topicScopeKey) > 0
          ? { tokensUsed: 0, tokensLimit: pinnedMessageManager.getContextLimit(topicScopeKey) }
          : null);
      const topicModel = getStoredModel(topicScopeKey);
      const topicAgent = await resolveProjectAgent(getStoredAgent(topicScopeKey), topicScopeKey);
      const variantName = formatVariantForButton(topicModel.variant || "default");
      const topicKeyboard = createMainKeyboard(
        topicAgent,
        topicModel,
        topicContextInfo ?? undefined,
        variantName,
      );

      await ctx.api.sendMessage(
        ctx.chat.id,
        t(BOT_I18N_KEY.NEW_TOPIC_CREATED, { title: session.title }),
        {
          ...getThreadSendOptions(topicThreadId),
          reply_markup: topicKeyboard,
        },
      );

      const topicLink = buildTopicThreadLink(ctx.chat, topicThreadId);
      if (!topicLink) {
        throw new Error("Unable to build topic link");
      }

      await answerCallbackQuerySafely(ctx);
      await ctx.reply(
        t(BOT_I18N_KEY.SESSIONS_CREATED_TOPIC_LINK, {
          title: session.title,
          topic: formatTopicTitle(session.title, session.title),
          url: topicLink,
        }),
        getThreadSendOptions(scope?.threadId ?? null),
      );
      await ctx.deleteMessage().catch(() => {});
      return true;
    }

    logger.info(
      `[Bot] Session selected: id=${session.id}, title="${session.title}", project=${currentProject.worktree}`,
    );

    const sessionInfo: SessionInfo = {
      id: session.id,
      title: session.title,
      directory: currentProject.worktree,
    };
    setCurrentSession(sessionInfo, scopeKey);
    summaryAggregator.setSession(session.id);
    clearInteractionWithScope(INTERACTION_CLEAR_REASON.SESSION_SWITCHED, scopeKey);

    await answerCallbackQuerySafely(ctx);

    let loadingMessageId: number | null = null;
    if (ctx.chat) {
      try {
        const loadingMessage = await ctx.api.sendMessage(
          ctx.chat.id,
          t("sessions.loading_context"),
          getThreadSendOptions(scope?.threadId ?? null),
        );
        loadingMessageId = loadingMessage.message_id;
      } catch (err) {
        logger.error("[Sessions] Failed to send loading message:", err);
      }
    }

    // Initialize pinned message manager if not already
    if (usePinned && !pinnedMessageManager.isInitialized(scopeKey) && ctx.chat) {
      pinnedMessageManager.initialize(ctx.api, ctx.chat.id, scopeKey, scope?.threadId ?? null);
    }

    // Initialize keyboard manager if not already
    if (ctx.chat) {
      keyboardManager.initialize(ctx.api, ctx.chat.id, scopeKey);
    }

    if (usePinned && pinnedMessageManager.getContextLimit(scopeKey) === 0) {
      await pinnedMessageManager.refreshContextLimit(scopeKey);
    }

    if (usePinned) {
      try {
        // Create new pinned message for this session
        await pinnedMessageManager.onSessionChange(session.id, session.title, scopeKey);
        // Load context from session history (for existing sessions)
        // Wait for it to complete so keyboard has correct context
        await pinnedMessageManager.loadContextFromHistory(
          session.id,
          currentProject.worktree,
          scopeKey,
        );
      } catch (err) {
        logger.error("[Bot] Error initializing pinned message:", err);
      }
    }

    if (ctx.chat) {
      const chatId = ctx.chat.id;

      // Update keyboard with loaded context (callback executes async via setImmediate, so update manually)
      const contextInfo =
        (usePinned ? pinnedMessageManager.getContextInfo(scopeKey) : null) ??
        keyboardManager.getContextInfo(scopeKey);
      if (contextInfo) {
        keyboardManager.updateContext(contextInfo.tokensUsed, contextInfo.tokensLimit, scopeKey);
      } else if (usePinned && pinnedMessageManager.getContextLimit(scopeKey) > 0) {
        keyboardManager.updateContext(0, pinnedMessageManager.getContextLimit(scopeKey), scopeKey);
      }

      // Delete loading message
      if (loadingMessageId) {
        try {
          await ctx.api.deleteMessage(chatId, loadingMessageId);
        } catch (err) {
          logger.debug("[Sessions] Failed to delete loading message:", err);
        }
      }

      // Send session selection confirmation with updated keyboard
      const keyboard = keyboardManager.getKeyboard(scopeKey);
      try {
        await ctx.api.sendMessage(chatId, t("sessions.selected", { title: session.title }), {
          reply_markup: keyboard,
          ...getThreadSendOptions(scope?.threadId ?? null),
        });
      } catch (err) {
        logger.error("[Sessions] Failed to send selection message:", err);
      }

      // Send preview asynchronously
      safeBackgroundTask({
        taskName: "sessions.sendPreview",
        task: () =>
          sendSessionPreview(
            ctx.api,
            chatId,
            scope?.threadId ?? null,
            session.title,
            session.id,
            currentProject.worktree,
          ),
      });
    }

    await ctx.deleteMessage().catch(() => {});
  } catch (error) {
    clearInteractionWithScope(INTERACTION_CLEAR_REASON.SESSION_SELECT_ERROR, scopeKey);
    logger.error("[Sessions] Error selecting session:", error);
    await answerCallbackQuerySafely(ctx);
    await replySessionSelectError(ctx, scope, error);
  }

  return true;
}

/** Callback acknowledgement is only valid for callback queries, not for commands. */
async function answerCallbackQuerySafely(ctx: Context): Promise<void> {
  if (!ctx.callbackQuery) {
    return;
  }

  try {
    await ctx.answerCallbackQuery();
  } catch (err) {
    logger.debug("[Sessions] Failed to answer callback query:", err);
  }
}

async function replySessionSelectError(
  ctx: Context,
  scope: ConversationScope | null,
  error: unknown,
): Promise<void> {
  const errorText = getErrorText(error);
  if (errorText.includes(TELEGRAM_ERROR_MARKER.NOT_ENOUGH_RIGHTS_CREATE_TOPIC)) {
    await ctx.reply(
      t(BOT_I18N_KEY.NEW_TOPIC_CREATE_NO_RIGHTS),
      getThreadSendOptions(scope?.threadId ?? null),
    );
    return;
  }

  await ctx.reply(t("sessions.select_error"), getThreadSendOptions(scope?.threadId ?? null));
}

/**
 * After switching into a session, replay its last visible turn at full length.
 * This deliberately reuses the /last code path instead of a short preview: the
 * usual reason for switching is that the answer arrived while a different
 * session was in focus, so the user has never seen it. An abbreviated preview
 * was useless and forced a manual /last every time.
 */
async function sendSessionPreview(
  api: Context["api"],
  chatId: number,
  threadId: number | null,
  sessionTitle: string,
  sessionId: string,
  directory: string,
): Promise<void> {
  try {
    const result = await sendLastSessionMessage({
      api,
      chatId,
      threadId,
      sessionId,
      sessionDirectory: directory,
    });

    if (result === "empty") {
      await api.sendMessage(chatId, t("sessions.preview.empty"), getThreadSendOptions(threadId));
    }
  } catch (err) {
    logger.error("[Sessions] Failed to send session preview message:", err);
  }

  logger.debug(`[Sessions] Replayed last message for session ${sessionId} (${sessionTitle})`);
}
