import { opencodeClient } from "../opencode/client.js";
import { logger } from "../utils/logger.js";

export type SessionHistoryItem = {
  role: "user" | "assistant";
  text: string;
  created: number;
};

type SessionMessagePart = {
  type: string;
  text?: string;
};

type SessionMessageInfo = {
  role?: string;
  summary?: boolean;
  time?: {
    created?: number;
  };
};

function extractTextParts(parts: SessionMessagePart[]): string | null {
  const textParts = parts
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string);

  if (textParts.length === 0) {
    return null;
  }

  const text = textParts.join("").trim();
  return text.length > 0 ? text : null;
}

export function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }

  const clipped = text.slice(0, Math.max(0, maxLength - 3)).trimEnd();
  return `${clipped}...`;
}

/**
 * The v2 message endpoint returns history in pages (50 by default, 200 max)
 * starting from the end named by `order`. `/last` and the session previews
 * need the NEWEST messages, so they must ask for `order: "desc"`. Asking
 * without it returns the OLDEST page, which made the bot show an ancient turn
 * — usually the user's own prompt — in any session longer than one page.
 */
const NEWEST_MESSAGES_PAGE_LIMIT = 200;

function resolveHistoryLimit(limit: number | undefined): number {
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
    return NEWEST_MESSAGES_PAGE_LIMIT;
  }
  return Math.min(Math.max(Math.trunc(limit), 1), NEWEST_MESSAGES_PAGE_LIMIT);
}

async function loadHistoryItems(
  sessionId: string,
  directory: string,
  order: "asc" | "desc",
  limit?: number,
): Promise<SessionHistoryItem[]> {
  try {
    const parameters = {
      sessionID: sessionId,
      directory,
      order,
      limit: resolveHistoryLimit(limit),
    };

    const { data: messages, error } = await opencodeClient.session.messages(parameters);

    if (error || !Array.isArray(messages)) {
      logger.warn("[SessionHistory] Failed to fetch session messages:", error);
      return [];
    }

    return messages
      .map(({ info, parts }, index) => {
        const messageInfo = info as SessionMessageInfo;
        const role = messageInfo.role as "user" | "assistant" | undefined;
        if (role !== "user" && role !== "assistant") {
          return null;
        }

        if (role === "assistant" && messageInfo.summary) {
          return null;
        }

        const text = extractTextParts(parts as SessionMessagePart[]);
        if (!text) {
          return null;
        }

        return {
          role,
          text,
          created: messageInfo.time?.created ?? 0,
          sourceIndex: index,
        } satisfies SessionHistoryItem & { sourceIndex: number };
      })
      .filter((item): item is SessionHistoryItem & { sourceIndex: number } => Boolean(item))
      .sort((left, right) => {
        if (right.created !== left.created) {
          return right.created - left.created;
        }

        return right.sourceIndex - left.sourceIndex;
      })
      .map(({ sourceIndex: _sourceIndex, ...item }) => item);
  } catch (err) {
    logger.error("[SessionHistory] Error loading session history:", err);
    return [];
  }
}

export async function loadSessionHistoryItems(
  sessionId: string,
  directory: string,
  limit?: number,
): Promise<SessionHistoryItem[]> {
  return await loadHistoryItems(sessionId, directory, "desc", limit);
}

/**
 * The OLDEST messages of a session. Deep session search uses it to look at how a
 * session started, because the opening prompt usually names the topic even when
 * the session title does not.
 */
export async function loadFirstSessionHistoryItems(
  sessionId: string,
  directory: string,
  limit?: number,
): Promise<SessionHistoryItem[]> {
  return await loadHistoryItems(sessionId, directory, "asc", limit);
}

export async function loadLastAssistantMessage(
  sessionId: string,
  directory: string,
): Promise<SessionHistoryItem | null> {
  const items = await loadSessionHistoryItems(sessionId, directory);
  return items.find((item) => item.role === "assistant") ?? null;
}

export async function loadLastVisibleTurn(
  sessionId: string,
  directory: string,
): Promise<SessionHistoryItem | null> {
  const items = await loadSessionHistoryItems(sessionId, directory);
  return items[0] ?? null;
}
