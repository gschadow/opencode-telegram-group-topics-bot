import type { TelegramBlock } from "./types.js";

/**
 * Width-aware monospace table layout for Telegram.
 *
 * Telegram cannot render a real table: the Bot API rejects `<table>` outright
 * ("Unsupported start tag"), and a `<pre>` block does NOT scroll horizontally
 * in the official clients -- it re-wraps long lines, which destroys any grid
 * wider than the screen. So the only inline table that works is one that fits
 * the available character width, with cell text wrapped *inside* its column.
 *
 * This module picks the column widths that minimise the rendered area
 * (width x height, in character cells) for a given width cap -- the same
 * "minimum surface area" heuristic used for HTML tables on narrow screens.
 */

/** Separator between two cells, in characters. */
export const CELL_SEPARATOR = " | ";
/** Minimum usable column width (fits at least "abc" or a wrapped digit). */
export const MIN_COLUMN_WIDTH = 4;
/**
 * A column never gets narrower than its longest token, so words are wrapped but
 * never broken mid-word ("Acetylsali\ncylic" is unreadable). Tokens longer than
 * this (URLs, hashes) are the exception: they may break rather than widen the
 * whole table.
 */
export const MAX_TOKEN_WIDTH = 24;
/**
 * Default character budget for a Telegram monospace line.
 *
 * Measured on the phone in landscape (2026-11-01): exactly 88 monospace
 * characters fit before the line wraps; 89 wraps. Portrait fits roughly half
 * that, but a `<pre>` block re-wraps at the screen edge instead of scrolling,
 * so the trade-off is: keep the table inside the landscape width and the user
 * rotates the phone, and only fall back to an image beyond that.
 */
export const DEFAULT_TABLE_FIT_WIDTH = 88;

export interface TableLayoutOptions {
  /** Maximum line width in character cells. */
  maxWidth?: number;
}

export interface TableLayout {
  /** Width of the widest rendered line, in character cells. */
  width: number;
  /** Rendered table, row per entry, including the header divider. */
  lines: string[];
  /** Column widths chosen by the area minimisation. */
  columnWidths: number[];
  /** True when `width` is within `maxWidth` (i.e. safe to send as `<pre>`). */
  fits: boolean;
}

const WIDE_RANGES: Array<[number, number]> = [
  [0x1100, 0x115f],
  [0x2e80, 0xa4cf],
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f],
  [0x1f900, 0x1f9ff],
  [0x1f680, 0x1f6ff],
  [0x2600, 0x27bf],
  [0x1f1e6, 0x1f1ff],
  [0x20000, 0x3fffd],
];

function codePointWidth(codePoint: number): number {
  if (codePoint === 0x200d || (codePoint >= 0x0300 && codePoint <= 0x036f)) {
    return 0;
  }
  for (const [start, end] of WIDE_RANGES) {
    if (codePoint >= start && codePoint <= end) {
      return 2;
    }
  }
  return 1;
}

/** Rendered width of a string in monospace character cells (emoji/CJK count as 2). */
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    width += codePointWidth(char.codePointAt(0) ?? 0);
  }
  return width;
}

function splitByWidth(text: string, width: number): [string, string] {
  let taken = "";
  let used = 0;
  let index = 0;
  for (const char of text) {
    const charWidth = codePointWidth(char.codePointAt(0) ?? 0);
    if (used + charWidth > width) {
      break;
    }
    taken += char;
    used += charWidth;
    index += char.length;
  }
  return [taken, text.slice(index)];
}

export interface CellWrap {
  lines: string[];
  /** Number of tokens that had to be split mid-word (ugly, so penalised). */
  breaks: number;
}

/** Greedy word wrap that also hard-breaks tokens longer than the column. */
export function wrapCellText(text: string, width: number): string[] {
  return wrapCell(text, width).lines;
}

function wrapCell(text: string, width: number): CellWrap {
  const normalized = text.replace(/\s+/g, " ").trim();
  const limit = Math.max(1, width);
  if (!normalized) {
    return { lines: [""], breaks: 0 };
  }

  const lines: string[] = [];
  let current = "";
  let breaks = 0;

  for (const word of normalized.split(" ")) {
    const candidate = current ? `${current} ${word}` : word;
    if (displayWidth(candidate) <= limit) {
      current = candidate;
      continue;
    }

    if (current) {
      lines.push(current);
      current = "";
    }

    let rest = word;
    let split = false;
    while (displayWidth(rest) > limit) {
      const [chunk, remainder] = splitByWidth(rest, limit);
      if (!chunk) {
        break;
      }
      lines.push(chunk);
      rest = remainder;
      split = true;
    }
    if (split) {
      breaks += 1;
    }
    current = rest;
  }

  if (current) {
    lines.push(current);
  }

  return { lines: lines.length > 0 ? lines : [""], breaks };
}

