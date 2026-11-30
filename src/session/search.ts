import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";

import { opencodeClient } from "../opencode/client.js";
import { logger } from "../utils/logger.js";
import { loadFirstSessionHistoryItems, loadSessionHistoryItems } from "./history.js";

const execFileAsync = promisify(execFile);

export type SessionMatchSource = "title" | "messages";

export interface SessionSearchHit {
  id: string;
  title: string;
  directory: string;
  /** Last update (or creation) time, ms since epoch. */
  updated: number;
  matchedIn: SessionMatchSource;
  snippet?: string;
}

const TITLE_SEARCH_LIMIT = 25;
const FOLDED_TITLE_SCAN_LIMIT = 300;
const DEEP_SCAN_SESSION_LIMIT = 300;
const DEEP_SCAN_BUDGET_MS = 25_000;
const DEEP_SCAN_CONCURRENCY = 4;
const DEEP_SCAN_FIRST_PAGE = 40;
const DEEP_SCAN_LAST_PAGE = 200;
const SNIPPET_LENGTH = 160;

/**
 * Full-text index over every session (scripts/session-index.py, SQLite FTS5).
 * Querying it takes ~50 ms and covers the whole history, unlike the message
 * scan below which is bounded to the newest 300 sessions. The script indexes
 * text only; privacy levels are applied at query time from Tessera.
 */
const SESSION_INDEX_TIMEOUT_MS = 15_000;

/** Read at call time so a test can point it at a missing script. */
function sessionIndexScript(): string {
  return process.env.SESSION_INDEX_SCRIPT ?? `${homedir()}/opencode-dev/scripts/session-index.py`;
}

function sessionIndexMaxLevel(): string {
  return process.env.SESSION_INDEX_MAX_LEVEL ?? "0";
}

/**
 * Session titles are typed by humans in several languages, so a search for
 * "jurisprudencia" must also find "jurisprudência". Compare on a folded form:
 * lower case with diacritics stripped.
 */
export function foldForSearch(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
}

export function textMatchesQuery(text: string, query: string): boolean {
  return foldForSearch(text).includes(foldForSearch(query));
}

function buildSnippet(text: string, query: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const index = foldForSearch(flat).indexOf(foldForSearch(query));
  const start = Math.max(0, index - 40);
  const end = Math.min(flat.length, start + SNIPPET_LENGTH);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < flat.length ? "…" : "";
  return `${prefix}${flat.slice(start, end)}${suffix}`;
}

interface ListedSession {
  id: string;
  title: string;
  directory: string;
  updated: number;
}

async function listSessions(options: {
  directory?: string;
  search?: string;
  limit: number;
}): Promise<ListedSession[]> {
  const { data, error } = await opencodeClient.session.list({
    directory: options.directory,
    search: options.search,
    limit: options.limit,
    roots: true,
  });

  if (error || !Array.isArray(data)) {
    logger.warn("[SessionSearch] session.list failed:", error);
    return [];
  }

  return data.map((session) => ({
    id: session.id,
    title: session.title,
    directory: session.directory,
    updated: session.time?.updated ?? session.time?.created ?? 0,
  }));
}

/**
 * Server-side title search. `directory` narrows it to one project; omitting it
 * searches every project. This is the fast path: one API call, no message reads.
 *
 * The server compares titles literally, so an unaccented query does not match an
 * accented title ("jurisprudencia" vs "jurisprudência"). When the server finds
 * nothing, fold diacritics and scan the titles of the most recent sessions.
 */
export async function searchSessionTitles(
  query: string,
  directory?: string,
): Promise<SessionSearchHit[]> {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    return [];
  }

  const sessions = await listSessions({
    directory,
    search: trimmed,
    limit: TITLE_SEARCH_LIMIT,
  });

  const hits = new Map<string, SessionSearchHit>();
  for (const session of sessions) {
    hits.set(session.id, { ...session, matchedIn: "title" });
  }

  if (hits.size === 0) {
    const recent = await listSessions({
      directory,
      limit: FOLDED_TITLE_SCAN_LIMIT,
    });

    for (const session of recent) {
      if (textMatchesQuery(session.title, trimmed)) {
        hits.set(session.id, { ...session, matchedIn: "title" });
      }
    }
  }

  return [...hits.values()];
}

