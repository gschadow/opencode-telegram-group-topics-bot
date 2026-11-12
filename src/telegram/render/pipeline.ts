import { parseTelegramBlocks } from "./block-parser.js";
import { normalizeMarkdownForTelegramRendering } from "./markdown-normalizer.js";
import { renderTelegramBlockWithFallback } from "./block-fallback.js";
import { chunkTelegramRenderedBlocks, type TelegramChunkerOptions } from "./chunker.js";
import { DEFAULT_TABLE_FIT_WIDTH, layoutTable } from "./table-layout.js";
import type { TableImageRequest, TelegramRenderedBlock, TelegramRenderedPart } from "./types.js";

export interface TelegramMessageRenderOptions extends TelegramChunkerOptions {
  /** Character budget for an inline monospace table. */
  tableMaxWidth?: number;
  /** When true, tables that cannot be wrapped inline become image requests. */
  tableImages?: boolean;
  /** Placeholder copy for an image table; `{index}` is replaced. */
  tableImagePlaceholder?: (index: number) => string;
}

export interface TelegramMessageRender {
  parts: TelegramRenderedPart[];
  images: TableImageRequest[];
}

const defaultTableImagePlaceholder = (index: number): string =>
  `📊 Table ${index} — rendered as an image below`;

export function renderTelegramBlocks(markdown: string): TelegramRenderedBlock[] {
  return parseTelegramBlocks(normalizeMarkdownForTelegramRendering(markdown)).map((block) =>
    renderTelegramBlockWithFallback(block),
  );
}

export function renderTelegramParts(
  markdown: string,
  options?: TelegramChunkerOptions,
): TelegramRenderedPart[] {
  return chunkTelegramRenderedBlocks(renderTelegramBlocks(markdown), options);
}

/**
 * Renders a full assistant message. Tables that fit the monospace width stay
 * inline as `<pre>`; the rest become image requests plus a placeholder line,
 * because Telegram offers no horizontally scrollable table.
 */
export function renderTelegramMessage(
  markdown: string,
  options: TelegramMessageRenderOptions = {},
): TelegramMessageRender {
  const tableMaxWidth = options.tableMaxWidth ?? DEFAULT_TABLE_FIT_WIDTH;
  const placeholder = options.tableImagePlaceholder ?? defaultTableImagePlaceholder;
  const images: TableImageRequest[] = [];
  const renderedBlocks: TelegramRenderedBlock[] = [];

  for (const block of parseTelegramBlocks(normalizeMarkdownForTelegramRendering(markdown))) {
    if (block.type === "table" && options.tableImages !== false) {
      const layout = layoutTable(block.rows, { maxWidth: tableMaxWidth });
      if (!layout.fits) {
        const index = images.length + 1;
        images.push({ index, rows: block.rows });
        renderedBlocks.push(
          renderTelegramBlockWithFallback({ type: "plain", text: placeholder(index) }),
        );
        continue;
      }
    }
    renderedBlocks.push(renderTelegramBlockWithFallback(block, { tableMaxWidth }));
  }

  return { parts: chunkTelegramRenderedBlocks(renderedBlocks, options), images };
}