function padCell(text: string, width: number, align: "left" | "right"): string {
  const padding = Math.max(0, width - displayWidth(text));
  return align === "right" ? " ".repeat(padding) + text : text + " ".repeat(padding);
}

const NUMERIC_CELL = /^[-+]?[$€£]?\d[\d.,]*\s?%?$/;
const URL_CELL = /^https?:\/\//i;

function isNumericColumn(rows: string[][], column: number): boolean {
  let seen = 0;
  for (const row of rows) {
    const cell = (row[column] ?? "").trim();
    if (!cell) {
      continue;
    }
    if (URL_CELL.test(cell) || !NUMERIC_CELL.test(cell)) {
      return false;
    }
    seen += 1;
  }
  return seen > 0;
}

function normalizeRows(rows: string[][]): { rows: string[][]; columnCount: number } {
  const columnCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
  return {
    rows: rows.map((row) =>
      Array.from({ length: columnCount }, (_, index) => (row[index] ?? "").replace(/\s+/g, " ").trim()),
    ),
    columnCount,
  };
}

function longestToken(text: string): number {
  return text.split(" ").reduce((max, word) => Math.max(max, displayWidth(word)), 0);
}

/** Column floor: the longest single token, so wrapping only happens between words. */
function minimumWidths(rows: string[][]): number[] {
  const columnCount = rows[0]?.length ?? 0;
  return Array.from({ length: columnCount }, (_, column) => {
    const longest = rows.reduce((max, row) => Math.max(max, longestToken(row[column] ?? "")), 0);
    return Math.min(MAX_TOKEN_WIDTH, Math.max(MIN_COLUMN_WIDTH, longest));
  });
}

function naturalWidths(rows: string[][]): number[] {
  const columnCount = rows[0]?.length ?? 0;
  return Array.from({ length: columnCount }, (_, column) =>
    rows.reduce((max, row) => Math.max(max, displayWidth(row[column] ?? "")), 0),
  );
}

/**
 * Shrink the widest columns until they fit the budget: the tallest column is
 * always the one that decides the row height, so shrinking it first is what
 * keeps the total height (and therefore the area) down.
 */
function allocateWidths(natural: number[], budget: number, minima: number[]): number[] {
  const widths = natural.map((width, index) => Math.max(minima[index] ?? MIN_COLUMN_WIDTH, Math.ceil(width)));
  let total = widths.reduce((sum, width) => sum + width, 0);

  while (total > budget) {
    let widest = -1;
    for (let index = 0; index < widths.length; index += 1) {
      if (widths[index] <= (minima[index] ?? MIN_COLUMN_WIDTH)) {
        continue;
      }
      if (widest === -1 || widths[index] > widths[widest]) {
        widest = index;
      }
    }
    if (widest === -1) {
      break;
    }
    widths[widest] -= 1;
    total -= 1;
  }

  return widths;
}

interface TableMeasure {
  height: number;
  /** Mid-word splits across all cells; each one is penalised in the score. */
  breaks: number;
}

function measureTable(rows: string[][], widths: number[]): TableMeasure {
  let height = 0;
  let breaks = 0;
  for (const row of rows) {
    let rowLines = 1;
    for (let column = 0; column < widths.length; column += 1) {
      const cell = wrapCell(row[column] ?? "", widths[column]);
      breaks += cell.breaks;
      rowLines = Math.max(rowLines, cell.lines.length);
    }
    height += rowLines;
  }
  return { height, breaks };
}

/**
 * Area plus a penalty for hard token breaks: "ASP-\n100" is technically one
 * line shorter but unreadable, so it must not win the area comparison.
 */
function scoreLayout(rows: string[][], widths: number[], columnCount: number): number {
  const { height, breaks } = measureTable(rows, widths);
  const width = totalWidth(widths, columnCount);
  return width * height + breaks * width;
}

function totalWidth(widths: number[], columnCount: number): number {
  return widths.reduce((sum, width) => sum + width, 0) + CELL_SEPARATOR.length * (columnCount - 1);
}

/**
 * Move single characters between columns as long as it reduces the height.
 * The proportional split above is only a starting point; the height is a
 * stepwise function of the column widths, so a small local search pays off.
 */
function refineWidths(rows: string[][], widths: number[], minima: number[]): number[] {
  let best = [...widths];
  let bestScore = scoreLayout(rows, best, best.length);

  for (let pass = 0; pass < 3; pass += 1) {
    let improved = false;
    for (let from = 0; from < best.length; from += 1) {
      if (best[from] <= (minima[from] ?? MIN_COLUMN_WIDTH)) {
        continue;
      }
      for (let to = 0; to < best.length; to += 1) {
        if (from === to) {
          continue;
        }
        const candidate = [...best];
        candidate[from] -= 1;
        candidate[to] += 1;
        const score = scoreLayout(rows, candidate, candidate.length);
        if (score < bestScore) {
          best = candidate;
          bestScore = score;
          improved = true;
        }
      }
    }
    if (!improved) {
      break;
    }
  }

  return best;
}

