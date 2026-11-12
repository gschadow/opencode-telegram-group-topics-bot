import { parseTelegramBlocks } from "../../telegram/render/block-parser.js";
import { normalizeMarkdownForTelegramRendering } from "../../telegram/render/markdown-normalizer.js";
import { layoutTable } from "../../telegram/render/table-layout.js";
import type { InlineNode, TelegramBlock } from "../../telegram/render/types.js";
import { config } from "../../config.js";

/**
 * Telegram HTML is far more forgiving than MarkdownV2: text only has to be
 * HTML-escaped, and the tags are a small fixed set. We therefore parse the
 * model's markdown ourselves (tolerantly, via the shared block parser) and emit
 * plain HTML instead of bleeding MarkdownV2's escaping rules into the chat.
 */
export function escapeTelegramHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeHtmlAttribute(text: string): string {
  return escapeTelegramHtml(text).replace(/"/g, "&quot;");
}

function renderInlineNodes(nodes: InlineNode[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
          return escapeTelegramHtml(node.text);
        case "bold":
          return `<b>${renderInlineNodes(node.children)}</b>`;
        case "italic":
          return `<i>${renderInlineNodes(node.children)}</i>`;
        case "strike":
          return `<s>${renderInlineNodes(node.children)}</s>`;
        case "underline":
          return `<u>${renderInlineNodes(node.children)}</u>`;
        case "spoiler":
          return `<tg-spoiler>${renderInlineNodes(node.children)}</tg-spoiler>`;
        case "code":
          return `<code>${escapeTelegramHtml(node.text)}</code>`;
        case "link":
          return `<a href="${escapeHtmlAttribute(node.url)}">${renderInlineNodes(node.text)}</a>`;
        default:
          return escapeTelegramHtml(String(node));
      }
    })
    .join("");
}

function renderBlock(block: TelegramBlock): string {
  switch (block.type) {
    case "paragraph":
      return renderInlineNodes(block.inlines);
    case "heading":
      return `<b>${renderInlineNodes(block.inlines)}</b>`;
    case "blockquote":
      return `<blockquote>${block.lines.map(renderInlineNodes).join("\n")}</blockquote>`;
    case "list":
      return block.items
        .map((item, index) => `${block.ordered ? `${index + 1}. ` : "• "}${renderInlineNodes(item)}`)
        .join("\n");
    case "code": {
      const language = block.language?.trim();
      const className = language ? ` class="language-${escapeHtmlAttribute(language)}"` : "";
      return `<pre><code${className}>${escapeTelegramHtml(block.text.trimEnd())}</code></pre>`;
    }
    case "table": {
      if (block.rows.length === 0) {
        return "";
      }
      // `<pre>` blocks do not scroll horizontally in Telegram, so a table only
      // works inline if it fits the width; otherwise the final message sends
      // the table as an image and the stream shows this placeholder.
      const layout = layoutTable(block.rows, { maxWidth: config.tables.fitWidth });
      if (!layout.fits) {
        return "<i>📊 table — rendered as an image in the final answer</i>";
      }
      return `<pre>${escapeTelegramHtml(layout.lines.join("\n"))}</pre>`;
    }
    case "rule":
      return "———";
    case "plain":
      return escapeTelegramHtml(block.text);
  }
}

export function convertToTelegramHtml(markdown: string): string {
  if (!markdown.trim()) {
    return "";
  }

  let blocks: TelegramBlock[];
  try {
    blocks = parseTelegramBlocks(normalizeMarkdownForTelegramRendering(markdown));
  } catch {
    // Never let a parser hiccup drop streamed content: fall back to escaped text.
    return escapeTelegramHtml(markdown);
  }

  if (blocks.length === 0) {
    return "";
  }

  return blocks
    .map(renderBlock)
    .filter((part) => part.trim().length > 0)
    .join("\n\n");
}

/**
 * Renders one thinking phase as a Telegram blockquote.
 *
 * Telegram keeps the collapsed/expanded state of `expandable` blockquotes only
 * in the client's local rendering of a message version: there is no entity
 * field for it, no API to set it and no update when the user taps. Every
 * `editMessageText` therefore re-renders the bubble and collapses the quote
 * again — and because the collapsed form is a few lines while the expanded one
 * can cover several screens, that collapse also yanks the chat view up.
 *
 * So: text that is still being streamed must NOT be `expandable` (pass
 * `expandable: false`), and the expandable form is only for the final, never
 * edited again rendering of a reasoned block (the default).
 */
export function convertThinkingToTelegramHtml(
  text: string,
  options: { expandable?: boolean } = {},
): string {
  const content = escapeTelegramHtml(text.trim());
  if (!content) {
    return "";
  }

  const attribute = options.expandable === false ? "" : " expandable";
  return `<blockquote${attribute}>${content}</blockquote>`;
}
