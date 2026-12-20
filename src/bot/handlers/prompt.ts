import { access } from "node:fs/promises";
import { Bot, Context, InlineKeyboard } from "grammy";
import type { FilePartInput, TextPartInput } from "../../opencode/v1-types.js";
import { opencodeClient, sessionCreateInDirectory } from "../../opencode/client.js";
import { classifyPromptSubmitError, describePromptSubmitError } from "../../opencode/prompt-submit-error.js";
import { clearSession, getCurrentSession, setCurrentSession } from "../../session/manager.js";
import { ingestSessionInfoForCache } from "../../session/cache-manager.js";
import { getCurrentProject } from "../../settings/manager.js";
import { isTtsEnabled } from "../../settings/manager.js";
import { getStoredAgent, resolveProjectAgent } from "../../agent/manager.js";
import { readSessionModel, readSessionAgent } from "../../model/session-state.js";
import { formatVariantForButton } from "../../variant/manager.js";
import { createMainKeyboard } from "../utils/keyboard.js";
import { getGroupDefaultModelForScope } from "../utils/group-default-model.js";
import { keyboardManager } from "../../keyboard/manager.js";
import { pinnedMessageManager } from "../../pinned/manager.js";
import { jumpPinManager } from "../../pinned/jump-pins.js";
import { summaryAggregator } from "../../summary/aggregator.js";
import { interactionManager } from "../../interaction/manager.js";
import { clearAllInteractionState } from "../../interaction/cleanup.js";
import { safeBackgroundTask } from "../../utils/safe-background-task.js";
import { formatErrorDetails, formatErrorSummary } from "../../utils/error-format.js";
import { logger } from "../../utils/logger.js";
import { t } from "../../i18n/index.js";
import {
  GLOBAL_SCOPE_KEY,
  SCOPE_CONTEXT,
  getScopeFromContext,
  getThreadSendOptions,
} from "../scope.js";
import { BOT_I18N_KEY, CHAT_TYPE } from "../constants.js";
import { INTERACTION_CLEAR_REASON } from "../../interaction/constants.js";
import { getTopicBindingByScopeKey } from "../../topic/manager.js";
import {
  GATE_MIN_TEXT_LENGTH,
  buildGateKeyboard,
  dropSelfHits,
  findSimilarSessions,
  formatGateMessage,
  stashGatePrompt,
} from "../../session/gate.js";
import { loadFirstSessionHistoryItems } from "../../session/history.js";
import { getScheduledTaskTopicByChatAndThread } from "../../scheduled-task/store.js";
import { assistantRunState } from "../assistant-run-state.js";
import { buildSenderOriginHeader } from "../utils/sender-origin.js";
import { stashFailedPrompt } from "../failed-prompt-store.js";
import { PROMPT_RETRY_CALLBACK_PREFIX } from "./prompt-retry.js";

/** Module-level references for async callbacks that don't have ctx. */
let botInstance: Bot<Context> | null = null;
let chatIdInstance: number | null = null;

type PromptRequestOptions = {
  sessionID: string;
  directory: string;
  parts: Array<TextPartInput | FilePartInput>;
};

export type PromptResponseMode = "text_only" | "text_and_tts";

type ProcessPromptOptions = {
  responseMode?: PromptResponseMode;
  /** The user already answered the redundant-session gate for this prompt. */
  skipGate?: boolean;
};

type PromptErrorLogContext = {
  sessionId: string;
  directory: string;
  agent: string;
  modelProvider: string;
  modelId: string;
  variant: string;
  promptLength: number;
  fileCount: number;
};

const activePromptResponseModes = new Map<string, PromptResponseMode>();

/**
 * Describes a stored attachment in the prompt text.
 *
 * Audio gets special wording: a Telegram voice note is transcribed before the
 * prompt is built, so the message text already *is* the transcript. Without
 * saying that, every voice note made the agent wonder whether it should
 * transcribe the recording, look for an earlier transcript, or use a media
 * tool — a confusion that cost a turn each time.
 */
function describeAttachment(filePart: FilePartInput, hasText: boolean): string {
  const name = filePart.filename ?? "file";

  if ((filePart.mime ?? "").startsWith("audio/") && hasText) {
    return (
      "[Voice note from Telegram — already transcribed: the text above is the transcript. " +
      "Do not transcribe it again, do not call an STT or media tool, and do not remark on it. " +
      "The recording is stored with the session; telegram_session_media can extract it if " +
      "someone asks to hear it again.]"
    );
  }

  return `[Attachment: ${name} (${filePart.mime}) — stored with this session; use telegram_session_media to list or extract it later]`;
}


