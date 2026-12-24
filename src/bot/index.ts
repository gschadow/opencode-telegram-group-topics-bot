import { Bot, Context, InputFile, NextFunction } from "grammy";
import fs from "node:fs/promises";
import { SocksProxyAgent } from "socks-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
import { config } from "../config.js";
import { authMiddleware } from "./middleware/auth.js";
import { interactionGuardMiddleware } from "./middleware/interaction-guard.js";
import { scheduledOutputTopicMiddleware } from "./middleware/scheduled-output-topic.js";
import { unknownCommandMiddleware } from "./middleware/unknown-command.js";
import { BOT_COMMANDS, getLocalizedDmBotCommands } from "./commands/definitions.js";
import { startCommand } from "./commands/start.js";
import { helpCommand } from "./commands/help.js";
import { lastCommand } from "./commands/last.js";
import { statusCommand } from "./commands/status.js";
import { costLimitCommand } from "./commands/costlimit.js";
import {
  AGENT_MODE_BUTTON_TEXT_PATTERN,
  MODEL_BUTTON_TEXT_PATTERN,
  VARIANT_BUTTON_TEXT_PATTERN,
} from "./message-patterns.js";
import { sessionsCommand, handleSessionSelect } from "./commands/sessions.js";
import { createNewCommand } from "./commands/new.js";
import { projectsCommand, handleProjectSelect, handleProjectPathTextInput } from "./commands/projects.js";
import { mcpsCommand, handleMcpsCallback } from "./commands/mcps.js";
import { openCommand, handleOpenCallback } from "./commands/open.js";
import { taskCommand, handleTaskTextAnswer } from "./commands/task.js";
import { handleTaskListCallback, taskListCommand } from "./commands/tasklist.js";
import { abortCommand } from "./commands/abort.js";
import { resumeCommand } from "./commands/resume.js";
import { cancelCommand } from "./commands/cancel.js";
import { opencodeStartCommand } from "./commands/opencode-start.js";
import { opencodeStopCommand } from "./commands/opencode-stop.js";
import { renameCommand, handleRenameCancel, handleRenameTextAnswer } from "./commands/rename.js";
import {
  commandsCommand,
  handleCommandsCallback,
  handleCommandTextArguments,
} from "./commands/commands.js";
import {
  handleSkillTextArguments,
  handleSkillsCallback,
  skillsCommand,
} from "./commands/skills.js";
import { ttsCommand } from "./commands/tts.js";
import {
  handleQuestionCallback,
  showCurrentQuestion,
  handleQuestionTextAnswer,
} from "./handlers/question.js";
import { handlePermissionCallback, showPermissionRequest } from "./handlers/permission.js";
import { handleAgentSelect, showAgentSelectionMenu } from "./handlers/agent.js";
import { handleModelSelect, showModelSelectionMenu } from "./handlers/model.js";
import { handleVariantSelect, showVariantSelectionMenu } from "./handlers/variant.js";
import { handleContextButtonPress, handleCompactConfirm } from "./handlers/context.js";
import { handleSessionGateCallback } from "./handlers/session-gate.js";
import { handlePromptRetryCallback } from "./handlers/prompt-retry.js";
import { handleInlineMenuCancel } from "./handlers/inline-menu.js";
import { questionManager } from "../question/manager.js";
import { interactionManager } from "../interaction/manager.js";
import { clearAllInteractionState } from "../interaction/cleanup.js";
import { keyboardManager } from "../keyboard/manager.js";
import { subscribeToEvents, stopEventListening } from "../opencode/events.js";
import { summaryAggregator } from "../summary/aggregator.js";
import {
  formatSummaryWithRawFallback,
  formatToolInfo,
  getAssistantParseMode,
} from "../summary/formatter.js";
import { renderSubagentCards } from "../summary/subagent-formatter.js";
import { ingestSessionInfoForCache } from "../session/cache-manager.js";
import { logger } from "../utils/logger.js";
import { safeBackgroundTask } from "../utils/safe-background-task.js";
import { formatLateralPromptNotice } from "./utils/lateral-prompt.js";
import { startControlServer, stopControlServer } from "./control-server.js";
import { pinnedMessageManager } from "../pinned/manager.js";
import { taskCreationManager } from "../scheduled-task/creation-manager.js";
import { t } from "../i18n/index.js";
import { clearPromptResponseMode, processUserPrompt } from "./handlers/prompt.js";
import { queueCoalescedPrompt } from "./handlers/prompt-coalescer.js";
import { handleVoiceMessage } from "./handlers/voice.js";
import { handleDocumentMessage } from "./handlers/document.js";
import { handleVideoMessage } from "./handlers/video.js";
import { downloadTelegramFile, removeDownloadedFile, toDataUri } from "./utils/file-download.js";
import { editBotRenderedPart, editBotText } from "./utils/telegram-text.js";
import { sendBotRenderedPart, sendBotText } from "./utils/telegram-text.js";
import {
  getTelegramRetryAfterMs,
  isTelegramMessageGoneError,
  isTelegramMessageNotModifiedError,
  retryOnTelegramRateLimit,
} from "./utils/send-with-markdown-fallback.js";
import { extractCommandName } from "./utils/commands.js";
import {
  isOperationAbortedSessionError,
  SessionErrorThrottle,
} from "./utils/session-error-filter.js";
import { getModelCapabilities, supportsInput } from "../model/capabilities.js";
import { invalidateSessionModel, readScopeSessionModel } from "../model/session-state.js";
import { getCurrentProject, getScopedSessions } from "../settings/manager.js";
import {
  GLOBAL_SCOPE_KEY,
  SCOPE_CONTEXT,
  getChatActionThreadOptions,
  getScopeFromContext,
  getThreadSendOptions,
} from "./scope.js";
import { TelegramRateLimiter } from "./telegram-rate-limiter.js";
import { heartbeatPollSucceeded, heartbeatStarted } from "../runtime/heartbeat.js";

// Telegram Bot API calls (sendMessage, editMessageText, ...) must not be able
// to block forever. grammY's polling loop awaits update handlers, so one hung
// fetch inside a handler stops all `getUpdates` calls: the bot stays "active"
// and keeps logging its event-loop heartbeat, but is deaf. With a timeout the
// handler fails fast (and is reported); without one only a restart recovers.
const TELEGRAM_API_TIMEOUT_MS = 30_000;
// Uploads legitimately take longer than a JSON call.
const TELEGRAM_UPLOAD_TIMEOUT_MS = 300_000;
const TELEGRAM_UPLOAD_METHODS = new Set([
  "sendDocument",
  "sendPhoto",
  "sendVideo",
  "sendAudio",
  "sendAnimation",
  "sendVoice",
  "sendVideoNote",
  "sendSticker",
  "setChatPhoto",
  "uploadStickerFile",
]);
import type { Event as OpenCodeEvent, FilePartInput } from "../opencode/v1-types.js";
import { getSessionRouteTarget, listAllTopicBindings } from "../topic/manager.js";
import { BOT_COMMAND, DM_ALLOWED_COMMANDS } from "./commands/constants.js";
import { INTERACTION_CLEAR_REASON } from "../interaction/constants.js";
import { BOT_I18N_KEY, CHAT_TYPE, GENERAL_TOPIC, TELEGRAM_CHAT_FIELD } from "./constants.js";
import { TELEGRAM_CHAT_ACTION } from "./telegram-constants.js";
import { syncTopicTitleForSession } from "../topic/title-sync.js";
import { sendTtsResponseForSession } from "./utils/send-tts-response.js";
import { consumePendingCompactionNotice } from "./utils/pending-compaction-notices.js";
import { LiveStream } from "./streaming/live-stream.js";
import { contextStateManager } from "../context/manager.js";
import { getCurrentSession, getSessionById, setCurrentSession } from "../session/manager.js";
import { loadLastAssistantMessage } from "../session/history.js";
import { formatContextForButton } from "./utils/keyboard.js";
import { SessionOutputCoordinator } from "./session-output-coordinator.js";
import { assistantRunState } from "./assistant-run-state.js";
import { formatAssistantRunFooter } from "./utils/assistant-run-footer.js";
import { renderAssistantFinalPartsSafe } from "./utils/assistant-rendering.js";
import { sendTableImages } from "./utils/send-table-images.js";
import { formatToolMessageHtml } from "./utils/tool-message.js";

let botInstance: Bot<Context> | null = null;
const initializedCommandChats = new Set<number>();
const renamedGeneralTopicChats = new Set<number>();
const DM_ALLOWED_COMMAND_SET = new Set<string>(DM_ALLOWED_COMMANDS);
const telegramRateLimiter = new TelegramRateLimiter();
// v2 exposes a single global event stream. The bot registers one callback for
// every project directory; the events layer deduplicates identical callbacks
// so a global event is dispatched (and aggregated) exactly once.
let sharedEventCallback: ((event: OpenCodeEvent) => void) | null = null;

