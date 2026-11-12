import { GrammyError, type Api, type RawApi } from "grammy";
import { logger } from "../../utils/logger.js";
import {
  editMessageWithMarkdownFallback,
  getTelegramRetryAfterMs,
  sendMessageWithMarkdownFallback,
} from "./send-with-markdown-fallback.js";
import type { TelegramRenderedPart } from "../../telegram/render/types.js";

type SendMessageApi = Pick<Api<RawApi>, "sendMessage">;
type EditMessageApi = Pick<Api<RawApi>, "editMessageText">;

type TelegramSendMessageOptions = Parameters<SendMessageApi["sendMessage"]>[2];
type TelegramEditMessageOptions = Parameters<EditMessageApi["editMessageText"]>[3];

export type TelegramTextFormat = "raw" | "markdown_v2" | "html";

interface SendBotTextParams {
  api: SendMessageApi;
  chatId: Parameters<SendMessageApi["sendMessage"]>[0];
  text: string;
  rawFallbackText?: string;
  options?: TelegramSendMessageOptions;
  format?: TelegramTextFormat;
}

interface EditBotTextParams {
  api: EditMessageApi;
  chatId: Parameters<EditMessageApi["editMessageText"]>[0];
  messageId: Parameters<EditMessageApi["editMessageText"]>[1];
  text: string;
  rawFallbackText?: string;
  options?: TelegramEditMessageOptions;
  format?: TelegramTextFormat;
}

function resolveParseMode(format: TelegramTextFormat | undefined): "MarkdownV2" | "HTML" | undefined {
  if (format === "markdown_v2") {
    return "MarkdownV2";
  }

  if (format === "html") {
    return "HTML";
  }

  return undefined;
}

export async function sendBotText({
  api,
  chatId,
  text,
  rawFallbackText,
  options,
  format = "raw",
}: SendBotTextParams): Promise<Awaited<ReturnType<SendMessageApi["sendMessage"]>>> {
  return await sendMessageWithMarkdownFallback({
    api,
    chatId,
    text,
    rawFallbackText,
    options,
    parseMode: resolveParseMode(format),
  });
}

export async function editBotText({
  api,
  chatId,
  messageId,
  text,
  rawFallbackText,
  options,
  format = "raw",
}: EditBotTextParams): Promise<Awaited<ReturnType<EditMessageApi["editMessageText"]>>> {
  return await editMessageWithMarkdownFallback({
    api,
    chatId,
    messageId,
    text,
    rawFallbackText,
    options,
    parseMode: resolveParseMode(format),
  });
}

interface SendRenderedPartParams {
  api: SendMessageApi;
  chatId: Parameters<SendMessageApi["sendMessage"]>[0];
  part: TelegramRenderedPart;
  options?: TelegramSendMessageOptions;
}

interface EditRenderedPartParams {
  api: EditMessageApi;
  chatId: Parameters<EditMessageApi["editMessageText"]>[0];
  messageId: Parameters<EditMessageApi["editMessageText"]>[1];
  part: TelegramRenderedPart;
  options?: TelegramEditMessageOptions;
}

/**
 * An entity rejection is the only case that warrants the plain-text retry;
 * rate limits must bubble up so the caller's retry logic sees them, and
 * "message is not modified" means the content is already correct.
 */
function shouldFallBackToPlainText(error: unknown): boolean {
  if (getTelegramRetryAfterMs(error)) {
    return false;
  }
  if (error instanceof GrammyError) {
    if (/message is not modified/i.test(error.description)) {
      return false;
    }
    return /entit|parse|can't parse|unsupported/i.test(error.description);
  }
  return false;
}

export async function sendBotRenderedPart({
  api,
  chatId,
  part,
  options,
}: SendRenderedPartParams): Promise<Awaited<ReturnType<SendMessageApi["sendMessage"]>>> {
  if (part.entities?.length) {
    try {
      return await api.sendMessage(chatId, part.text, {
        ...(options || {}),
        entities: part.entities,
      });
    } catch (error) {
      if (!shouldFallBackToPlainText(error)) {
        throw error;
      }
      logger.warn("[TelegramText] Entity payload rejected; resending as plain text", {
        entityCount: part.entities.length,
        reason: error instanceof Error ? error.message : String(error),
      });
      return await api.sendMessage(chatId, part.fallbackText, options);
    }
  }

  return await api.sendMessage(chatId, part.text, options);
}

export async function editBotRenderedPart({
  api,
  chatId,
  messageId,
  part,
  options,
}: EditRenderedPartParams): Promise<Awaited<ReturnType<EditMessageApi["editMessageText"]>>> {
  if (part.entities?.length) {
    try {
      return await api.editMessageText(chatId, messageId, part.text, {
        ...(options || {}),
        entities: part.entities,
      });
    } catch (error) {
      if (error instanceof GrammyError && /message is not modified/i.test(error.description)) {
        // The streamed message already carries this content.
        return undefined as unknown as Awaited<ReturnType<EditMessageApi["editMessageText"]>>;
      }
      if (!shouldFallBackToPlainText(error)) {
        throw error;
      }
      logger.warn("[TelegramText] Entity payload rejected on edit; rewriting as plain text", {
        entityCount: part.entities.length,
        reason: error instanceof Error ? error.message : String(error),
      });
      return await api.editMessageText(chatId, messageId, part.fallbackText, options);
    }
  }

  // A part without entities is the common case for a short plain answer. Editing
  // a streamed message with exactly the content it already has returns 400
  // "message is not modified"; treating that as a failure made the coordinator
  // retry the same delivery every settle interval, hammering the chat and the
  // flood-control budget of everything else in it.
  try {
    return await api.editMessageText(chatId, messageId, part.text, options);
  } catch (error) {
    if (error instanceof GrammyError && /message is not modified/i.test(error.description)) {
      return undefined as unknown as Awaited<ReturnType<EditMessageApi["editMessageText"]>>;
    }
    throw error;
  }
}