export function getPromptBotInstance(): Bot<Context> | null {
  return botInstance;
}

export function getPromptChatId(): number | null {
  return chatIdInstance;
}

function buildPromptRequest(
  currentSession: { id: string; directory: string },
  sessionState: { agent: string | null; model: { providerID: string; modelID: string; variant?: string } | null },
  text: string,
  fileParts: FilePartInput[],
): { promptOptions: PromptRequestOptions; promptErrorLogContext: PromptErrorLogContext } {
  const parts: Array<TextPartInput | FilePartInput> = [];

  // Attachments are stored with the session, but their bytes are not visible to
  // the model as files. Naming them (and the reader tool) in the prompt is what
  // lets a later turn find a photo or recording the user refers back to; without
  // it the agent only knew about the attachment it received, never that it could
  // retrieve it again.
  const hasText = text.trim().length > 0;
  const attachmentNote = fileParts
    .map((filePart) => describeAttachment(filePart, hasText))
    .join("\n");
  const textWithAttachments = attachmentNote
    ? `${text.trim().length > 0 ? `${text}\n\n` : ""}${attachmentNote}`
    : text;

  if (textWithAttachments.trim().length > 0) {
    parts.push({ type: "text", text: textWithAttachments });
  }

  parts.push(...fileParts);

  // No model/agent here on purpose: the backend binds both to the session and
  // the prompt payload does not carry them. Sending the bot's own values used
  // to overwrite the session's selection on every message.
  const promptOptions: PromptRequestOptions = {
    sessionID: currentSession.id,
    directory: currentSession.directory,
    parts,
  };

  return {
    promptOptions,
    promptErrorLogContext: {
      sessionId: currentSession.id,
      directory: currentSession.directory,
      agent: sessionState.agent || "default",
      modelProvider: sessionState.model?.providerID || "default",
      modelId: sessionState.model?.modelID || "default",
      variant: sessionState.model?.variant || "default",
      promptLength: text.length,
      fileCount: fileParts.length,
    },
  };
}

function setActivePromptResponseMode(sessionId: string, responseMode: PromptResponseMode): void {
  activePromptResponseModes.set(sessionId, responseMode);
}

export function getDefaultPromptResponseMode(): PromptResponseMode {
  return isTtsEnabled() ? "text_and_tts" : "text_only";
}

export function activatePromptResponseMode(
  sessionId: string,
  responseMode: PromptResponseMode,
): void {
  setActivePromptResponseMode(sessionId, responseMode);
}

export function clearPromptResponseMode(sessionId: string): void {
  activePromptResponseModes.delete(sessionId);
}

export function consumePromptResponseMode(sessionId: string): PromptResponseMode | null {
  const responseMode = activePromptResponseModes.get(sessionId) ?? null;
  activePromptResponseModes.delete(sessionId);
  return responseMode;
}

type PromptSessionState = {
  agent: string | null;
  model: { providerID: string; modelID: string; variant?: string } | null;
};

function notifyPromptSubmitFailure(
  bot: Bot<Context>,
  scopeKey: string,
  sessionId: string,
  chatId: number,
  threadId: number | null,
  responseMode: PromptResponseMode,
  promptOptions: PromptRequestOptions,
  promptErrorLogContext: PromptErrorLogContext,
  sessionState: PromptSessionState,
  error: unknown,
): void {
  const summary = describePromptSubmitError(error);
  const errorType = classifyPromptSubmitError(error);
  const errorMessageKey =
    errorType === "session_not_found"
      ? "bot.prompt_send_error_session_not_found"
      : "bot.prompt_send_error";

  let text = t(errorMessageKey, { details: summary });
  let replyMarkup: InlineKeyboard | undefined;
  if (errorType !== "session_not_found") {
    const token = stashFailedPrompt(scopeKey, () => {
      submitPromptRequest(
        bot,
        scopeKey,
        sessionId,
        chatId,
        threadId,
        responseMode,
        promptOptions,
        promptErrorLogContext,
        sessionState,
      );
    });
    text = t("bot.prompt_send_error_retry", { details: summary });
    replyMarkup = new InlineKeyboard().text(
      t("bot.prompt_retry_button"),
      `${PROMPT_RETRY_CALLBACK_PREFIX}${token}`,
    );
  }

  void bot.api
    .sendMessage(chatId, text, {
      ...getThreadSendOptions(threadId),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    })
    .catch(() => {});
}