async function ensureGeneralTopicName(ctx: Context): Promise<void> {
  if (!ctx.chat || ctx.chat.type === CHAT_TYPE.PRIVATE) {
    return;
  }

  if (renamedGeneralTopicChats.has(ctx.chat.id)) {
    return;
  }

  const isForumEnabled = Reflect.get(ctx.chat, TELEGRAM_CHAT_FIELD.IS_FORUM) === true;
  if (!isForumEnabled) {
    return;
  }

  try {
    await ctx.api.editGeneralForumTopic(ctx.chat.id, GENERAL_TOPIC.NAME);
    renamedGeneralTopicChats.add(ctx.chat.id);
    logger.info(`[Bot] Renamed General topic in chat ${ctx.chat.id} to "${GENERAL_TOPIC.NAME}"`);
  } catch (error) {
    logger.debug("[Bot] Failed to rename General topic", {
      chatId: ctx.chat.id,
      error,
    });
  }
}

function rememberScopeTarget(ctx: Context): void {
  const scope = getScopeFromContext(ctx);
  if (!scope) {
    return;
  }

  telegramRateLimiter.setActiveScopeKey(scope.key);
}

function isReplyKeyboardControlText(text: string): boolean {
  return (
    AGENT_MODE_BUTTON_TEXT_PATTERN.test(text) ||
    MODEL_BUTTON_TEXT_PATTERN.test(text) ||
    VARIANT_BUTTON_TEXT_PATTERN.test(text) ||
    /^📊(?:\s|$)/.test(text) ||
    text === t("keyboard.general_defaults")
  );
}

function bindBotInstance(bot: Bot<Context>): void {
  botInstance = bot;
}

function getTargetBySessionId(
  sessionId: string,
): { chatId: number; threadId: number | null; scopeKey: string } | null {
  const target = getSessionRouteTarget(sessionId);
  if (!target) {
    return null;
  }

  return {
    chatId: target.chatId,
    threadId: target.threadId,
    scopeKey: target.scopeKey,
  };
}

function extractSessionTitleUpdate(
  event: OpenCodeEvent,
): { sessionId: string; title: string; directory?: string } | null {
  if (event.type !== "session.updated") {
    return null;
  }

  const eventProperties = event.properties as {
    info?: { id?: unknown; title?: unknown; directory?: unknown };
    session?: { id?: unknown; title?: unknown; directory?: unknown };
    sessionID?: unknown;
    title?: unknown;
    directory?: unknown;
  };

  // Opencode V2 emits `directory: ""` on session.updated (instead of omitting
  // it). An empty string is not a usable directory: it used to win the
  // `?? stored.directory` fallback below, make `if (directory)` false, and
  // thereby block the stored title from ever being updated.
  const infoDirectory = (() => {
    const fromInfo = eventProperties.info?.directory;
    if (typeof fromInfo === "string" && fromInfo.length > 0) {
      return fromInfo;
    }
    const fromTop = eventProperties.directory;
    if (typeof fromTop === "string" && fromTop.length > 0) {
      return fromTop;
    }
    return undefined;
  })();

  const infoSessionId =
    typeof eventProperties.info?.id === "string" ? eventProperties.info.id : null;
  const infoTitle =
    typeof eventProperties.info?.title === "string" ? eventProperties.info.title : null;
  if (infoSessionId && infoTitle) {
    return { sessionId: infoSessionId, title: infoTitle, directory: infoDirectory };
  }

  const sessionId =
    typeof eventProperties.session?.id === "string"
      ? eventProperties.session.id
      : typeof eventProperties.sessionID === "string"
        ? eventProperties.sessionID
        : null;

  const title =
    typeof eventProperties.session?.title === "string"
      ? eventProperties.session.title
      : typeof eventProperties.title === "string"
        ? eventProperties.title
        : null;

  const sessionDirectory =
    typeof eventProperties.session?.directory === "string" && eventProperties.session.directory.length > 0
      ? eventProperties.session.directory
      : infoDirectory;

  if (!sessionId || !title) {
    return null;
  }

  return { sessionId, title, directory: sessionDirectory };
}

const TELEGRAM_DOCUMENT_CAPTION_MAX_LENGTH = 1024;
const SUBAGENT_STREAM_PREFIX = "🧩";
const TODO_STREAM_PREFIX = "__todo__";
const TOOL_STREAM_PREFIX = "__tool__";
const SESSION_ERROR_MESSAGE_MAX_LENGTH = 3500;
const FINAL_DELIVERY_SETTLE_MS = Math.max(1500, config.bot.responseStreamThrottleMs + 500);
const FILE_MUTATION_TOOLS = new Set(["write", "edit", "apply_patch"]);
const sessionErrorThrottle = new SessionErrorThrottle(3000);

function getToolStreamKey(callId: string): string {
  return `${TOOL_STREAM_PREFIX}:${callId}`;
}

async function finalizeSessionDelivery(
  sessionId: string,
  pendingCompletionText: string | null,
): Promise<boolean> {
  let deliveryComplete = false;

  try {
    await liveStream.flushSession(sessionId);
    let textToDeliver = pendingCompletionText;
    if (!textToDeliver) {
      const session = getSessionById(sessionId);
      if (session?.directory) {
        const lastMessage = await loadLastAssistantMessage(sessionId, session.directory).catch(
          () => null,
        );
        if (lastMessage) {
          textToDeliver = lastMessage.text;
          logger.debug("[Bot] Delivering assistant text from API fallback", {
            sessionId,
            textLen: textToDeliver.length,
          });
        }
      }
    }
    if (textToDeliver) {
      deliveryComplete = await deliverAssistantCompletion(sessionId, textToDeliver)
        .then(() => true)
        .catch((error) => {
          logger.error("[Bot] Failed to deliver pending assistant completion", {
            sessionId,
            error,
          });
          return false;
        });
    } else {
      deliveryComplete = true;
    }

    if (!deliveryComplete) {
      return false;
    }

    // The answer is already delivered at this point. Cleanup only removes
    // transient stream messages and refreshes the pin, so a failure here must
    // not fail the final delivery: doing so left the pending completion in the
    // coordinator, and the next prompt re-delivered the same answer (duplicate)
    // while the prompt handler surfaced a generic error.
    try {
      await liveStream.cleanupAfterFinalDelivery(sessionId);
    } catch (error) {
      logger.warn("[Bot] Post-delivery cleanup failed; answer was already delivered", {
        sessionId,
        error,
      });
    }

    const target = getTargetBySessionId(sessionId);
    if (target && pinnedMessageManager.isInitialized(target.scopeKey)) {
      syncKeyboardContextFromPinnedState(target.scopeKey);
      await pinnedMessageManager.flush(target.scopeKey).catch((error) => {
        logger.warn("[Bot] Failed to flush pinned message after delivery", {
          sessionId,
          error,
        });
      });
    }
  } finally {
    if (deliveryComplete) {
      // Coordinator decides when this finalize attempt is the committed final delivery.
    }
  }

  return deliveryComplete;
}

