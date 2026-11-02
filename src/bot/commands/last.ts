import { CommandContext, Context } from "grammy";
import { config } from "../../config.js";
import { getCurrentProject } from "../../settings/manager.js";
import { getCurrentSession } from "../../session/manager.js";
import { questionManager } from "../../question/manager.js";
import { loadLastAssistantMessage, loadLastVisibleTurn } from "../../session/history.js";
import { logger } from "../../utils/logger.js";
import { t } from "../../i18n/index.js";
import { getScopeFromContext, getScopeKeyFromContext, getThreadSendOptions } from "../scope.js";
import { showCurrentQuestion } from "../handlers/question.js";
import { getAssistantParseMode } from "../../summary/formatter.js";
import { sendBotRenderedPart } from "../utils/telegram-text.js";
import { sendTableImages } from "../utils/send-table-images.js";
import { renderTelegramMessage } from "../../telegram/render/pipeline.js";

const LAST_MESSAGE_MAX_LENGTH = 3500;

/**
 * Truncation must not cut a table in half: a header row without its separator
 * is not a table any more, so it would replay as raw pipes. Cut at a paragraph
 * boundary first, then at a line boundary.
 */
export function truncateForTelegram(text: string, maxLength = LAST_MESSAGE_MAX_LENGTH): string {
  if (text.length <= maxLength) {
    return text;
  }

  const window = text.slice(0, Math.max(0, maxLength - 3));
  let cut = window.lastIndexOf("\n\n");
  if (cut < maxLength / 2) {
    const lineCut = window.lastIndexOf("\n");
    cut = lineCut > 0 ? lineCut : window.length;
  }

  return `${text.slice(0, cut).trimEnd()}\n\n…`;
}

function formatLastMessage(role: "user" | "assistant", text: string): string {
  const title = t("last.title");
  const label = role === "user" ? t("sessions.preview.you") : t("sessions.preview.agent");
  return `${title}\n\n${label} ${truncateForTelegram(text)}`;
}

export async function lastCommand(ctx: CommandContext<Context>): Promise<void> {
  try {
    const scopeKey = getScopeKeyFromContext(ctx);
    const scope = getScopeFromContext(ctx);
    const sendOptions = getThreadSendOptions(scope?.threadId ?? null);

    if (
      questionManager.isActive(scopeKey) &&
      questionManager.getActiveMessageId(scopeKey) === null
    ) {
      await showCurrentQuestion(ctx.api, ctx.chat!.id, scopeKey, scope?.threadId ?? null);
      return;
    }

    const currentProject = getCurrentProject(scopeKey);
    if (!currentProject) {
      await ctx.reply(t("bot.project_not_selected"), sendOptions);
      return;
    }

    const currentSession = getCurrentSession(scopeKey);
    if (!currentSession) {
      await ctx.reply(t("last.session_not_selected"), sendOptions);
      return;
    }

    const lastVisibleTurn =
      (await loadLastAssistantMessage(currentSession.id, currentSession.directory)) ??
      (await loadLastVisibleTurn(currentSession.id, currentSession.directory));
    if (!lastVisibleTurn) {
      await ctx.reply(t("last.empty"), sendOptions);
      return;
    }

    const text = formatLastMessage(lastVisibleTurn.role, lastVisibleTurn.text);
    const parseMode = getAssistantParseMode();
    if (parseMode !== "MarkdownV2") {
      await ctx.reply(text, sendOptions);
      return;
    }

    // Same renderer as a live answer, so what /last shows is what the stream
    // showed -- including tables as <pre> and, when they do not fit, images.
    const { parts, images } = renderTelegramMessage(text, {
      maxPartLength: 4096,
      tableMaxWidth: config.tables.fitWidth,
      tableImages: config.tables.imageEnabled,
    });

    for (const part of parts) {
      await sendBotRenderedPart({
        api: ctx.api,
        chatId: ctx.chat!.id,
        part,
        options: sendOptions,
      });
    }

    if (images.length > 0) {
      await sendTableImages({
        api: ctx.api,
        chatId: ctx.chat!.id,
        threadId: scope?.threadId ?? null,
        images,
        sessionId: currentSession.id,
      });
    }
  } catch (error) {
    logger.error("[Last] Error loading latest session message:", error);
    const scope = getScopeFromContext(ctx);
    await ctx.reply(t("last.fetch_error"), getThreadSendOptions(scope?.threadId ?? null));
  }
}
