interface NormalizeMarkdownOptions {
  preserveBlockMarkup: boolean;
}

function isCodeFenceLine(line: string): boolean {
  return line.trimStart().startsWith("```");
}

function isHorizontalRuleLine(line: string): boolean {
  const normalized = line.trim();
  if (!normalized) {
    return false;
  }

  return /^([-*_])(?:\s*\1){2,}$/.test(normalized);
}

function isHeadingLine(line: string): boolean {
  return /^\s{0,3}#{1,6}\s*\S/.test(line);
}

function normalizeHeadingLine(line: string): string {
  // Models routinely emit "###Heading" without the space; CommonMark rejects it
  // and the hashes then reach the reader as literal text.
  const match = line.match(/^\s{0,3}(#{1,6})\s*(.+?)\s*$/);
  if (!match) {
    return line;
  }

  return `**${match[2]}**`;
}

function normalizeChecklistLine(line: string): string | null {
  const match = line.match(/^(\s*)(?:[-+*]|\d+\.)\s+\[( |x|X)\]\s+(.*)$/);
  if (!match) {
    return null;
  }

  const marker = match[2].toLowerCase() === "x" ? "✅" : "🔲";
  return `${match[1]}${marker} ${match[3]}`;
}

function splitTableRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) {
    row = row.slice(1);
  }
  if (row.endsWith("|")) {
    row = row.slice(0, -1);
  }
  return row.split("|").map((cell) => cell.trim());
}

function isTableSeparatorRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("-") || !/^[\s|:-]+$/.test(trimmed)) {
    return false;
  }
  return splitTableRow(trimmed).every((cell) => /^:?-+:?$/.test(cell.replace(/\s/g, "")));
}

/**
 * Models regularly get the separator row wrong: ten header cells but eight
 * `|---|` cells, or a body row with one cell too many. GFM then refuses to see
 * a table at all and the whole grid degrades to a paragraph of raw pipes with
 * proportional text, i.e. unreadable. Pad/trim the columns to the header so the
 * table survives.
 */
function repairTableRows(lines: string[]): string[] {
  const output: string[] = [];
  let inCodeFence = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const next = lines[index + 1];

    if (isCodeFenceLine(line)) {
      inCodeFence = !inCodeFence;
      output.push(line);
      continue;
    }

    if (
      inCodeFence ||
      !line.includes("|") ||
      line.includes("\\|") ||
      !next ||
      !next.includes("|") ||
      !isTableSeparatorRow(next)
    ) {
      output.push(line);
      continue;
    }

    const header = splitTableRow(line);
    const columnCount = Math.max(1, header.length);
    const separator = splitTableRow(next);

    const bodyRows: string[][] = [];
    let cursor = index + 2;
    while (cursor < lines.length) {
      const row = lines[cursor];
      if (!row.trim() || !row.includes("|") || isCodeFenceLine(row)) {
        break;
      }
      bodyRows.push(splitTableRow(row));
      cursor += 1;
    }

    const needsRepair =
      separator.length !== columnCount ||
      bodyRows.some((cells) => cells.length !== columnCount);

    if (!needsRepair) {
      output.push(line, next);
      for (let offset = 0; offset < bodyRows.length; offset += 1) {
        output.push(lines[index + 2 + offset]);
      }
      index = cursor - 1;
      continue;
    }

    const repairCells = (cells: string[]): string[] =>
      Array.from({ length: columnCount }, (_, column) => cells[column] ?? "");

    output.push(`| ${header.join(" | ")} |`);
    output.push(
      `| ${Array.from({ length: columnCount }, (_, column) => {
        const marker = separator[column] ?? separator[separator.length - 1] ?? "---";
        const normalized = marker.replace(/\s/g, "");
        return /^:?-+:?$/.test(normalized) ? normalized : "---";
      }).join(" | ")} |`,
    );
    for (const cells of bodyRows) {
      output.push(`| ${repairCells(cells).join(" | ")} |`);
    }
    index = cursor - 1;
  }

  return output;
}

function normalizeMarkdown(text: string, options: NormalizeMarkdownOptions): string {
  const lines = repairTableRows(text.split("\n"));
  const output: string[] = [];
  let inCodeFence = false;
  let inQuote = false;

  for (const line of lines) {
    if (isCodeFenceLine(line)) {
      inCodeFence = !inCodeFence;
      inQuote = false;
      output.push(line);
      continue;
    }

    if (inCodeFence) {
      output.push(line);
      continue;
    }

    if (!line.trim()) {
      inQuote = false;
      output.push(line);
      continue;
    }

    if (isHeadingLine(line)) {
      output.push(options.preserveBlockMarkup ? line : normalizeHeadingLine(line));
      inQuote = false;
      continue;
    }

    if (isHorizontalRuleLine(line)) {
      output.push(options.preserveBlockMarkup ? line : "──────────");
      inQuote = false;
      continue;
    }

    const trimmedLeft = line.trimStart();
    if (trimmedLeft.startsWith(">")) {
      inQuote = true;
      const quoteContent = trimmedLeft.replace(/^>\s?/, "");
      const normalizedChecklistInQuote = normalizeChecklistLine(quoteContent);
      output.push(
        normalizedChecklistInQuote && !options.preserveBlockMarkup
          ? `> ${normalizedChecklistInQuote.trimStart()}`
          : `> ${quoteContent.trimStart()}`,
      );
      continue;
    }

    const normalizedChecklist = normalizeChecklistLine(line);
    if (normalizedChecklist) {
      if (options.preserveBlockMarkup) {
        output.push(inQuote ? `> ${trimmedLeft}` : line);
      } else {
        output.push(inQuote ? `> ${normalizedChecklist.trimStart()}` : normalizedChecklist);
      }
      continue;
    }

    if (inQuote) {
      output.push(`> ${trimmedLeft}`);
      continue;
    }

    output.push(line);
  }

  return output.join("\n");
}

export function normalizeMarkdownForTelegramRendering(text: string): string {
  return normalizeMarkdown(text, { preserveBlockMarkup: false });
}

export function normalizeMarkdownForTelegramBlockParsing(text: string): string {
  return normalizeMarkdown(text, { preserveBlockMarkup: true });
}
