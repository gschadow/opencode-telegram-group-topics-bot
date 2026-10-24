/**
 * How much of the model's reasoning is kept visible. Reasoning streams can grow
 * to tens of thousands of characters; showing all of it floods the chat (and
 * Telegram caps a message at 4096). A rolling tail window keeps the live
 * "what is it thinking right now" view without the scrollback cost.
 */
export const DEFAULT_THINKING_MAX_CHARS = 1200;

export const THINKING_TRUNCATED_MARKER = "💭 …";

function normalizeLine(text: string | null | undefined): string {
  return (text ?? "").trim();
}

function tailOf(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (maxChars <= 0 || text.length <= maxChars) {
    return { text, truncated: false };
  }

  const tail = text.slice(text.length - maxChars);
  // Start on a line boundary so the window never begins mid-word.
  const firstNewline = tail.indexOf("\n");
  const aligned = firstNewline >= 0 ? tail.slice(firstNewline + 1) : tail;
  return { text: aligned.trim(), truncated: true };
}

function formatAsBlockquote(text: string): string {
  if (!text) return "";
  return text
    .split("\n")
    .map((line) => (line.trim() ? `💭 ${line}` : line))
    .join("\n");
}

export function buildThinkingMessage(
  thinkingText: string | null | undefined,
  updates: string[],
  maxChars: number = DEFAULT_THINKING_MAX_CHARS,
): string {
  const thinkingLine = normalizeLine(thinkingText);
  const normalizedUpdates = updates
    .map((update) => normalizeLine(update))
    .filter((update) => update.length > 0 && update !== thinkingLine);

  let block = "";
  if (thinkingLine) {
    const window = tailOf(thinkingLine, maxChars);
    block = window.truncated
      ? [THINKING_TRUNCATED_MARKER, formatAsBlockquote(window.text)].filter(Boolean).join("\n")
      : formatAsBlockquote(window.text);
  }

  const joined = [block, ...normalizedUpdates].filter(Boolean).join("\n\n").trim();

  return joined;
}

export function hasOnlyThinkingLine(
  thinkingText: string | null | undefined,
  updates: string[],
): boolean {
  return normalizeLine(thinkingText).length > 0 && updates.length === 0;
}
