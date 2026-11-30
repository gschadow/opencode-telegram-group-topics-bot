import { logger } from "../../utils/logger.js";
import type { Api, RawApi } from "grammy";

type SendMessageApi = Pick<Api<RawApi>, "sendMessage">;
type EditMessageApi = Pick<Api<RawApi>, "editMessageText">;
type TelegramSendMessageOptions = Parameters<SendMessageApi["sendMessage"]>[2];
type TelegramEditMessageOptions = Parameters<EditMessageApi["editMessageText"]>[3];

interface SendMessageWithMarkdownFallbackParams {
  api: SendMessageApi;
  chatId: Parameters<SendMessageApi["sendMessage"]>[0];
  text: string;
  rawFallbackText?: string;
  options?: TelegramSendMessageOptions;
  parseMode?: "Markdown" | "MarkdownV2" | "HTML";
}

interface EditMessageWithMarkdownFallbackParams {
  api: EditMessageApi;
  chatId: Parameters<EditMessageApi["editMessageText"]>[0];
  messageId: Parameters<EditMessageApi["editMessageText"]>[1];
  text: string;
  rawFallbackText?: string;
  options?: TelegramEditMessageOptions;
  parseMode?: "Markdown" | "MarkdownV2" | "HTML";
}

const MARKDOWN_PARSE_ERROR_MARKERS = [
  "can't parse entities",
  "can't parse entity",
  "can't find end of the entity",
  "entity beginning",
  "bad request: can't parse",
];