/**
 * Deep search: scan the start and the end of the most recent sessions, because
 * the opening prompt and the final answer are where a session's subject lives.
 * Bounded in both session count and wall-clock time so a query on a huge project
 * cannot stall the bot; `truncated` reports that the budget ran out. The session
 * pages are small on purpose: only the first and last few turns are relevant.
 */
/**
 * Query the FTS index. Returns null when the tool is unusable (missing index,
 * python error) so the caller can fall back to the bounded message scan.
 */
async function searchSessionIndex(
  query: string,
  directory?: string,
): Promise<SessionSearchHit[] | null> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      sessionIndexScript(),
      ["search", query, "--json", "-n", "20", "--max-level", sessionIndexMaxLevel()],
      { timeout: SESSION_INDEX_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
    ));
  } catch (error) {
    const failed = error as { stdout?: string; code?: number; message?: string };
    if (failed.code === 1 && failed.stdout) {
      // Exit code 1 means "ran fine, nothing matched".
      stdout = failed.stdout;
    } else {
      logger.warn("[SessionSearch] Index search unavailable, falling back to scan:", failed.message);
      return null;
    }
  }

  try {
    const parsed = JSON.parse(stdout) as {
      sessions?: Array<{
        id: string;
        title?: string;
        directory?: string;
        updated?: number;
        titleMatch?: boolean;
        matches?: Array<{ snippet?: string }>;
      }>;
    };

    const hits: SessionSearchHit[] = (parsed.sessions ?? []).map((hit) => ({
      id: hit.id,
      title: hit.title ?? "",
      directory: hit.directory ?? "",
      updated: hit.updated ?? 0,
      matchedIn: hit.titleMatch ? "title" : "messages",
      snippet: hit.matches?.[0]?.snippet?.replace(/<<|>>/g, "").replace(/\s+/g, " ").trim(),
    }));

    // Same project first: that is the lane the user is usually sitting in.
    return directory
      ? [...hits].sort((a, b) => Number(b.directory === directory) - Number(a.directory === directory))
      : hits;
  } catch (error) {
    logger.warn("[SessionSearch] Index search returned unparsable output:", error);
    return null;
  }
}

export async function deepSearchSessions(
  query: string,
  options: { directory?: string; sessionLimit?: number; budgetMs?: number } = {},
): Promise<{ hits: SessionSearchHit[]; truncated: boolean }> {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    return { hits: [], truncated: false };
  }

  const indexed = await searchSessionIndex(trimmed, options.directory);
  if (indexed !== null) {
    return { hits: indexed, truncated: false };
  }

  const sessionLimit = options.sessionLimit ?? DEEP_SCAN_SESSION_LIMIT;
  const budgetMs = options.budgetMs ?? DEEP_SCAN_BUDGET_MS;
  const deadline = Date.now() + budgetMs;

  const sessions = await listSessions({
    directory: options.directory,
    limit: sessionLimit,
  });

  let truncated = false;
  const hits: SessionSearchHit[] = [];

  const scanSession = async (session: ListedSession): Promise<SessionSearchHit | null> => {
    if (Date.now() > deadline) {
      truncated = true;
      return null;
    }

    const [firstTurns, lastTurns] = await Promise.all([
      loadFirstSessionHistoryItems(session.id, session.directory, DEEP_SCAN_FIRST_PAGE),
      loadSessionHistoryItems(session.id, session.directory, DEEP_SCAN_LAST_PAGE),
    ]);

    // The asc page and the desc page overlap in short sessions; de-duplicate by text.
    const seen = new Set<string>();
    for (const turn of [...firstTurns, ...lastTurns]) {
      if (seen.has(turn.text)) {
        continue;
      }
      seen.add(turn.text);
      if (textMatchesQuery(turn.text, trimmed)) {
        return { ...session, matchedIn: "messages", snippet: buildSnippet(turn.text, trimmed) };
      }
    }

    return null;
  };

  // A small worker pool keeps 300 sessions to a few seconds without flooding the
  // local server with hundreds of parallel message reads.
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(DEEP_SCAN_CONCURRENCY, sessions.length) },
    async () => {
      while (nextIndex < sessions.length) {
        const session = sessions[nextIndex];
        nextIndex += 1;
        const hit = await scanSession(session);
        if (hit) {
          hits.push(hit);
        }
      }
    },
  );

  await Promise.all(workers);

  logger.debug(
    `[SessionSearch] Deep search query="${trimmed}" scanned=${sessions.length} hits=${hits.length} truncated=${truncated}`,
  );

  return { hits, truncated };
}