function submitPromptRequest(
  bot: Bot<Context>,
  scopeKey: string,
  sessionId: string,
  chatId: number,
  threadId: number | null,
  responseMode: PromptResponseMode,
  promptOptions: PromptRequestOptions,
  promptErrorLogContext: PromptErrorLogContext,
  sessionState: PromptSessionState,
): void {
  setActivePromptResponseMode(sessionId, responseMode);
  const runState = sessionState;
  assistantRunState.startRun(sessionId, {
    startedAt: Date.now(),
    configuredAgent: runState.agent ?? undefined,
    configuredProviderID: runState.model?.providerID,
    configuredModelID: runState.model?.modelID,
  });

  logger.info(
    `[Bot] Calling session.promptAsync (fire-and-forget) with agent=${runState.agent ?? "session-default"}, fileCount=${promptErrorLogContext.fileCount}...`,
  );

  safeBackgroundTask({
    taskName: "session.promptAsync",
    task: () => opencodeClient.session.promptAsync(promptOptions),
    onSuccess: ({ error }) => {
      if (!error) {
        logger.info("[Bot] session.promptAsync accepted");
        return;
      }

      const details = formatErrorDetails(error, 6000);
      logger.error("[Bot] OpenCode API returned an error for session.promptAsync", promptErrorLogContext);
      logger.error("[Bot] session.promptAsync error details:", details);
      logger.error("[Bot] session.promptAsync raw API error object:", error);

      assistantRunState.clearRun(sessionId, "prompt_submit_error");
      notifyPromptSubmitFailure(
        bot,
        scopeKey,
        sessionId,
        chatId,
        threadId,
        responseMode,
        promptOptions,
        promptErrorLogContext,
        sessionState,
        error,
      );
    },
    onError: (error) => {
      const details = formatErrorDetails(error, 6000);
      logger.error("[Bot] session.promptAsync background task failed", promptErrorLogContext);
      logger.error("[Bot] session.promptAsync background failure details:", details);
      logger.error("[Bot] session.promptAsync raw background error object:", error);

      clearPromptResponseMode(sessionId);
      assistantRunState.clearRun(sessionId, "prompt_submit_background_error");
      notifyPromptSubmitFailure(
        bot,
        scopeKey,
        sessionId,
        chatId,
        threadId,
        responseMode,
        promptOptions,
        promptErrorLogContext,
        sessionState,
        error,
      );
    },
  });
}

async function projectDirectoryExists(directory: string): Promise<boolean> {
  try {
    await access(directory);
    return true;
  } catch {
    return false;
  }
}

function resetMismatchedSessionContextForScope(scopeKey: string): void {
  clearAllInteractionState(INTERACTION_CLEAR_REASON.SESSION_MISMATCH_RESET, scopeKey);
  clearSession(scopeKey);
}

/**
 * Sessions known to have at least one message. The gate only looks at a
 * session's first message; remembering the answer costs one history read per
 * session instead of one per prompt.
 */
const sessionsWithMessages = new Set<string>();

async function sessionHasMessages(sessionId: string, directory: string): Promise<boolean> {
  if (sessionsWithMessages.has(sessionId)) {
    return true;
  }
  try {
    const items = await loadFirstSessionHistoryItems(sessionId, directory, 1);
    if (items.length > 0) {
      sessionsWithMessages.add(sessionId);
      return true;
    }
    return false;
  } catch (error) {
    // Never block a prompt because the history read failed: fail open.
    logger.debug(`[SessionGate] Could not read history of ${sessionId}:`, error);
    return true;
  }
}

export interface ProcessPromptDeps {
  bot: Bot<Context>;
  ensureEventSubscription: (directory: string) => Promise<void>;
  prepareSessionForPrompt?: (sessionId: string) => Promise<void>;
}

/**
 * Processes a user prompt: ensures project/session, subscribes to events, and sends
 * the prompt to OpenCode. Used by text, voice, and photo message handlers.
 *
 * @param ctx - Grammy context
 * @param text - Text content of the prompt
 * @param deps - Dependencies (bot and event subscription)
 * @param fileParts - Optional file parts (for photo/document attachments)
 * @returns true if the prompt was dispatched, false if it was blocked/failed early.
 */