const sessionOutputCoordinator = new SessionOutputCoordinator({
  settleMs: FINAL_DELIVERY_SETTLE_MS,
  onFinalizeSession: finalizeSessionDelivery,
  onFinalDeliveryCommitted: async (sessionId) => {
    summaryAggregator.stopTypingIndicator(sessionId);
    await liveStream.sealCurrentMessage(sessionId, true);
  },
  handlers: {
    onAssistantUpdate: async ({ sessionId, messageId, text }) => {
      await liveStream.updateAssistant(sessionId, messageId, text);
    },
    onAssistantComplete: async ({ sessionId, messageId, text }) => {
      await liveStream.completeAssistant(sessionId, messageId, text);
    },
    onTool: async ({ sessionId, toolInfo }) => {
      if (!botInstance) {
        logger.error("Bot or chat ID not available for sending tool notification");
        return;
      }

      const isFileMutationTool = FILE_MUTATION_TOOLS.has(toolInfo.tool);
      if (config.bot.hideToolCallMessages || isFileMutationTool || toolInfo.tool === "task") {
        return;
      }

      try {
        const target = getTargetBySessionId(sessionId);
        const projectWorktree = target ? getCurrentProject(target.scopeKey)?.worktree : undefined;
        const toolMessage = formatToolMessageHtml(toolInfo, { projectWorktree });
        if (!toolMessage) {
          return;
        }

        const streamKey =
          toolInfo.tool === "todowrite" ? TODO_STREAM_PREFIX : getToolStreamKey(toolInfo.callId);

        await liveStream.breakServiceBoundary(sessionId);
        liveStream.replaceServiceByPrefix(sessionId, streamKey, toolMessage.plain, toolMessage.html);
      } catch (err) {
        logger.error("Failed to send tool notification to Telegram:", err);
      }
    },
    onSubagent: async ({ sessionId, subagents }) => {
      if (config.bot.hideToolCallMessages) {
        return;
      }

      try {
        await liveStream.breakServiceBoundary(sessionId);
        const renderedCards = renderSubagentCards(subagents);
        liveStream.replaceServiceByPrefix(sessionId, SUBAGENT_STREAM_PREFIX, renderedCards);
      } catch (err) {
        logger.error("Failed to render subagent activity for Telegram:", err);
      }
    },
    onToolFile: async ({ sessionId, fileInfo }) => {
      if (!botInstance) {
        logger.error("Bot or chat ID not available for sending file");
        return;
      }

      if (config.bot.hideToolFileMessages) {
        return;
      }

      try {
        const target = getTargetBySessionId(sessionId);
        const projectWorktree = target ? getCurrentProject(target.scopeKey)?.worktree : undefined;
        const toolMessage = formatToolInfo(fileInfo, projectWorktree);
        const caption = prepareDocumentCaption(toolMessage || fileInfo.fileData.caption);

        await liveStream.sealCurrentMessage(sessionId, false, true);
        await sendSessionDocumentMessage(sessionId, {
          ...fileInfo.fileData,
          caption,
        });
      } catch (err) {
        logger.error("Failed to send file to Telegram:", err);
      }
    },
    onQuestion: async ({ sessionId, questions, requestId }) => {
      if (!botInstance) {
        logger.error("Bot or chat ID not available for showing questions");
        return;
      }

      await liveStream.sealCurrentMessage(sessionId, true);

      const target = getTargetBySessionId(sessionId);
      if (!target) {
        return;
      }

      if (questionManager.isActive(target.scopeKey)) {
        logger.warn("[Bot] Replacing active poll with a new one");

        const previousMessageIds = questionManager.getMessageIds(target.scopeKey);
        for (const messageId of previousMessageIds) {
          await botInstance.api.deleteMessage(target.chatId, messageId).catch(() => {});
        }

        clearAllInteractionState(
          INTERACTION_CLEAR_REASON.QUESTION_REPLACED_BY_NEW_POLL,
          target.scopeKey,
        );
      }

      logger.info(
        `[Bot] Received ${questions.length} questions from agent, requestID=${requestId}`,
      );
      questionManager.startQuestions(questions, requestId, target.scopeKey);
      await showCurrentQuestion(botInstance.api, target.chatId, target.scopeKey, target.threadId);
    },
    onPermission: async ({ sessionId, request }) => {
      if (!botInstance) {
        logger.error("Bot or chat ID not available for showing permission request");
        return;
      }

      const target = getTargetBySessionId(sessionId);
      if (!target) {
        return;
      }

      await liveStream.sealCurrentMessage(sessionId);

      logger.info(
        `[Bot] Received permission request from agent: type=${request.permission}, requestID=${request.id}`,
      );
      await showPermissionRequest(
        botInstance.api,
        target.chatId,
        request,
        target.scopeKey,
        target.threadId,
      );
    },
    onThinking: async ({ sessionId, thinkingText }) => {
      if (config.bot.hideThinkingMessages || !botInstance) {
        return;
      }

      const target = getTargetBySessionId(sessionId);
      if (!target) {
        return;
      }

      logger.debug("[Bot] Agent started thinking", { sessionId });
      await liveStream.showThinking(sessionId, thinkingText || t("bot.thinking"));
    },
    onSessionError: async ({ sessionId, message }) => {
      if (!botInstance) {
        clearPromptResponseMode(sessionId);
        assistantRunState.clearRun(sessionId, "session_error_no_bot");
        return;
      }

      const target = getTargetBySessionId(sessionId);
      if (!target) {
        clearPromptResponseMode(sessionId);
        assistantRunState.clearRun(sessionId, "session_error_no_target");
        return;
      }

      clearPromptResponseMode(sessionId);
      assistantRunState.clearRun(sessionId, "session_error");
      await liveStream.flushSession(sessionId);
      await liveStream.sealCurrentMessage(sessionId, true);

      const normalizedMessage = message.trim() || t("common.unknown_error");
      if (isOperationAbortedSessionError(normalizedMessage)) {
        logger.info(`[Bot] Suppressing session.abort error notification for ${sessionId}`);
        return;
      }

      if (sessionErrorThrottle.shouldSuppress(sessionId, normalizedMessage)) {
        logger.debug(`[Bot] Suppressing duplicate session.error notification for ${sessionId}`);
        return;
      }

      const truncatedMessage =
        normalizedMessage.length > SESSION_ERROR_MESSAGE_MAX_LENGTH
          ? `${normalizedMessage.slice(0, SESSION_ERROR_MESSAGE_MAX_LENGTH - 3)}...`
          : normalizedMessage;

      await botInstance.api
        .sendMessage(target.chatId, t("bot.session_error", { message: truncatedMessage }), {
          ...getThreadSendOptions(target.threadId),
        })
        .catch((err) => {
          logger.error("[Bot] Failed to send session.error message:", err);
        });
    },
    onSessionRetry: async ({ sessionId, retryInfo }) => {
      if (!botInstance) {
        return;
      }

      const normalizedMessage = retryInfo.message.trim() || t("common.unknown_error");
      const truncatedMessage =
        normalizedMessage.length > SESSION_ERROR_MESSAGE_MAX_LENGTH
          ? `${normalizedMessage.slice(0, SESSION_ERROR_MESSAGE_MAX_LENGTH - 3)}...`
          : normalizedMessage;

      const retryMessage = t("bot.session_retry", { message: truncatedMessage });
      liveStream.pushServiceUpdate(sessionId, retryMessage);
    },
  },
});

function isGroupGeneralControlScope(ctx: Context): boolean {
  const scope = getScopeFromContext(ctx);
  const isForumEnabled =
    ctx.chat?.type === CHAT_TYPE.SUPERGROUP &&
    Reflect.get(ctx.chat, TELEGRAM_CHAT_FIELD.IS_FORUM) === true;

  return Boolean(isForumEnabled && scope?.context === SCOPE_CONTEXT.GROUP_GENERAL && ctx.chat);
}

async function replyGeneralControlPromptRestriction(ctx: Context): Promise<void> {
  await ctx.reply(
    t(BOT_I18N_KEY.GROUP_GENERAL_PROMPTS_DISABLED),
    getThreadSendOptions(getScopeFromContext(ctx)?.threadId ?? null),
  );
}

function prepareDocumentCaption(caption: string): string {
  const normalizedCaption = caption.trim();
  if (!normalizedCaption) {
    return "";
  }

  if (normalizedCaption.length <= TELEGRAM_DOCUMENT_CAPTION_MAX_LENGTH) {
    return normalizedCaption;
  }

  return `${normalizedCaption.slice(0, TELEGRAM_DOCUMENT_CAPTION_MAX_LENGTH - 3)}...`;
}

async function deliverAssistantCompletion(sessionId: string, messageText: string): Promise<void> {
  const normalizedMessageText = messageText.trim();
  if (!normalizedMessageText) {
    return;
  }

  const currentRun = assistantRunState.getRun(sessionId);
  const finalMessageText = currentRun
    ? `${normalizedMessageText}\n\n${formatAssistantRunFooter(currentRun)}`
    : normalizedMessageText;

  if (!botInstance) {
    clearPromptResponseMode(sessionId);
    logger.error("Bot not available for sending message");
    return;
  }

  const target = getTargetBySessionId(sessionId);
  if (!target) {
    clearPromptResponseMode(sessionId);
    return;
  }

  syncKeyboardContextFromPinnedState(target.scopeKey);

  try {
    const activeBot = botInstance;
    if (!activeBot) {
      clearPromptResponseMode(sessionId);
      return;
    }

    const finalRender = renderAssistantFinalPartsSafe(finalMessageText);
    const finalParts = finalRender.parts;
    const formattedParts = formatSummaryWithRawFallback(finalMessageText);

    if (formattedParts.length === 1) {
      const finalizedInPlace = await liveStream.finalizeCurrentMessage(sessionId, {
        includeKeyboard: keyboardManager.isInitialized(target.scopeKey),
        renderedPart: finalParts[0],
      });

      if (finalizedInPlace) {
        await sendTableImages({
          api: activeBot.api,
          chatId: target.chatId,
          threadId: target.threadId,
          images: finalRender.images,
          sessionId,
        });

        const ttsSent = await sendTtsResponseForSession({
          api: activeBot.api,
          sessionId,
          chatId: target.chatId,
          threadId: target.threadId,
          text: normalizedMessageText,
        });

        logger.debug("[Bot] Assistant completion finalized in place", {
          sessionId,
          ttsSent,
        });
        assistantRunState.finishRun(sessionId, "final_delivery_in_place");
        return;
      }
    }

    for (let index = 0; index < finalParts.length; index++) {
      const isLastPart = index === finalParts.length - 1;

      while (true) {
        try {
          await sendBotRenderedPart({
            api: activeBot.api,
            chatId: target.chatId,
            part: finalParts[index],
            options: {
              ...(isLastPart && keyboardManager.isInitialized(target.scopeKey)
                ? { reply_markup: keyboardManager.getKeyboard(target.scopeKey) }
                : {}),
              disable_notification: !isLastPart,
              ...getThreadSendOptions(target.threadId),
            },
          });
          break;
        } catch (error) {
          const retryAfterMs = getTelegramRetryAfterMs(error);
          if (!retryAfterMs) {
            throw error;
          }

          logger.info(
            `[Bot] Telegram rate limit; retrying final message send in ${retryAfterMs}ms`,
            {
              sessionId,
            },
          );
          await new Promise((resolve) => setTimeout(resolve, retryAfterMs + 100));
        }
      }
    }

    await sendTableImages({
      api: activeBot.api,
      chatId: target.chatId,
      threadId: target.threadId,
      images: finalRender.images,
      sessionId,
      disableNotification: true,
    });

    const ttsSent = await sendTtsResponseForSession({
      api: activeBot.api,
      sessionId,
      chatId: target.chatId,
      threadId: target.threadId,
      text: normalizedMessageText,
    });

    logger.debug("[Bot] Assistant completion finalized", {
      sessionId,
      partCount: finalParts.length,
      ttsSent,
    });
    assistantRunState.finishRun(sessionId, "final_delivery_sent");
  } catch (err) {
    clearPromptResponseMode(sessionId);
    logger.error("Failed to send message to Telegram:", err);
    logger.warn("[Bot] Assistant message delivery failed; keeping event processing active");
    throw err;
  }
}

