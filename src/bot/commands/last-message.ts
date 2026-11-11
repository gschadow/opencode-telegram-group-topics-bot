import type { Context } from "grammy";
import { config } from "../../config.js";
import { t } from "../../i18n/index.js";
import { loadLastAssistantMessage, loadLastVisibleTurn } from "../../session/history.js";
import { getAssistantParseMode } from "../../summary/formatter.js";
import { renderTelegramMessage } from "../../telegram/render/pipeline.js";
import { getThreadSendOptions } from "../scope.js";
import { sendTableImages } from "../utils/send-table-images.js";
import { sendBotRenderedPart } from "../utils/telegram-text.js";

export const LAST_MESSAGE_MAX_LENGTH = 3500;

export type LastMessageSendResult = "sent" | "empty";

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

export function formatLastMessage(role: "user" | "assistant", text: string): string {
  const title = t("last.title");
  const label = role === "user" ? t("sessions.preview.you") : t("sessions.preview.agent");
  return `${title}\n\n${label} ${truncateForTelegram(text)}`;
}

interface SendLastSessionMessageParams {
  api: Context["api"];
  chatId: number;
  threadId: number | null;
  sessionId: string;
  sessionDirectory: string;
}

/**
 * Send the session's last visible turn into a chat/thread at full length, using
 * the same renderer as a live answer (so tables replay as <pre> or as images).
 * Shared by /last and by the session-switch preview, so switching to a session
 * shows exactly what /last would show.
 */
export async function sendLastSessionMessage({
  api,
  chatId,
  threadId,
  sessionId,
  sessionDirectory,
}: SendLastSessionMessageParams): Promise<LastMessageSendResult> {
  const lastVisibleTurn =
    (await loadLastAssistantMessage(sessionId, sessionDirectory)) ??
    (await loadLastVisibleTurn(sessionId, sessionDirectory));

  if (!lastVisibleTurn) {
    return "empty";
  }

  const text = formatLastMessage(lastVisibleTurn.role, lastVisibleTurn.text);
  const sendOptions = getThreadSendOptions(threadId);
  const parseMode = getAssistantParseMode();
  if (parseMode !== "MarkdownV2") {
    await api.sendMessage(chatId, text, sendOptions);
    return "sent";
  }

  const { parts, images } = renderTelegramMessage(text, {
    maxPartLength: 4096,
    tableMaxWidth: config.tables.fitWidth,
    tableImages: config.tables.imageEnabled,
  });

  for (const part of parts) {
    await sendBotRenderedPart({
      api,
      chatId,
      part,
      options: sendOptions,
    });
  }

  if (images.length > 0) {
    await sendTableImages({
      api,
      chatId,
      threadId,
      images,
      sessionId,
    });
  }

  return "sent";
}