function renderLines(
  rows: string[][],
  widths: number[],
  numeric: boolean[],
): string[] {
  const lines: string[] = [];
  rows.forEach((row, rowIndex) => {
    const cells = row.map((cell, column) =>
      wrapCellText(cell, widths[column] ?? MIN_COLUMN_WIDTH),
    );
    const rowHeight = cells.reduce((max, cell) => Math.max(max, cell.length), 1);
    const separator = " " + "|" + " ";

    for (let line = 0; line < rowHeight; line += 1) {
      // Trailing padding is invisible but still counts towards the width the
      // client wraps at, so drop it.
      lines.push(
        cells
          .map((cell, column) =>
            padCell(cell[line] ?? "", widths[column], numeric[column] ? "right" : "left"),
          )
          .join(separator)
          .trimEnd(),
      );
    }

    if (rowIndex === 0 && rows.length > 1) {
      lines.push(widths.map((width) => "-".repeat(width)).join("-+-"));
    }
  });
  return lines;
}

/**
 * Lay a table out as monospace text, minimising the rendered area inside the
 * given width cap. Callers check `fits` to decide between an inline `<pre>`
 * table and a rendered image.
 */
export function layoutTable(rows: string[][], options: TableLayoutOptions = {}): TableLayout {
  const maxWidth = Math.max(MIN_COLUMN_WIDTH * 2 + 1, options.maxWidth ?? DEFAULT_TABLE_FIT_WIDTH);
  const { rows: normalized, columnCount } = normalizeRows(rows);

  if (columnCount === 0 || normalized.length === 0) {
    return { width: 0, lines: [], columnWidths: [], fits: true };
  }

  const natural = naturalWidths(normalized);
  const minima = minimumWidths(normalized);
  const separatorBudget = CELL_SEPARATOR.length * (columnCount - 1);
  const minTotal = minima.reduce((sum, width) => sum + width, 0) + separatorBudget;
  // The header row is text by definition, so it never decides numeric alignment.
  const bodyRows = normalized.slice(1);
  const numeric = Array.from({ length: columnCount }, (_, column) =>
    isNumericColumn(bodyRows, column),
  );

  const naturalWidthsCandidate = natural.map((width, index) =>
    Math.max(minima[index] ?? MIN_COLUMN_WIDTH, width),
  );
  const naturalTotal = totalWidth(naturalWidthsCandidate, columnCount);

  // Only layouts inside the width cap are eligible: a wide table is not
  // "better" just because it happens to have the smallest area, it would be
  // re-wrapped (i.e. destroyed) by Telegram's `<pre>` rendering.
  let bestWidths = naturalWidthsCandidate;
  let bestTotal = naturalTotal;
  let bestScore = scoreLayout(normalized, naturalWidthsCandidate, columnCount);
  let haveFeasible = naturalTotal <= maxWidth;

  if (!haveFeasible && maxWidth >= minTotal) {
    const seed = refineWidths(
      normalized,
      allocateWidths(natural, maxWidth - separatorBudget, minima),
      minima,
    );
    bestWidths = seed;
    bestTotal = totalWidth(seed, columnCount);
    bestScore = scoreLayout(normalized, seed, columnCount);
    haveFeasible = bestTotal <= maxWidth;
  }

  for (let budget = minTotal; budget <= maxWidth; budget += 1) {
    const cellBudget = budget - separatorBudget;
    if (cellBudget < minTotal - separatorBudget) {
      continue;
    }
    const allocated = allocateWidths(natural, cellBudget, minima);
    const refined = refineWidths(normalized, allocated, minima);
    const width = totalWidth(refined, columnCount);
    if (width > maxWidth) {
      continue;
    }
    const score = scoreLayout(normalized, refined, columnCount);

    // Strictly better score wins; on a tie the narrower table wins because it
    // needs less horizontal room on a phone.
    if (!haveFeasible || score < bestScore || (score === bestScore && width < bestTotal)) {
      bestWidths = refined;
      bestTotal = width;
      bestScore = score;
      haveFeasible = true;
    }
  }

  const lines = renderLines(normalized, bestWidths, numeric);
  const width = lines.reduce((max, line) => Math.max(max, displayWidth(line)), 0);

  return {
    width,
    lines,
    columnWidths: bestWidths,
    fits: width <= maxWidth,
  };
}

/** True when this block is a table that must be sent as an image. */
export function tableNeedsImage(block: TelegramBlock, maxWidth: number): boolean {
  if (block.type !== "table") {
    return false;
  }
  return !layoutTable(block.rows, { maxWidth }).fits;
}