function syncKeyboardContextFromPinnedState(scopeKey: string): void {
  const contextInfo = contextStateManager.get(scopeKey);
  if (!contextInfo) {
    keyboardManager.clearContext(scopeKey);
    return;
  }

  keyboardManager.updateContext(contextInfo.tokensUsed, contextInfo.tokensLimit, scopeKey);
}

async function sendSessionTextMessage(
  sessionId: string,
  text: string,
  format: "raw" | "markdown_v2" | "html" = "raw",
  includeKeyboard: boolean = false,
): Promise<number | null> {
  if (!botInstance) {
    return null;
  }

  const target = getTargetBySessionId(sessionId);
  if (!target) {
    return null;
  }

  const activeBot = botInstance;
  if (!activeBot) {
    return null;
  }

  const message = await sendBotText({
    api: activeBot.api,
    chatId: target.chatId,
    text,
    options: {
      ...(includeKeyboard && keyboardManager.isInitialized(target.scopeKey)
        ? { reply_markup: keyboardManager.getKeyboard(target.scopeKey) }
        : {}),
      disable_notification: true,
      ...getThreadSendOptions(target.threadId),
    },
    format,
  });

  return message.message_id;
}

async function editSessionTextMessage(
  sessionId: string,
  messageId: number,
  text: string,
  format: "raw" | "markdown_v2" | "html" = "raw",
  _includeKeyboard: boolean = false,
  rawFallbackText?: string,
): Promise<void> {
  if (!botInstance) {
    return;
  }

  const target = getTargetBySessionId(sessionId);
  if (!target) {
    return;
  }

  const activeBot = botInstance;
  if (!activeBot) {
    return;
  }

  try {
    await editBotText({
      api: activeBot.api,
      chatId: target.chatId,
      messageId,
      text,
      rawFallbackText,
      format,
    });
  } catch (error) {
    if (isTelegramMessageNotModifiedError(error)) {
      logger.debug("[Bot] Suppressing no-op message edit", {
        sessionId,
        messageId,
      });
      return;
    }

    throw error;
  }
}

async function deleteSessionMessage(sessionId: string, messageId: number): Promise<void> {
  if (!botInstance) {
    return;
  }

  const target = getTargetBySessionId(sessionId);
  if (!target) {
    return;
  }

  const activeBot = botInstance;
  if (!activeBot) {
    return;
  }

  try {
    await activeBot.api.deleteMessage(target.chatId, messageId);
  } catch (error) {
    // Deleting an already-deleted message is a success for our purposes. The
    // message id may have been archived twice or removed by the user/Telegram,
    // and letting this throw used to poison the whole final-delivery path.
    if (isTelegramMessageGoneError(error)) {
      logger.debug("[Bot] Skipping delete of an already-gone message", {
        sessionId,
        messageId,
      });
      return;
    }

    throw error;
  }
}

async function sendSessionDocumentMessage(
  sessionId: string,
  fileData: { filename: string; buffer: Buffer; caption: string },
): Promise<void> {
  if (!botInstance) {
    return;
  }

  const target = getTargetBySessionId(sessionId);
  if (!target) {
    return;
  }

  const activeBot = botInstance;
  if (!activeBot) {
    return;
  }

  logger.debug(
    `[Bot] Sending code file: ${fileData.filename} (${fileData.buffer.length} bytes, session=${sessionId})`,
  );

  while (true) {
    try {
      await activeBot.api.sendDocument(
        target.chatId,
        new InputFile(fileData.buffer, fileData.filename),
        {
          caption: fileData.caption,
          disable_notification: true,
          ...getThreadSendOptions(target.threadId),
        },
      );
      return;
    } catch (error) {
      const retryAfterMs = getTelegramRetryAfterMs(error);
      if (!retryAfterMs) {
        throw error;
      }

      logger.info(`[Bot] Telegram rate limit; retrying document send in ${retryAfterMs}ms`, {
        sessionId,
        filename: fileData.filename,
      });
      await new Promise((resolve) => setTimeout(resolve, retryAfterMs + 100));
    }
  }
}

const liveStream = new LiveStream({
  throttleMs: config.bot.responseStreamThrottleMs,
  sendText: async (
    sessionId: string,
    text: string,
    format: "raw" | "markdown_v2" | "html" = "raw",
    includeKeyboard: boolean = false,
  ) => await sendSessionTextMessage(sessionId, text, format, includeKeyboard),
  editText: async (
    sessionId: string,
    messageId: number,
    text: string,
    format: "raw" | "markdown_v2" | "html" = "raw",
    includeKeyboard: boolean = false,
    rawFallbackText?: string,
  ) =>
    await editSessionTextMessage(
      sessionId,
      messageId,
      text,
      format,
      includeKeyboard,
      rawFallbackText,
    ),
  editRenderedPart: async (sessionId, messageId, part, _includeKeyboard = false) => {
    const activeBot = botInstance;
    if (!activeBot) {
      return;
    }

    const target = getTargetBySessionId(sessionId);
    if (!target) {
      return;
    }

    await retryOnTelegramRateLimit(
      () =>
        editBotRenderedPart({
          api: activeBot.api,
          chatId: target.chatId,
          messageId,
          part,
        }),
      (retryAfterMs) =>
        logger.info(
          `[Bot] Telegram rate limit; retrying final in-place edit in ${retryAfterMs}ms`,
          { sessionId, messageId },
        ),
    );
  },
  deleteText: deleteSessionMessage,
});

async function ensureCommandsInitialized(ctx: Context, next: NextFunction): Promise<void> {
  if (!ctx.from || !ctx.chat) {
    await next();
    return;
  }

  if (initializedCommandChats.has(ctx.chat.id)) {
    await next();
    return;
  }

  // In private chats, only initialize commands for the owner
  if (ctx.chat.type === CHAT_TYPE.PRIVATE && ctx.from.id !== config.telegram.allowedUserId) {
    await next();
    return;
  }

  try {
    if (ctx.chat.type === CHAT_TYPE.PRIVATE) {
      await ctx.api.setMyCommands(getLocalizedDmBotCommands(), {
        scope: {
          type: "chat",
          chat_id: ctx.chat.id,
        },
      });
    } else {
      await ctx.api.setMyCommands(BOT_COMMANDS, {
        scope: {
          type: "chat_member",
          chat_id: ctx.chat.id,
          user_id: ctx.from.id,
        },
      });
    }

    initializedCommandChats.add(ctx.chat.id);
    logger.info(
      `[Bot] Commands initialized for user in chat (chat_id=${ctx.chat.id}, user_id=${ctx.from.id})`,
    );
  } catch (err) {
    logger.error("[Bot] Failed to set commands:", err);
  }

  await next();
}

