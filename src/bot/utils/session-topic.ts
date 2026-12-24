import type { Context } from "grammy";
import { getStoredAgent, resolveProjectAgent } from "../../agent/manager.js";
import { keyboardManager } from "../../keyboard/manager.js";
import { getStoredModel } from "../../model/manager.js";
import { pinnedMessageManager } from "../../pinned/manager.js";
import { ingestSessionInfoForCache } from "../../session/cache-manager.js";
import { setCurrentSession } from "../../session/manager.js";
import {
  TOPIC_SESSION_STATUS,
  getCurrentProject,
  setCurrentAgent,
  setCurrentProject,
  type ProjectInfo,
} from "../../settings/manager.js";
import { summaryAggregator } from "../../summary/aggregator.js";
import { TOPIC_COLORS } from "../../topic/colors.js";
import {
  getTopicBindingBySessionId,
  registerTopicSessionBinding,
} from "../../topic/manager.js";
import { formatTopicTitle } from "../../topic/title-format.js";
import { formatVariantForButton } from "../../variant/manager.js";
import { t } from "../../i18n/index.js";
import { BOT_I18N_KEY } from "../constants.js";
import { createScopeKeyFromParams, getThreadSendOptions, SCOPE_CONTEXT } from "../scope.js";
import { createMainKeyboard } from "./keyboard.js";
import { buildTopicThreadLinkForChatId } from "./topic-link.js";
import { logger } from "../../utils/logger.js";

export interface SessionTopicResult {
  created: boolean;
  chatId: number;
  threadId: number;
  topicName: string;
  link: string | null;
  scopeKey: string;
}

export interface OpenSessionInNewTopicInput {
  api: Context["api"];
  chatId: number;
  session: { id: string; title: string; directory: string };
  project: ProjectInfo;
  sourceScopeKey?: string;
  topicTitle?: string;
  ensureEventSubscription?: (directory: string) => Promise<void>;
}

/**
 * Put an existing session into its own Telegram forum topic (or return the
 * existing topic binding if it already has one). Used by the Telegram MCP
 * control endpoint so any agent can surface a hidden/unbound session.
 */
export async function openSessionInNewTopic(
  input: OpenSessionInNewTopicInput,
): Promise<SessionTopicResult> {
  const existing = getTopicBindingBySessionId(input.session.id);
  if (existing) {
    return {
      created: false,
      chatId: existing.chatId,
      threadId: existing.threadId,
      topicName: existing.topicName ?? formatTopicTitle(input.session.title, input.session.title),
      link: buildTopicThreadLinkForChatId(existing.chatId, existing.threadId),
      scopeKey: existing.scopeKey,
    };
  }

  const topicName = formatTopicTitle(input.topicTitle?.trim() || input.session.title, input.session.title);
  const createdTopic = await input.api.createForumTopic(input.chatId, topicName, {
    icon_color: TOPIC_COLORS.BLUE,
  });
  const topicThreadId = createdTopic.message_thread_id;
  const topicScopeKey = createScopeKeyFromParams({
    chatId: input.chatId,
    threadId: topicThreadId,
    context: SCOPE_CONTEXT.GROUP_TOPIC,
  });

  const sessionInfo = {
    id: input.session.id,
    title: input.session.title,
    directory: input.session.directory,
  };

  setCurrentProject(input.project, topicScopeKey);
  setCurrentSession(sessionInfo, topicScopeKey);
  const sourceScopeKey = input.sourceScopeKey ?? topicScopeKey;
  const agent = await resolveProjectAgent(getStoredAgent(sourceScopeKey), sourceScopeKey);
  setCurrentAgent(agent, topicScopeKey);

  registerTopicSessionBinding({
    scopeKey: topicScopeKey,
    chatId: input.chatId,
    threadId: topicThreadId,
    sessionId: input.session.id,
    projectId: input.project.id,
    projectWorktree: input.project.worktree,
    topicName,
    status: TOPIC_SESSION_STATUS.ACTIVE,
  });

  summaryAggregator.setSession(input.session.id);
  await ingestSessionInfoForCache(input.session).catch((error) => {
    logger.debug("[SessionTopic] Failed to ingest session cache entry", { error });
  });

  if (input.ensureEventSubscription) {
    await input.ensureEventSubscription(input.session.directory).catch((error) => {
      logger.warn("[SessionTopic] Failed to ensure event subscription", {
        directory: input.session.directory,
        error,
      });
    });
  }

  if (!pinnedMessageManager.isInitialized(topicScopeKey)) {
    pinnedMessageManager.initialize(input.api, input.chatId, topicScopeKey, topicThreadId);
  }
  keyboardManager.initialize(input.api, input.chatId, topicScopeKey);

  try {
    await pinnedMessageManager.onSessionChange(input.session.id, input.session.title, topicScopeKey);
    await pinnedMessageManager.loadContextFromHistory(
      input.session.id,
      input.session.directory,
      topicScopeKey,
    );
  } catch (error) {
    logger.error("[SessionTopic] Failed to prepare topic pinned message", error);
  }

  const contextInfo =
    pinnedMessageManager.getContextInfo(topicScopeKey) ??
    keyboardManager.getContextInfo(topicScopeKey) ??
    (pinnedMessageManager.getContextLimit(topicScopeKey) > 0
      ? { tokensUsed: 0, tokensLimit: pinnedMessageManager.getContextLimit(topicScopeKey) }
      : null);
  const model = getStoredModel(topicScopeKey);
  const variantName = formatVariantForButton(model.variant || "default");
  const keyboard = createMainKeyboard(
    agent,
    model,
    contextInfo ?? undefined,
    variantName,
  );

  await input.api.sendMessage(
    input.chatId,
    t(BOT_I18N_KEY.NEW_TOPIC_CREATED, { title: input.session.title }),
    {
      ...getThreadSendOptions(topicThreadId),
      reply_markup: keyboard,
    },
  );

  // Keep the group's current project context in sync when there is none yet.
  if (!getCurrentProject(sourceScopeKey) && input.project) {
    setCurrentProject(input.project, sourceScopeKey);
  }

  return {
    created: true,
    chatId: input.chatId,
    threadId: topicThreadId,
    topicName,
    link: buildTopicThreadLinkForChatId(input.chatId, topicThreadId),
    scopeKey: topicScopeKey,
  };
}
