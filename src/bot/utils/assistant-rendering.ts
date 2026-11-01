import { config } from "../../config.js";
import { logger } from "../../utils/logger.js";
import { chunkTelegramRenderedBlocks } from "../../telegram/render/chunker.js";
import { renderTelegramMessage } from "../../telegram/render/pipeline.js";
import type {
  TableImageRequest,
  TelegramRenderedBlock,
  TelegramRenderedPart,
} from "../../telegram/render/types.js";

export function createPlainRenderedBlock(text: string): TelegramRenderedBlock {
  return {
    blockType: "plain",
    mode: "plain",
    text,
    fallbackText: text,
    source: "plain",
  };
}

export function createPlainRenderedParts(
  text: string,
  maxPartLength: number,
): TelegramRenderedPart[] {
  return chunkTelegramRenderedBlocks([createPlainRenderedBlock(text)], { maxPartLength });
}

function useAssistantEntitiesFormat(): boolean {
  return config.bot.messageFormatMode === "markdown";
}

export interface AssistantFinalRender {
  parts: TelegramRenderedPart[];
  /** Tables that were rewritten into placeholder lines and must go out as images. */
  images: TableImageRequest[];
}

export function renderAssistantFinalPartsSafe(
  text: string,
  maxPartLength = 4096,
): AssistantFinalRender {
  if (!text) {
    return { parts: [], images: [] };
  }

  if (!useAssistantEntitiesFormat()) {
    return { parts: createPlainRenderedParts(text, maxPartLength), images: [] };
  }

  try {
    const { parts, images } = renderTelegramMessage(text, {
      maxPartLength,
      tableMaxWidth: config.tables.fitWidth,
      tableImages: config.tables.imageEnabled,
    });
    return { parts, images };
  } catch (error) {
    logger.warn("[AssistantRender] Part rendering failed, falling back to plain text parts", error);
    return { parts: createPlainRenderedParts(text, maxPartLength), images: [] };
  }
}
