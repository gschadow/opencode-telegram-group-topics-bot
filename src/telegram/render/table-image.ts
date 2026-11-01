import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { logger } from "../../utils/logger.js";

const execFileAsync = promisify(execFile);

/**
 * Renders a table to PNG with headless Chrome so that wide tables stay legible
 * on Telegram, where `<table>` is rejected by the Bot API and `<pre>` does not
 * scroll horizontally.
 *
 * The width is chosen by the minimum-surface-area heuristic: the table is
 * measured at a series of widths and the one with the smallest width x height
 * wins, which is the width where the fewest words wrap.
 */

export interface TableImageOptions {
  /** Chrome / Chromium binary. Defaults to TABLE_IMAGE_CHROME or autodetection. */
  chromePath?: string;
  /** Narrowest candidate width in CSS px. */
  minWidthCss?: number;
  /** Widest candidate width in CSS px. */
  maxWidthCss?: number;
  /** Render scale factor (2 = crisp on retina). */
  deviceScaleFactor?: number;
  /** Per-invocation Chrome timeout. */
  timeoutMs?: number;
  /** Where finished PNGs are cached. */
  cacheDir?: string;
  /** Optional title rendered above the table inside the image. */
  title?: string;
}

export interface TableImageResult {
  path: string;
  widthCss: number;
  heightCss: number;
  pixelWidth: number;
  pixelHeight: number;
  cached: boolean;
}

const DEFAULT_MIN_WIDTH_CSS = 320;
const DEFAULT_MAX_WIDTH_CSS = 1100;
const DEFAULT_SCALE = 2;
const DEFAULT_TIMEOUT_MS = 20_000;
const WIDTH_STEP = 20;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

const CHROME_CANDIDATES = [
  "google-chrome-stable",
  "google-chrome",
  "chromium",
  "chromium-browser",
  "chrome",
];

function resolveChromePath(explicit?: string): string | null {
  const candidate = explicit?.trim() || process.env.TABLE_IMAGE_CHROME?.trim();
  if (candidate) {
    return existsSync(candidate) ? candidate : null;
  }
  for (const name of CHROME_CANDIDATES) {
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
      if (!dir) continue;
      const full = path.join(dir, name);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const NUMERIC_CELL = /^[-+]?[$€£]?\d[\d.,]*\s?%?$/;

function numericColumns(rows: string[][]): boolean[] {
  const columnCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
  return Array.from({ length: columnCount }, (_, column) => {
    let seen = 0;
    for (const row of rows) {
      const cell = (row[column] ?? "").trim();
      if (!cell) continue;
      if (!NUMERIC_CELL.test(cell)) return false;
      seen += 1;
    }
    return seen > 0;
  });
}

function tableHtml(rows: string[][], title?: string): string {
  const [header, ...body] = rows;
  if (!header) return "";
  const numeric = numericColumns(rows);
  const cellClass = (column: number) => (numeric[column] ? ' class="num"' : "");

  const head = `<thead><tr>${header
    .map((cell, column) => `<th${cellClass(column)}>${escapeHtml(cell)}</th>`)
    .join("")}</tr></thead>`;
  const rowsHtml = body
    .map(
      (row) =>
        `<tr>${Array.from({ length: header.length }, (_, column) =>
          `<td${cellClass(column)}>${escapeHtml(row[column] ?? "")}</td>`,
        ).join("")}</tr>`,
    )
    .join("");

  const titleHtml = title ? `<div class="title">${escapeHtml(title)}</div>` : "";
  return `${titleHtml}<table>${head}<tbody>${rowsHtml}</tbody></table>`;
}

const PAGE_STYLE = `
  html, body { margin: 0; padding: 0; background: #ffffff; }
  body { font: 15px/1.35 "Noto Sans", "DejaVu Sans", system-ui, sans-serif; color: #111827; }
  #wrap { padding: 10px 12px; box-sizing: border-box; }
  .title { font-weight: 600; font-size: 15px; margin: 0 0 8px; }
  table { border-collapse: collapse; width: 100%; table-layout: auto; }
  th, td { border: 1px solid #c9ced6; padding: 4px 7px; text-align: left; vertical-align: top; word-break: break-word; }
  th { background: #eef1f4; font-weight: 600; }
  th.num, td.num { text-align: right; white-space: nowrap; }
  tbody tr:nth-child(even) { background: #fafbfc; }
`;

function measurementPage(rows: string[][], widths: number[], title?: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${PAGE_STYLE}</style></head>
<body><div id="wrap" style="width:${widths[0]}px">${tableHtml(rows, title)}</div>
<div id="measure" style="display:none"></div>
<script>
  const wrap = document.getElementById("wrap");
  const widths = ${JSON.stringify(widths)};
  const results = [];
  for (const width of widths) {
    wrap.style.width = width + "px";
    const rect = wrap.getBoundingClientRect();
    results.push([width, Math.ceil(rect.height), Math.ceil(rect.width)]);
  }
  document.getElementById("measure").textContent = JSON.stringify(results);
</script></body></html>`;
}

function screenshotPage(rows: string[][], width: number, title?: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${PAGE_STYLE}</style></head>
<body><div id="wrap" style="width:${width}px">${tableHtml(rows, title)}</div></body></html>`;
}

async function runChrome(chromePath: string, args: string[], timeoutMs: number): Promise<void> {
  await execFileAsync(chromePath, args, {
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 20 * 1024 * 1024,
  });
}

function candidates(minWidth: number, maxWidth: number): number[] {
  const widths: number[] = [];
  for (let width = minWidth; width <= maxWidth; width += WIDTH_STEP) {
    widths.push(width);
  }
  if (widths[widths.length - 1] !== maxWidth) widths.push(maxWidth);
  return widths;
}

// One Chrome at a time: parallel renders would fight over CPU for no benefit.
let renderQueue: Promise<unknown> = Promise.resolve();

async function serialise<T>(task: () => Promise<T>): Promise<T> {
  const run = renderQueue.then(task, task);
  renderQueue = run.catch(() => undefined);
  return run;
}

async function pruneCache(cacheDir: string): Promise<void> {
  try {
    const entries = await readdir(cacheDir);
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.endsWith(".png")) continue;
      const full = path.join(cacheDir, entry);
      const info = await stat(full);
      if (now - info.mtimeMs > CACHE_TTL_MS) {
        await rm(full, { force: true });
      }
    }
  } catch {
    // cache pruning is best effort
  }
}

