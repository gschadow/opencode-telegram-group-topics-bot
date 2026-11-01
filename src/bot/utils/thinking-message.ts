function normalizeLine(text: string | null | undefined): string {
  return (text ?? "").trim();
}

/**
 * Returns the reasoning text as-is. Presentation is the renderer's job: the live
 * stream wraps it in an expandable Telegram blockquote (collapsed until tapped),
 * so no per-line markers are needed and nothing has to be truncated.
 */
export function buildThinkingMessage(
  thinkingText: string | null | undefined,
  updates: string[],
): string {
  const thinkingLine = normalizeLine(thinkingText);
  const normalizedUpdates = updates
    .map((update) => normalizeLine(update))
    .filter((update) => update.length > 0 && update !== thinkingLine);

  return [thinkingLine, ...normalizedUpdates].filter(Boolean).join("\n\n").trim();
}

export function hasOnlyThinkingLine(
  thinkingText: string | null | undefined,
  updates: string[],
): boolean {
  return normalizeLine(thinkingText).length > 0 && updates.length === 0;
}
