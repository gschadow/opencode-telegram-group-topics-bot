import { opencodeClient } from "../opencode/client.js";
import { logger } from "../utils/logger.js";
import { loadFirstSessionHistoryItems, loadSessionHistoryItems } from "./history.js";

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
const DEEP_SCAN_SESSION_LIMIT = 25;
const DEEP_SCAN_BUDGET_MS = 15_000;
const SNIPPET_LENGTH = 160;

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

  return sessions
    .filter((session) => textMatchesQuery(session.title, trimmed))
    .map((session) => ({
      ...session,
      matchedIn: "title" as const,
    }));
}

/**
 * Deep search: scan the start and the end of the most recent sessions, because
 * the opening prompt and the final answer are where a session's subject lives.
 * Bounded in both session count and wall-clock time so a query on a huge project
 * cannot stall the bot; `truncated` reports that the budget ran out.
 */
export async function deepSearchSessions(
  query: string,
  options: { directory?: string; sessionLimit?: number; budgetMs?: number } = {},
): Promise<{ hits: SessionSearchHit[]; truncated: boolean }> {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    return { hits: [], truncated: false };
  }

  const sessionLimit = options.sessionLimit ?? DEEP_SCAN_SESSION_LIMIT;
  const budgetMs = options.budgetMs ?? DEEP_SCAN_BUDGET_MS;
  const deadline = Date.now() + budgetMs;

  const sessions = await listSessions({
    directory: options.directory,
    limit: sessionLimit,
  });

  const hits: SessionSearchHit[] = [];
  let truncated = false;

  for (const session of sessions) {
    if (Date.now() > deadline) {
      truncated = true;
      break;
    }

    const [firstTurns, lastTurns] = await Promise.all([
      loadFirstSessionHistoryItems(session.id, session.directory, 40),
      loadSessionHistoryItems(session.id, session.directory, 200),
    ]);

    // The asc page and the desc page overlap in short sessions; de-duplicate by text.
    const seen = new Set<string>();
    let snippet: string | undefined;
    for (const turn of [...firstTurns, ...lastTurns]) {
      if (seen.has(turn.text)) {
        continue;
      }
      seen.add(turn.text);
      if (textMatchesQuery(turn.text, trimmed)) {
        snippet = buildSnippet(turn.text, trimmed);
        break;
      }
    }

    if (snippet) {
      hits.push({ ...session, matchedIn: "messages", snippet });
    }
  }

  logger.debug(
    `[SessionSearch] Deep search query="${trimmed}" scanned=${sessions.length} hits=${hits.length} truncated=${truncated}`,
  );

  return { hits, truncated };
}