export async function processUserPrompt(
  ctx: Context,
  text: string,
  deps: ProcessPromptDeps,
  fileParts: FilePartInput[] = [],
  options: ProcessPromptOptions = {},
): Promise<boolean> {
  const { bot, ensureEventSubscription, prepareSessionForPrompt } = deps;
  const scope = getScopeFromContext(ctx);
  const responseMode = options.responseMode ?? getDefaultPromptResponseMode();
  const scopeKey = scope?.key ?? GLOBAL_SCOPE_KEY;
  const usePinned = ctx.chat?.type !== CHAT_TYPE.PRIVATE;

  if (
    scope?.context === SCOPE_CONTEXT.GROUP_TOPIC &&
    ctx.chat &&
    typeof scope.threadId === "number" &&
    (await getScheduledTaskTopicByChatAndThread(ctx.chat.id, scope.threadId))
  ) {
    await ctx.reply(t("task.output_topic_blocked"), getThreadSendOptions(scope.threadId));
    return false;
  }

  const currentProject = getCurrentProject(scopeKey);
  if (!currentProject) {
    await ctx.reply(t("bot.project_not_selected"));
    return false;
  }

  if (
    scope?.context === SCOPE_CONTEXT.GROUP_TOPIC &&
    currentProject.id.includes(":") &&
    !(await projectDirectoryExists(currentProject.worktree))
  ) {
    await ctx.reply(t("topic.worktree_missing"), getThreadSendOptions(scope.threadId));
    return false;
  }

  botInstance = bot;
  chatIdInstance = ctx.chat!.id;

  // Record the prompt as the "jump back" pin of its slot (owner vs others).
  // Runs before the gate and before session creation so the pin exists even if
  // the prompt is later held or blocked.
  if (usePinned) {
    jumpPinManager.recordPrompt({
      api: bot.api,
      chatId: ctx.chat!.id,
      scopeKey,
      messageId: ctx.message?.message_id,
      from: ctx.from,
      messageText: ctx.message?.text,
    });
  }

  // Initialize pinned message manager if not already
  if (usePinned && !pinnedMessageManager.isInitialized(scopeKey)) {
    pinnedMessageManager.initialize(bot.api, ctx.chat!.id, scopeKey, scope?.threadId ?? null);
  }

  // Initialize keyboard manager if not already
  keyboardManager.initialize(bot.api, ctx.chat!.id, scopeKey);

  let currentSession = getCurrentSession(scopeKey);

  if (scope?.context === SCOPE_CONTEXT.GROUP_TOPIC && !getTopicBindingByScopeKey(scopeKey)) {
    await ctx.reply(t(BOT_I18N_KEY.TOPIC_UNBOUND), getThreadSendOptions(scope.threadId));
    return false;
  }

  if (currentSession && currentSession.directory !== currentProject.worktree) {
    logger.warn(
      `[Bot] Session/project mismatch detected. sessionDirectory=${currentSession.directory}, projectDirectory=${currentProject.worktree}. Resetting session context.`,
    );
    resetMismatchedSessionContextForScope(scopeKey);
    await ctx.reply(t("bot.session_reset_project_mismatch"));
    return false;
  }

  // Redundant-session gate: a brand-new session whose request already has a
  // home somewhere else. Hold the prompt before the session exists, so the
  // user can compare, continue here, or forward it — no session is created and
  // nothing has to be deleted afterwards. `/new` creates the topic and session
  // eagerly, so "new" also means "this session has no messages yet".
  const gateApplies =
    !options.skipGate &&
    text.trim().length >= GATE_MIN_TEXT_LENGTH &&
    (!currentSession || !(await sessionHasMessages(currentSession.id, currentSession.directory)));

  if (gateApplies) {
    const candidates = await findSimilarSessions(text, {
      directory: currentProject.worktree,
    });
    const ownBinding = getTopicBindingByScopeKey(scopeKey);
    const hits = dropSelfHits(candidates, ownBinding ? [ownBinding.sessionId] : []);

    if (hits.length > 0) {
      const pending = stashGatePrompt({
        scopeKey,
        chatId: ctx.chat!.id,
        threadId: scope?.threadId ?? null,
        text,
        fileParts,
        responseMode,
        hits,
      });

      await ctx.reply(formatGateMessage(hits), {
        parse_mode: "HTML",
        reply_markup: buildGateKeyboard(hits, pending.token),
        ...getThreadSendOptions(scope?.threadId ?? null),
      });

      logger.info(
        `[SessionGate] Held prompt in ${scopeKey}: ${hits
          .map((hit) => `${hit.id}(${Math.round(hit.coverage * 100)}%)`)
          .join(", ")}`,
      );
      return false;
    }
  }

  if (!currentSession) {
    if (scope?.context === SCOPE_CONTEXT.GROUP_TOPIC) {
      await ctx.reply(t(BOT_I18N_KEY.TOPIC_UNBOUND), getThreadSendOptions(scope.threadId));
      return false;
    }

    await ctx.reply(t("bot.creating_session"));

    const groupModel = getGroupDefaultModelForScope(scopeKey);
    const { data: session, error } = groupModel
      ? await sessionCreateInDirectory(currentProject.worktree, { model: groupModel })
      : await sessionCreateInDirectory(currentProject.worktree);

    if (error || !session) {
      await ctx.reply(t("bot.create_session_error"));
      return false;
    }

    logger.info(
      `[Bot] Created new session: id=${session.id}, title="${session.title}", project=${currentProject.worktree}`,
    );

    currentSession = {
      id: session.id,
      title: session.title,
      directory: currentProject.worktree,
    };

    setCurrentSession(currentSession, scopeKey);
    await ingestSessionInfoForCache(session);

    // Create pinned message for new session
    if (usePinned) {
      try {
        await pinnedMessageManager.onSessionChange(session.id, session.title, scopeKey);
      } catch (err) {
        logger.error("[Bot] Error creating pinned message for new session:", err);
      }
    }

    if (usePinned && pinnedMessageManager.getContextLimit(scopeKey) === 0) {
      await pinnedMessageManager.refreshContextLimit(scopeKey);
    }

    const currentAgent = await resolveProjectAgent(getStoredAgent(scopeKey), scopeKey);
    // A fresh session has no model yet: the project configuration decides.
    const currentModel = {
      providerID: "",
      modelID: "",
      variant: "default",
    };
    const contextInfo =
      (usePinned ? pinnedMessageManager.getContextInfo(scopeKey) : null) ??
      keyboardManager.getContextInfo(scopeKey) ??
      (usePinned && pinnedMessageManager.getContextLimit(scopeKey) > 0
        ? { tokensUsed: 0, tokensLimit: pinnedMessageManager.getContextLimit(scopeKey) }
        : null);
    const variantName = formatVariantForButton(currentModel.variant || "default");
    const keyboard = createMainKeyboard(
      currentAgent,
      currentModel,
      contextInfo ?? undefined,
      variantName,
    );

    await ctx.reply(t("bot.session_created", { title: session.title }), {
      reply_markup: keyboard,
    });
  } else {
    logger.info(
      `[Bot] Using existing session: id=${currentSession.id}, title="${currentSession.title}"`,
    );

    // Ensure the pinned message exists and reflects this session. Without this,
    // a session restored from settings after a restart never gives the pinned
    // manager its sessionId, so it cannot refresh the title and the pin keeps
    // showing "new session".
    if (usePinned) {
      try {
        if (!pinnedMessageManager.getState(scopeKey).messageId) {
          await pinnedMessageManager.onSessionChange(
            currentSession.id,
            currentSession.title,
            scopeKey,
          );
        } else {
          await pinnedMessageManager.onExistingSession(
            currentSession.id,
            currentSession.title,
            currentSession.directory,
            scopeKey,
          );
        }
      } catch (err) {
        logger.error("[Bot] Error syncing pinned message for existing session:", err);
      }
    }
  }

  await ensureEventSubscription(currentSession.directory);

  summaryAggregator.setSession(currentSession.id);

  try {
    const sessionAgent = await readSessionAgent(currentSession.id, currentSession.directory);
    const sessionModel = await readSessionModel(currentSession.id, currentSession.directory);
    if (prepareSessionForPrompt) {
      await prepareSessionForPrompt(currentSession.id);
    }

    const originHeader = buildSenderOriginHeader(ctx);
    const textWithOrigin = originHeader ? `${originHeader}\n\n${text}` : text;
    const request = buildPromptRequest(
      currentSession,
      { agent: sessionAgent, model: sessionModel },
      textWithOrigin,
      fileParts,
    );
    sessionsWithMessages.add(currentSession.id);
    submitPromptRequest(
      bot,
      scopeKey,
      currentSession.id,
      ctx.chat!.id,
      scope?.threadId ?? null,
      responseMode,
      request.promptOptions,
      request.promptErrorLogContext,
      { agent: sessionAgent, model: sessionModel },
    );

    return true;
  } catch (err) {
    const summary = formatErrorSummary(err, 800);
    logger.error("Error in prompt handler:", err);
    logger.error("[Bot] Prompt handler failure summary:", summary);
    if (interactionManager.getSnapshot(scopeKey)) {
      clearAllInteractionState(INTERACTION_CLEAR_REASON.MESSAGE_HANDLER_ERROR, scopeKey);
    }
    await ctx.reply(t("error.generic", { details: summary }));
    return false;
  }
}
