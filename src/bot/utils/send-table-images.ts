import { InputFile } from "grammy";
import type { Api } from "grammy";
import { config } from "../../config.js";
import { renderTableImage } from "../../telegram/render/table-image.js";
import { layoutTable } from "../../telegram/render/table-layout.js";
import type { TableImageRequest } from "../../telegram/render/types.js";
import { logger } from "../../utils/logger.js";
import { getThreadSendOptions } from "../scope.js";
import { getTelegramRetryAfterMs } from "./send-with-markdown-fallback.js";

interface SendTableImagesParams {
  api: Api;
  chatId: string | number;
  threadId: number | null;
  images: TableImageRequest[];
  sessionId: string;
  /** Last text part carried the keyboard; images never do. */
  disableNotification?: boolean;
}

const MAX_CAPTION_LENGTH = 200;

function imageCaption(index: number, total: number): string {
  if (total <= 1) {
    return "📊 Table";
  }
  return `📊 Table ${index} of ${total}`;
}

async function sendWithRetry(
  sessionId: string,
  label: string,
  attempt: () => Promise<unknown>,
): Promise<boolean> {
  while (true) {
    try {
      await attempt();
      return true;
    } catch (error) {
      const retryAfterMs = getTelegramRetryAfterMs(error);
      if (!retryAfterMs) {
        logger.warn(`[TableImage] ${label} failed`, error);
        return false;
      }
      logger.info(`[TableImage] Telegram rate limit; retrying ${label} in ${retryAfterMs}ms`, {
        sessionId,
      });
      await new Promise((resolve) => setTimeout(resolve, retryAfterMs + 100));
    }
  }
}

/**
 * Sends the tables that were replaced by placeholder lines as images.
 *
 * Never throws: a failed render or upload falls back to the monospace table so
 * the content is not lost.
 */
export async function sendTableImages({
  api,
  chatId,
  threadId,
  images,
  sessionId,
  disableNotification = false,
}: SendTableImagesParams): Promise<number> {
  if (images.length === 0 || !config.tables.imageEnabled) {
    return 0;
  }

  let sent = 0;

  for (const image of images) {
    const total = images.length;
    const caption = imageCaption(image.index, total).slice(0, MAX_CAPTION_LENGTH);

    const rendered = await renderTableImage(image.rows, {
      chromePath: config.tables.imageChrome || undefined,
      minWidthCss: config.tables.imageMinWidthCss,
      maxWidthCss: config.tables.imageMaxWidthCss,
      timeoutMs: config.tables.imageTimeoutMs,
    });

    if (rendered && rendered.heightCss <= config.tables.imageMaxHeightCss) {
      const ok = await sendWithRetry(sessionId, `image ${image.index}`, () =>
        api.sendPhoto(chatId, new InputFile(rendered.path), {
          caption,
          ...(disableNotification ? { disable_notification: true } : {}),
          ...getThreadSendOptions(threadId),
        }),
      );
      if (ok) {
        sent += 1;
        logger.info("[TableImage] Sent table image", {
          sessionId,
          index: image.index,
          widthCss: rendered.widthCss,
          heightCss: rendered.heightCss,
          cached: rendered.cached,
        });
        continue;
      }
    }

    logger.warn("[TableImage] Falling back to monospace table", {
      sessionId,
      index: image.index,
      reason: rendered ? "too tall" : "render unavailable",
    });

    const fallback = layoutTable(image.rows, { maxWidth: config.tables.fitWidth }).lines.join("\n");
    const ok = await sendWithRetry(sessionId, `text fallback ${image.index}`, () =>
      api.sendMessage(chatId, `${imageCaption(image.index, total)}\n${fallback}`, {
        ...(disableNotification ? { disable_notification: true } : {}),
        ...getThreadSendOptions(threadId),
      }),
    );
    if (ok) {
      sent += 1;
    }
  }

  return sent;
}