const MARKDOWN_V2_RESERVED_CHARS = new Set([
  "_",
  "*",
  "[",
  "]",
  "(",
  ")",
  "~",
  "`",
  ">",
  "#",
  "+",
  "-",
  "=",
  "|",
  "{",
  "}",
  ".",
  "!",
  "\\",
]);
const MARKDOWN_V2_ESCAPED_CHAR = /\\([_\*\[\]\(\)~`>#+\-=|{}.!\\])/g;

const MESSAGE_NOT_MODIFIED_MARKER = "message is not modified";
const MESSAGE_TOO_LONG_MARKERS = ["message is too long", "too long"];
const MESSAGE_GONE_MARKERS = [
  "message to delete not found",
  "message to edit not found",
  "message not found",
  "message can't be deleted",
  "message_id_invalid",
];

export function escapeTelegramMarkdownV2(text: string): string {
  let result = "";
  let trailingBackslashes = 0;

  for (const char of text) {
    if (char === "\\") {
      result += char;
      trailingBackslashes += 1;
      continue;
    }

    const isEscaped = trailingBackslashes % 2 === 1;
    trailingBackslashes = 0;

    if (MARKDOWN_V2_RESERVED_CHARS.has(char) && !isEscaped) {
      result += `\\${char}`;
      continue;
    }

    result += char;
  }

  return result;
}

function unescapeTelegramMarkdownV2(text: string): string {
  return text.replace(MARKDOWN_V2_ESCAPED_CHAR, "$1");
}

/** Plain-text rendering of our Telegram HTML, used when the HTML is rejected. */
function htmlToPlainText(text: string): string {
  return text
    .replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

function stripMarkdownFormattingOptions<
  T extends TelegramSendMessageOptions | TelegramEditMessageOptions | undefined,
>(options: T): T {
  if (!options) {
    return options;
  }

  const rawOptions = {
    ...options,
  } as NonNullable<T> & {
    parse_mode?: unknown;
    entities?: unknown;
  };

  delete rawOptions.parse_mode;
  delete rawOptions.entities;

  return rawOptions as T;
}

function getErrorText(error: unknown): string {
  const parts: string[] = [];

  if (error instanceof Error) {
    parts.push(error.message);
  }

  if (typeof error === "object" && error !== null) {
    const description = Reflect.get(error, "description");
    if (typeof description === "string") {
      parts.push(description);
    }

    const message = Reflect.get(error, "message");
    if (typeof message === "string") {
      parts.push(message);
    }
  }

  if (typeof error === "string") {
    parts.push(error);
  }

  if (parts.length === 0) {
    return "";
  }

  return parts.join("\n").toLowerCase();
}

export function isTelegramMarkdownParseError(error: unknown): boolean {
  const errorText = getErrorText(error);
  if (!errorText) {
    return false;
  }

  return MARKDOWN_PARSE_ERROR_MARKERS.some((marker) => errorText.includes(marker));
}

export function isTelegramMessageNotModifiedError(error: unknown): boolean {
  const errorText = getErrorText(error);
  if (!errorText) {
    return false;
  }

  return errorText.includes(MESSAGE_NOT_MODIFIED_MARKER);
}

/**
 * True when Telegram reports that the target message no longer exists (already
 * deleted by us, by the user, or by Telegram). Deleting such a message is
 * idempotent from our point of view: the desired end state is reached.
 */
export function isTelegramMessageGoneError(error: unknown): boolean {
  const errorText = getErrorText(error);
  if (!errorText) {
    return false;
  }

  return MESSAGE_GONE_MARKERS.some((marker) => errorText.includes(marker));
}

export function isTelegramMessageTooLongError(error: unknown): boolean {
  const errorText = getErrorText(error);
  if (!errorText) {
    return false;
  }

  return MESSAGE_TOO_LONG_MARKERS.some((marker) => errorText.includes(marker));
}

export function getTelegramRetryAfterMs(error: unknown): number | null {
  if (!error || typeof error !== "object") {
    return null;
  }

  const params = Reflect.get(error, "parameters");
  if (params && typeof params === "object") {
    const retryAfter = Reflect.get(params, "retry_after");
    if (typeof retryAfter === "number" && retryAfter > 0) {
      return retryAfter * 1000;
    }
  }

  // Telegram does not always attach `parameters.retry_after` to a 429: group
  // flood control may answer with only the description
  // "Too Many Requests: retry after 27". Treating that as a hard error threw
  // the call away (observed 2026-11-30: /rename, voice status, and stream
  // delivery all lost their replies to the same 429 burst).
  const description = Reflect.get(error, "description");
  if (typeof description === "string") {
    const match = /retry after (\d+)/i.exec(description);
    if (match) {
      return Number(match[1]) * 1000;
    }
  }

  if (Reflect.get(error, "error_code") === 429) {
    return 5_000;
  }

  return null;
}

/**
 * Run a Telegram API call, retrying it when it is rejected with a 429 flood
 * control error (`retry_after`). Telegram rate-limits edits of the same
 * message hard, and an unretried 429 on the final-delivery path used to throw
 * and (via an unhandled rejection) crash the bot. Retrying after the
 * server-provided delay keeps the delivered content intact.
 */
export async function retryOnTelegramRateLimit<T>(
  operation: () => Promise<T>,
  onRetry?: (retryAfterMs: number, attempt: number) => void,
): Promise<T> {
  let attempt = 0;

  while (true) {
    try {
      return await operation();
    } catch (error) {
      const retryAfterMs = getTelegramRetryAfterMs(error);
      if (!retryAfterMs) {
        throw error;
      }

      attempt += 1;
      onRetry?.(retryAfterMs, attempt);
      await new Promise((resolve) => setTimeout(resolve, retryAfterMs + 100));
    }
  }
}

export async function sendMessageWithMarkdownFallback({
  api,
  chatId,
  text,
  rawFallbackText,
  options,
  parseMode,
}: SendMessageWithMarkdownFallbackParams): Promise<
  Awaited<ReturnType<SendMessageApi["sendMessage"]>>
> {
  if (!parseMode) {
    return await api.sendMessage(chatId, text, options);
  }

  const markdownOptions: TelegramSendMessageOptions = {
    ...(options || {}),
    parse_mode: parseMode,
  };

  const fallbackText =
    rawFallbackText ??
    (parseMode === "MarkdownV2"
      ? unescapeTelegramMarkdownV2(text)
      : parseMode === "HTML"
        ? htmlToPlainText(text)
        : text);

  try {
    return await api.sendMessage(chatId, text, markdownOptions);
  } catch (error) {
    if (isTelegramMessageTooLongError(error)) {
      // Escaping inflated the text past Telegram's hard limit. The raw
      // fallback is unescaped (shorter) and will fit — send it instead of
      // rethrowing, so streaming content is never dropped.
      logger.warn(
        "[Bot] Markdown send exceeds Telegram length limit, sending in raw mode",
        error,
      );
      return await api.sendMessage(chatId, fallbackText, stripMarkdownFormattingOptions(options));
    }

    if (!isTelegramMarkdownParseError(error)) {
      throw error;
    }

    if (parseMode === "MarkdownV2") {
      const escapedText = escapeTelegramMarkdownV2(text);
      if (escapedText !== text) {
        logger.warn(
          "[Bot] Markdown parse failed, retrying assistant message with escaped MarkdownV2",
          error,
        );

        try {
          return await api.sendMessage(chatId, escapedText, markdownOptions);
        } catch (escapedError) {
          if (!isTelegramMarkdownParseError(escapedError)) {
            throw escapedError;
          }

          logger.warn(
            "[Bot] Escaped Markdown parse failed, retrying assistant message in raw mode",
            escapedError,
          );
          return await api.sendMessage(
            chatId,
            fallbackText,
            stripMarkdownFormattingOptions(options),
          );
        }
      }
    }

    logger.warn("[Bot] Markdown parse failed, retrying assistant message in raw mode", error);
    return await api.sendMessage(chatId, fallbackText, stripMarkdownFormattingOptions(options));
  }
}

export async function editMessageWithMarkdownFallback({
  api,
  chatId,
  messageId,
  text,
  rawFallbackText,
  options,
  parseMode,
}: EditMessageWithMarkdownFallbackParams): Promise<
  Awaited<ReturnType<EditMessageApi["editMessageText"]>>
> {
  if (!parseMode) {
    return await api.editMessageText(chatId, messageId, text, options);
  }

  const markdownOptions: TelegramEditMessageOptions = {
    ...(options || {}),
    parse_mode: parseMode,
  };

  const fallbackText =
    rawFallbackText ??
    (parseMode === "MarkdownV2"
      ? unescapeTelegramMarkdownV2(text)
      : parseMode === "HTML"
        ? htmlToPlainText(text)
        : text);

  try {
    return await api.editMessageText(chatId, messageId, text, markdownOptions);
  } catch (error) {
    if (isTelegramMessageTooLongError(error)) {
      logger.warn(
        "[Bot] Markdown edit exceeds Telegram length limit, editing in raw mode",
        error,
      );
      return await api.editMessageText(
        chatId,
        messageId,
        fallbackText,
        stripMarkdownFormattingOptions(options),
      );
    }

    if (!isTelegramMarkdownParseError(error)) {
      throw error;
    }

    if (parseMode === "MarkdownV2") {
      const escapedText = escapeTelegramMarkdownV2(text);
      if (escapedText !== text) {
        logger.warn(
          "[Bot] Markdown parse failed, retrying edited message with escaped MarkdownV2",
          error,
        );

        try {
          return await api.editMessageText(chatId, messageId, escapedText, markdownOptions);
        } catch (escapedError) {
          if (!isTelegramMarkdownParseError(escapedError)) {
            throw escapedError;
          }

          logger.warn(
            "[Bot] Escaped Markdown parse failed, retrying edited message in raw mode",
            escapedError,
          );
          return await api.editMessageText(
            chatId,
            messageId,
            fallbackText,
            stripMarkdownFormattingOptions(options),
          );
        }
      }
    }

    logger.warn("[Bot] Markdown parse failed, retrying edited message in raw mode", error);
    return await api.editMessageText(
      chatId,
      messageId,
      fallbackText,
      stripMarkdownFormattingOptions(options),
    );
  }
}