/**
 * Renders the table and returns the PNG path, or `null` when no usable Chrome
 * is available (callers then fall back to monospace text).
 */
export async function renderTableImage(
  rows: string[][],
  options: TableImageOptions = {},
): Promise<TableImageResult | null> {
  const header = rows[0];
  if (!header || rows.length === 0) {
    return null;
  }

  const chromePath = resolveChromePath(options.chromePath);
  if (!chromePath) {
    logger.warn("[TableImage] No Chrome/Chromium binary found; falling back to text table");
    return null;
  }

  const minWidth = Math.max(200, options.minWidthCss ?? DEFAULT_MIN_WIDTH_CSS);
  const maxWidth = Math.max(minWidth, options.maxWidthCss ?? DEFAULT_MAX_WIDTH_CSS);
  const scale = Math.max(1, options.deviceScaleFactor ?? DEFAULT_SCALE);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cacheDir = options.cacheDir ?? path.join(tmpdir(), "opencode-table-images");

  const workload = JSON.stringify(rows) + JSON.stringify(options.title ?? "");
  const key = createHash("sha256").update(workload).digest("hex").slice(0, 24);
  const cachedPath = path.join(cacheDir, `${key}.png`);

  return serialise(async () => {
    try {
      await mkdir(cacheDir, { recursive: true });
      try {
        const info = await stat(cachedPath);
        if (Date.now() - info.mtimeMs < CACHE_TTL_MS) {
          const [pixelWidth, pixelHeight] = await pngSize(cachedPath);
          return {
            path: cachedPath,
            widthCss: Math.round(pixelWidth / scale),
            heightCss: Math.round(pixelHeight / scale),
            pixelWidth,
            pixelHeight,
            cached: true,
          };
        }
      } catch {
        // not cached yet
      }

      const widths = candidates(minWidth, maxWidth);
      const htmlPath = path.join(cacheDir, `${key}-measure.html`);
      await writeFile(htmlPath, measurementPage(rows, widths, options.title), "utf8");

      const { stdout } = await execFileAsync(
        chromePath,
        [
          "--headless=new",
          "--disable-gpu",
          "--no-sandbox",
          "--hide-scrollbars",
          "--virtual-time-budget=2000",
          "--dump-dom",
          `file://${htmlPath}`,
        ],
        { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 20 * 1024 * 1024 },
      );

      const measured = parseMeasurements(stdout);
      if (measured.length === 0) {
        logger.warn("[TableImage] Chrome produced no measurements; falling back to text table");
        return null;
      }

      // Minimum surface area wins; ties go to the narrower render.
      const best = measured.reduce((winner, entry) =>
        entry.height * entry.width < winner.height * winner.width ? entry : winner,
      );
      const widthCss = best.width;
      const heightCss = best.height;

      const shotHtml = path.join(cacheDir, `${key}-render.html`);
      await writeFile(shotHtml, screenshotPage(rows, widthCss, options.title), "utf8");
      await runChrome(
        chromePath,
        [
          "--headless=new",
          "--disable-gpu",
          "--no-sandbox",
          "--hide-scrollbars",
          `--force-device-scale-factor=${scale}`,
          `--window-size=${widthCss},${heightCss}`,
          "--virtual-time-budget=2000",
          `--screenshot=${cachedPath}`,
          `file://${shotHtml}`,
        ],
        timeoutMs,
      );

      await rm(htmlPath, { force: true });
      await rm(shotHtml, { force: true });

      const [pixelWidth, pixelHeight] = await pngSize(cachedPath);
      void pruneCache(cacheDir);

      return {
        path: cachedPath,
        widthCss,
        heightCss,
        pixelWidth,
        pixelHeight,
        cached: false,
      };
    } catch (error) {
      logger.warn("[TableImage] Rendering failed", error);
      return null;
    }
  });
}

interface Measurement {
  width: number;
  height: number;
}

function parseMeasurements(dom: string): Measurement[] {
  const match = /<div id="measure"[^>]*>([\s\S]*?)<\/div>/.exec(dom);
  if (!match) return [];
  const json = match[1]
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((entry) => {
        if (!Array.isArray(entry)) return null;
        const [width, height] = entry as [unknown, unknown];
        if (typeof width !== "number" || typeof height !== "number") return null;
        return { width: Math.round(width), height: Math.round(height) };
      })
      .filter((entry): entry is Measurement => entry !== null && entry.width > 0 && entry.height > 0);
  } catch {
    return [];
  }
}

/** Reads the pixel dimensions from the PNG IHDR header. */
async function pngSize(filePath: string): Promise<[number, number]> {
  const { open } = await import("node:fs/promises");
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(24);
    await handle.read(buffer, 0, 24, 0);
    return [buffer.readUInt32BE(16), buffer.readUInt32BE(20)];
  } finally {
    await handle.close();
  }
}