async function ensureEventSubscription(directory: string): Promise<void> {
  if (!directory) {
    logger.error("No directory found for event subscription");
    return;
  }

  summaryAggregator.setOnCleared(() => {
    sessionOutputCoordinator.clearAll();
    void liveStream.clearAll("summary_aggregator_clear");
  });

  summaryAggregator.setOnMessageUpdated((sessionId, messageId, messageText) => {
    sessionOutputCoordinator.dispatch({
      kind: "assistant_update",
      sessionId,
      messageId,
      text: messageText,
    });
  });

  summaryAggregator.setOnComplete((sessionId, messageId, messageText) => {
    sessionOutputCoordinator.dispatch({
      kind: "assistant_complete",
      sessionId,
      messageId,
      text: messageText,
    });
  });

  summaryAggregator.setOnTool(async (toolInfo) => {
    sessionOutputCoordinator.dispatch({
      kind: "tool",
      sessionId: toolInfo.sessionId,
      toolInfo,
      visibleToUser:
        !config.bot.hideToolCallMessages &&
        !FILE_MUTATION_TOOLS.has(toolInfo.tool) &&
        toolInfo.tool !== "task",
    });
  });

  summaryAggregator.setOnSubagent((sessionId, subagents) => {
    sessionOutputCoordinator.dispatch({
      kind: "subagent",
      sessionId,
      subagents,
      visibleToUser: !config.bot.hideToolCallMessages,
    });
  });

  summaryAggregator.setOnToolFile(async (fileInfo) => {
    sessionOutputCoordinator.dispatch({
      kind: "tool_file",
      sessionId: fileInfo.sessionId,
      fileInfo,
    });
  });

  summaryAggregator.setOnQuestion((sessionId, questions, requestID) => {
    sessionOutputCoordinator.dispatch({
      kind: "question",
      sessionId,
      questions,
      requestId: requestID,
    });
  });

  summaryAggregator.setOnQuestionError(async () => {
    logger.info(`[Bot] Question tool failed, clearing active poll and deleting messages`);

    const bindings = listAllTopicBindings();
    for (const binding of bindings) {
      const messageIds = questionManager.getMessageIds(binding.scopeKey);
      for (const messageId of messageIds) {
        await botInstance?.api.deleteMessage(binding.chatId, messageId).catch((err) => {
          logger.error(`[Bot] Failed to delete question message ${messageId}:`, err);
        });
      }

      clearAllInteractionState(INTERACTION_CLEAR_REASON.QUESTION_ERROR, binding.scopeKey);
    }

    clearAllInteractionState(INTERACTION_CLEAR_REASON.QUESTION_ERROR, GLOBAL_SCOPE_KEY);
  });

  summaryAggregator.setOnPermission((request) => {
    sessionOutputCoordinator.dispatch({
      kind: "permission",
      sessionId: request.sessionID,
      request,
    });
  });

  summaryAggregator.setOnTypingIndicator((sessionId) => {
    if (!botInstance) {
      return;
    }

    const target = getTargetBySessionId(sessionId);
    if (!target) {
      return;
    }

    void botInstance.api
      .sendChatAction(
        target.chatId,
        TELEGRAM_CHAT_ACTION.TYPING,
        getChatActionThreadOptions(target.threadId),
      )
      .catch((error) => {
        logger.debug("[Bot] Failed to send typing indicator", {
          sessionId,
          chatId: target.chatId,
          threadId: target.threadId,
          error,
        });
      });
  });

  summaryAggregator.setOnThinking(async (sessionId, thinkingText) => {
    sessionOutputCoordinator.dispatch({
      kind: "thinking",
      sessionId,
      visibleToUser: !config.bot.hideThinkingMessages,
      thinkingText,
    });
  });

  summaryAggregator.setOnTokens(async (sessionId, tokens) => {
    const target = getTargetBySessionId(sessionId);
    if (!target) {
      return;
    }

    try {
      logger.debug(`[Bot] Received tokens: input=${tokens.input}, output=${tokens.output}`);

      // Update keyboardManager SYNCHRONOUSLY before any await
      // This ensures keyboard has correct context when onComplete sends the reply
      const contextSize = tokens.input + tokens.cacheRead;
      let contextLimit = pinnedMessageManager.getContextLimit(target.scopeKey);
      if (contextLimit > 0) {
        keyboardManager.updateContext(contextSize, contextLimit, target.scopeKey);
      }

      if (pinnedMessageManager.isInitialized(target.scopeKey)) {
        await pinnedMessageManager.onMessageComplete(tokens, target.scopeKey, sessionId);

        if (contextLimit <= 0) {
          contextLimit = pinnedMessageManager.getContextLimit(target.scopeKey);
          if (contextLimit > 0) {
            keyboardManager.updateContext(contextSize, contextLimit, target.scopeKey);
          }
        }
      }
    } catch (err) {
      logger.error("[Bot] Error updating pinned message with tokens:", err);
    }
  });

  summaryAggregator.setOnSessionCompacted(async (sessionId, directory) => {
    const target = getTargetBySessionId(sessionId);
    if (!target || !pinnedMessageManager.isInitialized(target.scopeKey)) {
      return;
    }

    try {
      logger.info(`[Bot] Session compacted, reloading context: ${sessionId}`);
      await pinnedMessageManager.onSessionCompacted(sessionId, directory, target.scopeKey);
      syncKeyboardContextFromPinnedState(target.scopeKey);
      await pinnedMessageManager.flush(target.scopeKey);

      if (consumePendingCompactionNotice(sessionId)) {
        const contextInfo = contextStateManager.get(target.scopeKey);
        const keyboard = keyboardManager.isInitialized(target.scopeKey)
          ? keyboardManager.getKeyboard(target.scopeKey)
          : undefined;
        const contextText = contextInfo
          ? t("context.after_compaction", { context: formatContextForButton(contextInfo) })
          : t("context.success");

        await botInstance?.api.sendMessage(target.chatId, contextText, {
          ...(keyboard ? { reply_markup: keyboard } : {}),
          ...getThreadSendOptions(target.threadId),
        });
      }
    } catch (err) {
      logger.error("[Bot] Error reloading context after compaction:", err);
    }
  });

  summaryAggregator.setOnSessionIdle((sessionId) => {
    sessionOutputCoordinator.dispatch({
      kind: "session_idle",
      sessionId,
    });
  });

  summaryAggregator.setOnSessionError(async (sessionId, message) => {
    sessionOutputCoordinator.dispatch({
      kind: "session_error",
      sessionId,
      message,
    });
  });

  summaryAggregator.setOnSessionRetry(async (retryInfo) => {
    sessionOutputCoordinator.dispatch({
      kind: "session_retry",
      sessionId: retryInfo.sessionId,
      retryInfo,
    });
  });

  summaryAggregator.setOnSessionDiff(async (sessionId, diffs) => {
    const target = getTargetBySessionId(sessionId);
    if (!target || !pinnedMessageManager.isInitialized(target.scopeKey)) {
      return;
    }

    try {
      await pinnedMessageManager.onSessionDiff(diffs, target.scopeKey);
    } catch (err) {
      logger.error("[Bot] Error updating session diff:", err);
    }
  });

  summaryAggregator.setOnFileChange((change, sessionId) => {
    const target = getTargetBySessionId(sessionId);
    if (!target || !pinnedMessageManager.isInitialized(target.scopeKey)) {
      return;
    }
    pinnedMessageManager.addFileChange(change, target.scopeKey);
  });

  if (!sharedEventCallback) {
    sharedEventCallback = (event: OpenCodeEvent): void => {
      if (event.type === "session.created" || event.type === "session.updated") {
        const info = (
          event.properties as { info?: { directory?: string; time?: { updated?: number } } }
        ).info;

        if (info?.directory) {
          safeBackgroundTask({
            taskName: `session.cache.${event.type}`,
            task: () => ingestSessionInfoForCache(info),
          });
        }
      }

      // A lateral prompt from another session arrives as a synthetic input, not as
      // a Telegram message, so the topic would otherwise show an answer to a
      // question nobody saw. Announce it as its own message, before the reply.
      if (event.type === "session.synthetic") {
        const notice = formatLateralPromptNotice(event.properties);
        const target = getSessionRouteTarget(event.properties.sessionID);
        if (notice && target && botInstance) {
          const activeBot = botInstance;
          safeBackgroundTask({
            taskName: "session.lateral_prompt",
            task: async () => {
              await activeBot.api.sendMessage(target.chatId, notice, {
                parse_mode: "HTML",
                ...getThreadSendOptions(target.threadId),
              });
              logger.info("[Bot] Announced a lateral prompt", {
                sessionId: event.properties.sessionID,
                scopeKey: target.scopeKey,
                threadId: target.threadId,
              });
            },
            onError: (sendError) => {
              logger.error("[Bot] Failed to announce a lateral prompt:", sendError);
            },
          });
        }
      }

      if (
        event.type === "session.model.selected" ||
        event.type === "session.agent.selected"
      ) {
        const changedSessionID = event.properties.sessionID;
        invalidateSessionModel(changedSessionID);
        const changedTarget = getSessionRouteTarget(changedSessionID);

        if (changedTarget) {
          logger.info(
            `[Bot] Session ${event.type === "session.model.selected" ? "model" : "agent"} changed in opencode`,
            { sessionId: changedSessionID, scopeKey: changedTarget.scopeKey },
          );
          safeBackgroundTask({
            taskName: "pinned.session_model_from_event",
            task: () => pinnedMessageManager.refreshContextLimit(changedTarget.scopeKey),
            onError: (pinError) => {
              logger.debug("[Bot] Failed to refresh pinned model after session switch", {
                sessionId: changedSessionID,
                pinError,
              });
            },
          });
        }
      }

      const sessionTitleUpdate = extractSessionTitleUpdate(event);
      if (sessionTitleUpdate && botInstance) {
        const activeBot = botInstance;
        safeBackgroundTask({
          taskName: "topic.title.sync_from_event",
          task: () =>
            syncTopicTitleForSession(
              activeBot.api,
              sessionTitleUpdate.sessionId,
              sessionTitleUpdate.title,
            ),
          onError: (syncError) => {
            logger.debug("[Bot] Failed to sync topic title from session.updated", {
              sessionId: sessionTitleUpdate.sessionId,
              syncError,
            });
          },
        });

        // Reflect an opencode-side rename in the bot's own state: update the
        // stored session title (used by /status) and refresh the pinned message.
        // Without this, only forum-topic lanes were renamed; General/DM lanes
        // kept showing the stale "New session - ..." title.
        const target = getSessionRouteTarget(sessionTitleUpdate.sessionId);
        if (target) {
          const stored = getCurrentSession(target.scopeKey);
          if (
            stored &&
            stored.id === sessionTitleUpdate.sessionId &&
            stored.title !== sessionTitleUpdate.title
          ) {
            const directory =
              sessionTitleUpdate.directory ??
              stored.directory ??
              getSessionById(sessionTitleUpdate.sessionId)?.directory;
            if (directory) {
              setCurrentSession(
                { id: sessionTitleUpdate.sessionId, title: sessionTitleUpdate.title, directory },
                target.scopeKey,
              );
              logger.info("[Bot] Synced session title from opencode", {
                sessionId: sessionTitleUpdate.sessionId,
                scopeKey: target.scopeKey,
                title: sessionTitleUpdate.title,
              });
            }
          }

          safeBackgroundTask({
            taskName: "pinned.session_title_from_event",
            task: () =>
              pinnedMessageManager.onSessionTitleUpdate(sessionTitleUpdate.title, target.scopeKey),
            onError: (pinError) => {
              logger.debug("[Bot] Failed to refresh pinned title from session.updated", {
                sessionId: sessionTitleUpdate.sessionId,
                pinError,
              });
            },
          });
        }
      }

      summaryAggregator.processEvent(event);
    };

    logger.info("[Bot] Registered OpenCode event callback");
  }

  const eventCallback = sharedEventCallback;
  subscribeToEvents(directory, eventCallback).catch((err) => {
    logger.error("Failed to subscribe to events:", err);
  });
}

