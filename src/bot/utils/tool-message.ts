import { logger } from "../../utils/logger.js";
import { escapeTelegramHtml } from "./markdown-to-telegram-html.js";
import { formatToolInfo } from "../../summary/formatter.js";
import type { ToolInfo } from "../../summary/aggregator.js";

/**
 * Tool calls are rendered like the thinking: a one-line status header plus
 * expandable blockquotes for the arguments and the result. The message keeps a
 * constant, small height no matter how big the payload is, and the tool output
 * (which Telegram never showed before) becomes readable on demand.
 */

const DEFAULT_MAX_BLOCK_CHARS = 900;

export interface ToolMessageOptions {
  projectWorktree?: string;
  maxBlockChars?: number;
}

export interface ToolMessageHtml {
  /** One plain-text line, used for bookkeeping and raw fallbacks. */
  plain: string;
  /** Telegram HTML for the stream. */
  html: string;
}

function truncateBlock(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }

  const kept = trimmed.slice(0, maxChars).trimEnd();
  return `${kept}\n… (${trimmed.length - maxChars} more characters)`;
}

function blockquote(text: string, maxChars: number): string {
  const body = truncateBlock(text, maxChars);
  if (!body) {
    return "";
  }

  return `<blockquote expandable>${escapeTelegramHtml(body)}</blockquote>`;
}

function formatValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function formatToolArguments(
  input: Record<string, unknown> | undefined,
  maxChars: number,
): string {
  if (!input) {
    return "";
  }

  const entries = Object.entries(input).filter(
    ([, value]) => value !== undefined && value !== null && value !== "",
  );
  if (entries.length === 0) {
    return "";
  }

  return truncateBlock(
    entries.map(([key, value]) => `${key}: ${formatValue(value)}`).join("\n"),
    maxChars,
  );
}

export function formatToolResult(
  state: ToolInfo["state"],
  maxChars: number,
): string {
  if (state.status === "completed") {
    const exitCode = state.metadata?.exit;
    const statusLine = typeof exitCode === "number" ? `exit ${exitCode}` : "";
    const output = state.output?.trim() ?? "";
    return truncateBlock([statusLine, output].filter(Boolean).join("\n") || "(no output)", maxChars);
  }

  if (state.status === "error") {
    return truncateBlock(state.error?.trim() || "(failed)", maxChars);
  }

  return "";
}

/**
 * Builds the stream representation of one tool call. `plain` is what the old
 * single-line rendering used (`✅ shell npm test`), `html` adds the expandable
 * argument/result blocks.
 */
export function formatToolMessageHtml(
  toolInfo: ToolInfo,
  options: ToolMessageOptions = {},
): ToolMessageHtml | null {
  const maxBlockChars = options.maxBlockChars ?? DEFAULT_MAX_BLOCK_CHARS;
  const summary = formatToolInfo(toolInfo, options.projectWorktree);
  if (!summary) {
    return null;
  }

  const status = "status" in toolInfo.state ? toolInfo.state.status : undefined;
  const statusIcon = status === "running" ? "⏳" : status === "error" ? "❌" : "✅";

  const [headerLine, ...restLines] = summary.split("\n");
  const plain = `${statusIcon} ${headerLine}`;

  const blocks: string[] = [];
  const trailing = restLines.join("\n").trim();
  if (trailing) {
    // Multi-line summaries (todo lists, descriptions) become their own block.
    blocks.push(blockquote(trailing, maxBlockChars));
  }

  const args = formatToolArguments(
    "input" in toolInfo.state ? (toolInfo.state.input as Record<string, unknown>) : undefined,
    maxBlockChars,
  );
  if (args) {
    blocks.push(blockquote(args, maxBlockChars));
  }

  const result = formatToolResult(toolInfo.state, maxBlockChars);
  if (result) {
    blocks.push(blockquote(result, maxBlockChars));
  }

  const html = [escapeTelegramHtml(plain), ...blocks.filter(Boolean)].join("\n");
  logger.debug("[ToolMessage] Rendered tool call", {
    tool: toolInfo.tool,
    status,
    plainLength: plain.length,
    htmlLength: html.length,
  });

  return { plain, html };
}