async function prepareSessionForPrompt(sessionId: string): Promise<void> {
  await sessionOutputCoordinator.flushPendingFinalDelivery(sessionId);
  await liveStream.sealCurrentMessage(sessionId, true);
}

function restoreBoundSessionSubscriptions(): void {
  const directories = new Set<string>();

  for (const binding of listAllTopicBindings()) {
    if (binding.projectWorktree) {
      directories.add(binding.projectWorktree);
    }
  }

  // Also cover General-lane / DM scoped sessions, which have no topic binding.
  for (const session of Object.values(getScopedSessions())) {
    if (session?.directory) {
      directories.add(session.directory);
    }
  }

  for (const directory of directories) {
    void ensureEventSubscription(directory).catch((error) => {
      logger.error("[Bot] Failed to restore event subscription for bound topic", {
        directory,
        error,
      });
    });
  }
}

export function createBot(): Bot<Context> {
  clearAllInteractionState(INTERACTION_CLEAR_REASON.BOT_STARTUP);
  heartbeatStarted();

  const botOptions: ConstructorParameters<typeof Bot<Context>>[1] = {};

  if (config.telegram.apiRoot) {
    botOptions.client = {
      ...botOptions.client,
      apiRoot: config.telegram.apiRoot,
    };
    logger.info(`[Bot] Using Telegram API root: ${config.telegram.apiRoot}`);
  }

  if (config.telegram.proxyUrl) {
    const proxyUrl = config.telegram.proxyUrl;
    let agent;

    if (proxyUrl.startsWith("socks")) {
      agent = new SocksProxyAgent(proxyUrl);
      logger.info(`[Bot] Using SOCKS proxy: ${proxyUrl.replace(/\/\/.*@/, "//***@")}`);
    } else {
      agent = new HttpsProxyAgent(proxyUrl);
      logger.info(`[Bot] Using HTTP/HTTPS proxy: ${proxyUrl.replace(/\/\/.*@/, "//***@")}`);
    }

    botOptions.client = {
      ...botOptions.client,
      baseFetchConfig: {
        agent,
        compress: true,
      },
    };
  }

  const bot = new Bot(config.telegram.token, botOptions);
  bindBotInstance(bot);

  // Relay policy: aggregate and deliver events for every session that is
  // connected to a Telegram route (topic binding or scoped current session),
  // regardless of who initiated the turn. The bot must not track whether a
  // turn came from Telegram — a prompt typed at the computer or injected
  // out-of-band is delivered to the bound channel just the same.
  summaryAggregator.setSessionTrackingResolver(
    (sessionId) => getSessionRouteTarget(sessionId) !== null,
  );

  // Force full update delivery on EVERY getUpdates poll. Telegram persists the
  // last `allowed_updates` value server-side; grammY only passes it on the
  // first poll and omits it afterwards, so a restrictive list set by an
  // external caller (e.g. a second bot instance sharing the token) gets
  // inherited forever and the bot silently stops receiving e.g. callback_query
  // updates while messages still arrive. Asserting `[]` (empty = all update
  // types) on each poll prevents that wedge.
  bot.api.config.use((prev, method, payload, signal) => {
    if (method === "getUpdates") {
      return prev(method, { ...payload, allowed_updates: [] }, signal);
    }

    return prev(method, payload, signal);
  });

  // Event-loop heartbeat. NOTE: this only proves the process is not blocked
  // synchronously. It kept ticking during the 2026-10-19 hang, when the bot
  // was unable to poll Telegram at all. Health is signalled by the heartbeat
  // file written after a *successful* getUpdates (see runtime/heartbeat.ts),
  // which the systemd watchdog checks.
  let heartbeatCounter = 0;
  setInterval(() => {
    heartbeatCounter++;
    if (heartbeatCounter % 6 === 0) {
      // Log every 30 seconds (5 sec * 6)
      logger.debug(`[Bot] Heartbeat #${heartbeatCounter} - event loop alive`);
    }
  }, 5000);

  // Log all API calls for diagnostics, bound their duration, and maintain the
  // functional heartbeat the watchdog relies on.
  let lastGetUpdatesTime = Date.now();
  bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === "getUpdates") {
      const now = Date.now();
      const timeSinceLast = now - lastGetUpdatesTime;
      logger.debug(`[Bot API] getUpdates called (${timeSinceLast}ms since last)`);
      lastGetUpdatesTime = now;
    } else if (method === "sendMessage") {
      logger.debug(`[Bot API] sendMessage to chat ${(payload as { chat_id?: number }).chat_id}`);
    }

    // getUpdates long-polls for 30s and is bounded by grammY's polling loop;
    // leave its signal alone (a wedge there is caught by the heartbeat +
    // watchdog restart). Every other call gets a hard ceiling.
    // Cast: grammY (node-fetch v2) types its signal with the `abort-controller`
    // package, but Node's native AbortSignal is what we create here; node-fetch
    // handles it fine (it only calls addEventListener).
    const timeoutMs = TELEGRAM_UPLOAD_METHODS.has(method)
      ? TELEGRAM_UPLOAD_TIMEOUT_MS
      : TELEGRAM_API_TIMEOUT_MS;
    const callSignal = (method === "getUpdates" || signal
      ? signal
      : AbortSignal.timeout(timeoutMs)) as Parameters<typeof prev>[2];

    try {
      const result = await prev(method, payload, callSignal);
      if (method === "getUpdates") {
        heartbeatPollSucceeded();
      }
      return result;
    } catch (error) {
      if (method === "getUpdates") {
        logger.warn("[Bot] getUpdates failed; heartbeat not refreshed:", error);
      }
      throw error;
    }
  });

  // Register the rate limiter LAST so it is the outermost transformer. Each
  // retry then re-enters the timeout wrapper above and gets a fresh per-attempt
  // deadline; sharing one 30 s AbortSignal across a 26 s retry wait aborted the
  // retry before it was sent. [ses_d89985038ffewUpAvvUIPk2TwJ]
  bot.api.config.use((prev, method, payload, signal) => {
    return telegramRateLimiter.enqueue(method, payload, () => prev(method, payload, signal));
  });

  bot.use((ctx, next) => {
    bindBotInstance(bot);
    rememberScopeTarget(ctx);

    const hasCallbackQuery = !!ctx.callbackQuery;
    const hasMessage = !!ctx.message;
    const callbackData = ctx.callbackQuery?.data || "N/A";
    logger.debug(
      `[DEBUG] Incoming update: hasCallbackQuery=${hasCallbackQuery}, hasMessage=${hasMessage}, callbackData=${callbackData}`,
    );
    return next();
  });

  bot.use(authMiddleware);
  bot.use(async (ctx, next) => {
    if (ctx.message && ctx.chat?.type !== CHAT_TYPE.PRIVATE) {
      await ensureGeneralTopicName(ctx);
    }

    await next();
  });
  bot.use(ensureCommandsInitialized);
  bot.use(interactionGuardMiddleware);
  bot.use(scheduledOutputTopicMiddleware);
  bot.use(async (ctx, next) => {
    if (ctx.chat?.type !== CHAT_TYPE.PRIVATE) {
      await next();
      return;
    }

    const text = ctx.message?.text;
    if (text) {
      const commandName = extractCommandName(text);
      if (commandName) {
        if (DM_ALLOWED_COMMAND_SET.has(commandName)) {
          await next();
          return;
        }

        await ctx.reply(t("dm.restricted.command"));
        return;
      }

      await ctx.reply(t("dm.restricted.prompt"));
      return;
    }

    if (ctx.message?.photo || ctx.message?.document || ctx.message?.voice || ctx.message?.audio) {
      await ctx.reply(t("dm.restricted.prompt"));
      return;
    }

    await next();
  });

  const blockMenuWhileInteractionActive = async (
    ctx: Context,
    menuKind?: "agent" | "model" | "variant" | "context",
  ): Promise<boolean> => {
    const activeInteraction = interactionManager.getSnapshot(
      getScopeFromContext(ctx)?.key ?? GLOBAL_SCOPE_KEY,
    );
    if (!activeInteraction) {
      return false;
    }

    const taskStage = String(activeInteraction.metadata.stage ?? "");
    const allowTaskDraftDefaultChange =
      activeInteraction.kind === "task" &&
      activeInteraction.expectedInput === "mixed" &&
      taskStage === "prompt" &&
      (menuKind === "agent" || menuKind === "model" || menuKind === "variant");

    if (allowTaskDraftDefaultChange) {
      return false;
    }

    logger.debug(
      `[Bot] Blocking menu open while interaction active: kind=${activeInteraction.kind}, expectedInput=${activeInteraction.expectedInput}`,
    );
    await ctx.reply(
      activeInteraction.kind === "task"
        ? t("task.blocked.only_defaults_before_prompt")
        : t("interaction.blocked.finish_current"),
    );
    return true;
  };

  bot.command(BOT_COMMAND.START, startCommand);
  bot.command(BOT_COMMAND.HELP, helpCommand);
  bot.command(BOT_COMMAND.STATUS, statusCommand);
  bot.command(BOT_COMMAND.LAST, lastCommand);
  bot.command(BOT_COMMAND.TTS, ttsCommand);
  bot.command(BOT_COMMAND.OPENCODE_START, opencodeStartCommand);
  bot.command(BOT_COMMAND.OPENCODE_STOP, opencodeStopCommand);
  bot.command(BOT_COMMAND.PROJECTS, projectsCommand);
  bot.command(BOT_COMMAND.OPEN, openCommand);
  bot.command(BOT_COMMAND.TASK, taskCommand);
  bot.command(BOT_COMMAND.TASKLIST, taskListCommand);
  bot.command(BOT_COMMAND.SESSIONS, sessionsCommand);
  bot.command(BOT_COMMAND.NEW, createNewCommand({ ensureEventSubscription }));
  bot.command(BOT_COMMAND.ABORT, abortCommand);
  bot.command(BOT_COMMAND.RESUME, resumeCommand);
  bot.command(BOT_COMMAND.CANCEL, cancelCommand);
  bot.command(BOT_COMMAND.RENAME, renameCommand);
  bot.command(BOT_COMMAND.COMMANDS, commandsCommand);
  bot.command(BOT_COMMAND.SKILLS, skillsCommand);
  bot.command(BOT_COMMAND.MCPS, mcpsCommand);
  bot.command(BOT_COMMAND.MODELS, (ctx) => showModelSelectionMenu(ctx, ctx.match));
  bot.command(BOT_COMMAND.COSTLIMIT, costLimitCommand);
  bot.command(BOT_COMMAND.COMPACT, async (ctx) => {
    logger.debug(`[Bot] /compact command received`);

    try {
      if (await blockMenuWhileInteractionActive(ctx, "context")) {
        return;
      }

      await handleContextButtonPress(ctx);
    } catch (err) {
      logger.error("[Bot] Error handling compact command:", err);
      await ctx.reply(t("error.context_button"));
    }
  });

  bot.on("message:text", unknownCommandMiddleware);

  bot.on("callback_query:data", async (ctx) => {
    logger.debug(`[Bot] Received callback_query:data: ${ctx.callbackQuery?.data}`);
    logger.debug(`[Bot] Callback context: from=${ctx.from?.id}, chat=${ctx.chat?.id}`);

    if (ctx.chat) {
      botInstance = bot;
      rememberScopeTarget(ctx);
    }

    try {
      const handledInlineCancel = await handleInlineMenuCancel(ctx);
      const handledPromptRetry = await handlePromptRetryCallback(ctx);
      const handledSessionGate = await handleSessionGateCallback(ctx, {
        bot,
        ensureEventSubscription,
        prepareSessionForPrompt,
      });
      const handledSession = await handleSessionSelect(ctx);
      const handledProject = await handleProjectSelect(ctx);
      const handledOpen = await handleOpenCallback(ctx);
      const handledTaskList = await handleTaskListCallback(ctx);
      const handledQuestion = await handleQuestionCallback(ctx);
      const handledPermission = await handlePermissionCallback(ctx);
      const handledAgent = await handleAgentSelect(ctx);
      const handledModel = await handleModelSelect(ctx);
      const handledVariant = await handleVariantSelect(ctx);
      const handledCompactConfirm = await handleCompactConfirm(ctx);
      const handledRenameCancel = await handleRenameCancel(ctx);
      const handledCommands = await handleCommandsCallback(ctx, { ensureEventSubscription });
      const handledMcps = await handleMcpsCallback(ctx);
      const handledSkills = await handleSkillsCallback(ctx, {
        bot,
        ensureEventSubscription,
        prepareSessionForPrompt,
      });

      logger.debug(
        `[Bot] Callback handled: inlineCancel=${handledInlineCancel}, promptRetry=${handledPromptRetry}, sessionGate=${handledSessionGate}, session=${handledSession}, project=${handledProject}, open=${handledOpen}, taskList=${handledTaskList}, question=${handledQuestion}, permission=${handledPermission}, agent=${handledAgent}, model=${handledModel}, variant=${handledVariant}, compactConfirm=${handledCompactConfirm}, rename=${handledRenameCancel}, commands=${handledCommands}, mcps=${handledMcps}, skills=${handledSkills}`,
      );

      if (
        !handledInlineCancel &&
        !handledPromptRetry &&
        !handledSessionGate &&
        !handledSession &&
        !handledProject &&
        !handledOpen &&
        !handledTaskList &&
        !handledQuestion &&
        !handledPermission &&
        !handledAgent &&
        !handledModel &&
        !handledVariant &&
        !handledCompactConfirm &&
        !handledRenameCancel &&
        !handledCommands &&
        !handledMcps &&
        !handledSkills
      ) {
        logger.debug("Unknown callback query:", ctx.callbackQuery?.data);
        await ctx.answerCallbackQuery({ text: t("callback.unknown_command") });
      }
    } catch (err) {
      logger.error("[Bot] Error handling callback:", err);
      clearAllInteractionState(
        INTERACTION_CLEAR_REASON.CALLBACK_HANDLER_ERROR,
        getScopeFromContext(ctx)?.key ?? GLOBAL_SCOPE_KEY,
      );
      await ctx.answerCallbackQuery({ text: t("callback.processing_error") }).catch(() => {});
    }
  });

  // Handle Reply Keyboard button press (agent indicator)
  bot.hears(AGENT_MODE_BUTTON_TEXT_PATTERN, async (ctx) => {
    logger.debug(`[Bot] Agent mode button pressed: ${ctx.message?.text}`);

    try {
      if (await blockMenuWhileInteractionActive(ctx, "agent")) {
        return;
      }

      await showAgentSelectionMenu(ctx);
    } catch (err) {
      logger.error("[Bot] Error showing agent menu:", err);
      await ctx.reply(t("error.load_agents"));
    }
  });

  // Handle Reply Keyboard button press (model selector)
  // Model button text is produced by formatModelForButton() and always starts with "🤖 ".
  bot.hears(MODEL_BUTTON_TEXT_PATTERN, async (ctx) => {
    logger.debug(`[Bot] Model button pressed: ${ctx.message?.text}`);

    try {
      if (await blockMenuWhileInteractionActive(ctx, "model")) {
        return;
      }

      await showModelSelectionMenu(ctx);
    } catch (err) {
      logger.error("[Bot] Error showing model menu:", err);
      await ctx.reply(t("error.load_models"));
    }
  });

  bot.hears(t("keyboard.general_defaults"), async (ctx) => {
    await ctx.reply(
      t("keyboard.general_defaults_info"),
      getThreadSendOptions(getScopeFromContext(ctx)?.threadId ?? null),
    );
  });

  // Handle Reply Keyboard button press (context button)
  bot.hears(/^📊(?:\s|$)/, async (ctx) => {
    logger.debug(`[Bot] Context button pressed: ${ctx.message?.text}`);

    try {
      if (await blockMenuWhileInteractionActive(ctx, "context")) {
        return;
      }

      await handleContextButtonPress(ctx);
    } catch (err) {
      logger.error("[Bot] Error handling context button:", err);
      await ctx.reply(t("error.context_button"));
    }
  });

  // Handle Reply Keyboard button press (variant selector)
  // Keep support for both legacy "💭" and current "💡" prefix.
  bot.hears(VARIANT_BUTTON_TEXT_PATTERN, async (ctx) => {
    logger.debug(`[Bot] Variant button pressed: ${ctx.message?.text}`);

    try {
      if (await blockMenuWhileInteractionActive(ctx, "variant")) {
        return;
      }

      await showVariantSelectionMenu(ctx);
    } catch (err) {
      logger.error("[Bot] Error showing variant menu:", err);
      await ctx.reply(t("error.load_variants"));
    }
  });

  bot.on("message:text", async (ctx, next) => {
    const text = ctx.message?.text;
    if (text) {
      const isCommand = text.startsWith("/");
      logger.debug(
        `[Bot] Received text message: ${isCommand ? `command="${text}"` : `prompt (length=${text.length})`}, chatId=${ctx.chat.id}`,
      );
    }
    await next();
  });

  // Remove any previously set global commands to prevent unauthorized users from seeing them
  safeBackgroundTask({
    taskName: "bot.clearGlobalCommands",
    task: async () => {
      try {
        await Promise.all([
          bot.api.setMyCommands([], { scope: { type: "default" } }),
          bot.api.setMyCommands([], { scope: { type: "all_private_chats" } }),
        ]);
        return { success: true as const };
      } catch (error) {
        return { success: false as const, error };
      }
    },
    onSuccess: (result) => {
      if (result.success) {
        logger.info("[Bot] Cleared global commands (default and all_private_chats scopes)");
        return;
      }

      logger.warn("[Bot] Could not clear global commands:", result.error);
    },
  });

  // Voice and audio message handlers (STT transcription -> prompt)
  const voicePromptDeps = { bot, ensureEventSubscription, prepareSessionForPrompt };

  bot.on("message:voice", async (ctx) => {
    logger.debug(`[Bot] Received voice message, chatId=${ctx.chat.id}`);
    botInstance = bot;
    rememberScopeTarget(ctx);

    const scopeKey = getScopeFromContext(ctx)?.key ?? GLOBAL_SCOPE_KEY;
    if (questionManager.isActive(scopeKey)) {
      await handleVoiceMessage(ctx, {
        ...voicePromptDeps,
        processPrompt: async (voiceCtx, text) => {
          await handleQuestionTextAnswer(voiceCtx, text);
          return true;
        },
      });
      return;
    }

    if (isGroupGeneralControlScope(ctx)) {
      await replyGeneralControlPromptRestriction(ctx);
      return;
    }

    await handleVoiceMessage(ctx, voicePromptDeps);
  });

  bot.on("message:audio", async (ctx) => {
    logger.debug(`[Bot] Received audio message, chatId=${ctx.chat.id}`);
    botInstance = bot;
    rememberScopeTarget(ctx);

    const scopeKey = getScopeFromContext(ctx)?.key ?? GLOBAL_SCOPE_KEY;
    if (questionManager.isActive(scopeKey)) {
      await handleVoiceMessage(ctx, {
        ...voicePromptDeps,
        processPrompt: async (voiceCtx, text) => {
          await handleQuestionTextAnswer(voiceCtx, text);
          return true;
        },
      });
      return;
    }

    if (isGroupGeneralControlScope(ctx)) {
      await replyGeneralControlPromptRestriction(ctx);
      return;
    }

    await handleVoiceMessage(ctx, voicePromptDeps);
  });

  // Photo message handler
  bot.on("message:photo", async (ctx) => {
    logger.debug(`[Bot] Received photo message, chatId=${ctx.chat.id}`);

    if (isGroupGeneralControlScope(ctx)) {
      await replyGeneralControlPromptRestriction(ctx);
      return;
    }

    const photos = ctx.message?.photo;
    if (!photos || photos.length === 0) {
      return;
    }

    const caption = ctx.message.caption || "";

    // Get the largest photo (last element in array)
    const largestPhoto = photos[photos.length - 1];

    // Check model capabilities (the model belongs to the session; when it has
    // none yet the backend decides, so do not block on a guess)
    const scopeKey = getScopeFromContext(ctx)?.key ?? GLOBAL_SCOPE_KEY;
    const sessionModel = await readScopeSessionModel(scopeKey);
    const capabilities = sessionModel?.providerID
      ? await getModelCapabilities(sessionModel.providerID, sessionModel.modelID)
      : null;

    if (capabilities && !supportsInput(capabilities, "image")) {
      logger.warn(
        `[Bot] Model ${sessionModel?.providerID}/${sessionModel?.modelID} doesn't support image input`,
      );
      await ctx.reply(t("bot.photo_model_no_image"));

      // Fall back to caption-only if present
      if (caption.trim().length > 0) {
        botInstance = bot;
        rememberScopeTarget(ctx);
        const promptDeps = { bot, ensureEventSubscription, prepareSessionForPrompt };
        await processUserPrompt(ctx, caption, promptDeps);
      }
      return;
    }

    // Download photo. Only download errors are reported as such; the prompt
    // path handles its own failures (and a Telegram 429 is retried by the rate
    // limiter instead of surfacing here as "Failed to download photo").
    let downloadedFile: Awaited<ReturnType<typeof downloadTelegramFile>> | undefined;
    let dataUri: string;
    try {
      downloadedFile = await downloadTelegramFile(ctx.api, largestPhoto.file_id);
      // Convert to data URI (Telegram always converts photos to JPEG)
      const buffer = await fs.readFile(downloadedFile.localPath);
      dataUri = toDataUri(buffer, "image/jpeg");
    } catch (err) {
      logger.error("[Bot] Error downloading photo:", err);
      await ctx.reply(t("bot.photo_download_error"));
      return;
    } finally {
      if (downloadedFile) {
        await removeDownloadedFile(downloadedFile.localPath);
      }
    }

    if (!downloadedFile) {
      return;
    }

    // Create file part
    const filePart: FilePartInput = {
      type: "file",
      mime: "image/jpeg",
      filename: "photo.jpg",
      url: dataUri,
    };

    logger.info(`[Bot] Sending photo (${downloadedFile.fileSize} bytes) with prompt`);

    botInstance = bot;
    rememberScopeTarget(ctx);

    // Send via processUserPrompt with file part
    const promptDeps = { bot, ensureEventSubscription, prepareSessionForPrompt };
    await processUserPrompt(ctx, caption, promptDeps, [filePart]);
  });

  // Document message handler (PDF and text files)
  bot.on("message:document", async (ctx) => {
    logger.debug(`[Bot] Received document message, chatId=${ctx.chat.id}`);
    botInstance = bot;
    rememberScopeTarget(ctx);

    if (isGroupGeneralControlScope(ctx)) {
      await replyGeneralControlPromptRestriction(ctx);
      return;
    }

    const deps = { bot, ensureEventSubscription, prepareSessionForPrompt };
    await handleDocumentMessage(ctx, deps);
  });

  // Video messages (video, animation, round video note): persist to disk and
  // hand the path to the session. Previously these updates had no handler and
  // were silently dropped (2026-12-14, Gee's video example was lost).
  bot.on(["message:video", "message:animation", "message:video_note"], async (ctx) => {
    logger.debug(`[Bot] Received video message, chatId=${ctx.chat.id}`);
    botInstance = bot;
    rememberScopeTarget(ctx);

    if (isGroupGeneralControlScope(ctx)) {
      await replyGeneralControlPromptRestriction(ctx);
      return;
    }

    const deps = { bot, ensureEventSubscription, prepareSessionForPrompt };
    await handleVideoMessage(ctx, deps);
  });

  bot.on("message:text", async (ctx) => {
    const text = ctx.message?.text;
    if (!text) {
      return;
    }

    botInstance = bot;
    rememberScopeTarget(ctx);

    const scopeKey = getScopeFromContext(ctx)?.key ?? GLOBAL_SCOPE_KEY;

    // Must check project path input before the /-prefixed-text guard
    // below, because absolute paths like /home/user/project start with /.
    const handledProjectPath = await handleProjectPathTextInput(ctx);
    if (handledProjectPath) {
      return;
    }

    if (text.startsWith("/")) {
      return;
    }

    if (questionManager.isActive(scopeKey)) {
      await handleQuestionTextAnswer(ctx);
      return;
    }

    const handledRename = await handleRenameTextAnswer(ctx);
    if (handledRename) {
      return;
    }

    const handledTask = await handleTaskTextAnswer(ctx);
    if (handledTask) {
      return;
    }

    if (taskCreationManager.isActive(scopeKey) && isReplyKeyboardControlText(text)) {
      logger.debug("[Bot] Ignoring reply keyboard control text during task setup");
      return;
    }

    const promptDeps = { bot, ensureEventSubscription, prepareSessionForPrompt };
    const handledCommandArgs = await handleCommandTextArguments(ctx, promptDeps);
    if (handledCommandArgs) {
      return;
    }

    const handledSkillArgs = await handleSkillTextArguments(ctx, promptDeps);
    if (handledSkillArgs) {
      return;
    }

    if (isGroupGeneralControlScope(ctx)) {
      await replyGeneralControlPromptRestriction(ctx);
      return;
    }

    queueCoalescedPrompt(ctx, text, promptDeps, {
      windowMs: config.bot.promptCoalesceMs,
      minLength: config.bot.promptCoalesceMinLength,
    });

    logger.debug("[Bot] message:text handler completed (prompt sent in background)");
  });

  bot.catch((err) => {
    logger.error("[Bot] Unhandled error in bot:", err);
    clearAllInteractionState(
      "bot_unhandled_error",
      err.ctx ? (getScopeFromContext(err.ctx)?.key ?? GLOBAL_SCOPE_KEY) : GLOBAL_SCOPE_KEY,
    );
    if (err.ctx) {
      logger.error(
        "[Bot] Error context - update type:",
        err.ctx.update ? Object.keys(err.ctx.update) : "unknown",
      );
    }
  });

  restoreBoundSessionSubscriptions();

  if (process.env.OPENCODE_TELEGRAM_CONTROL_SERVER !== "0") {
    void startControlServer({
      getBot: () => botInstance,
      ensureEventSubscription,
    }).catch((error) => {
      logger.error("[Bot] Failed to start control server", error);
    });
  }

  return bot;
}

export function cleanupBotRuntime(reason: string): void {
  summaryAggregator.clear();
  sessionOutputCoordinator.clearAll();
  void liveStream.clearAll(reason);
  sharedEventCallback = null;
  stopEventListening();
  stopControlServer();
  initializedCommandChats.clear();
  renamedGeneralTopicChats.clear();
  botInstance = null;
}
