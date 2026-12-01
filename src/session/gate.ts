import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { InlineKeyboard } from "grammy";
import type { FilePartInput } from "../opencode/v1-types.js";
import { logger } from "../utils/logger.js";
import { getDateLocale, t } from "../i18n/index.js";
import { getSessionRouteTarget } from "../topic/manager.js";
import { buildTopicThreadLinkForChatId } from "../bot/utils/topic-link.js";

const execFileAsync = promisify(execFile);

/**
 * Gate against redundant sessions.
 *
 * Every new Telegram topic is a new OpenCode session, and a request that is
 * already in scope of an older session (one the user forgot about) starts a
 * second, parallel effort on the same subject. Before the bot creates the
 * session, it asks the full-text index which existing sessions already cover
 * the message, and holds the prompt until the user picks: compare first, do it
 * here anyway, or forward it to the older session.
 *
 * Detection is lexical on purpose: it runs in ~200 ms, costs no model call and
 * finds identifiers ("75F40125P00291") that embeddings blur. It is a candidate
 * finder, not a judge — the model (or the user) decides whether the overlap is
 * real.
 */

const SESSION_INDEX_SCRIPT =
  process.env.SESSION_INDEX_SCRIPT ?? `${homedir()}/opencode-dev/scripts/session-index.py`;
const SESSION_INDEX_TIMEOUT_MS = 15_000;
const SESSION_INDEX_MAX_LEVEL = process.env.SESSION_INDEX_MAX_LEVEL ?? "0";

/** A one-word message is not a subject; this is roughly "has a sentence". */
export const GATE_MIN_TEXT_LENGTH = 60;
const GATE_MAX_HITS = 3;
const GATE_SINCE = "180d";
const PENDING_TTL_MS = 30 * 60 * 1000;

export interface GateHit {
  id: string;
  title: string;
  directory: string;
  updated: number;
  coverage: number;
  /** Share of the older session's title the new message mentions. */
  titleCoverage: number;
  score: number;
  matchedTerms: string[];
  snippet?: string;
}

export interface PendingGatePrompt {
  token: string;
  scopeKey: string;
  chatId: number;
  threadId: number | null;
  text: string;
  fileParts: FilePartInput[];
  responseMode: "text_only" | "text_and_tts";
  hits: GateHit[];
  createdAt: number;
  /**
   * "new" means the prompt came as `/new <text>` and no session or topic was
   * created yet: continuing must run the /new flow, not the prompt flow.
   */
  kind?: "prompt" | "new";
}

const pendingByToken = new Map<string, PendingGatePrompt>();
const tokenByScope = new Map<string, string>();

function purgeExpired(now: number): void {
  for (const [token, pending] of pendingByToken) {
    if (now - pending.createdAt > PENDING_TTL_MS) {
      pendingByToken.delete(token);
      if (tokenByScope.get(pending.scopeKey) === token) {
        tokenByScope.delete(pending.scopeKey);
      }
    }
  }
}

export function stashGatePrompt(
  prompt: Omit<PendingGatePrompt, "token" | "createdAt">,
): PendingGatePrompt {
  const now = Date.now();
  purgeExpired(now);

  // One open gate per scope: a newer message replaces the older pending one.
  const previous = tokenByScope.get(prompt.scopeKey);
  if (previous) {
    pendingByToken.delete(previous);
  }

  const token = randomBytes(4).toString("hex");
  const pending: PendingGatePrompt = { ...prompt, token, createdAt: now };
  pendingByToken.set(token, pending);
  tokenByScope.set(prompt.scopeKey, token);
  return pending;
}

export function peekGatePrompt(token: string): PendingGatePrompt | undefined {
  purgeExpired(Date.now());
  return pendingByToken.get(token);
}

export function takeGatePrompt(token: string): PendingGatePrompt | undefined {
  purgeExpired(Date.now());
  const pending = pendingByToken.get(token);
  if (!pending) {
    return undefined;
  }
  pendingByToken.delete(token);
  if (tokenByScope.get(pending.scopeKey) === token) {
    tokenByScope.delete(pending.scopeKey);
  }
  return pending;
}

/** Session ids that are already this scope's own history — never "elsewhere". */
export function dropSelfHits(hits: GateHit[], ownSessionIds: Iterable<string>): GateHit[] {
  const own = new Set(ownSessionIds);
  return hits.filter((hit) => !own.has(hit.id));
}

// ------------------------------------------------------------- presentation

export const SESSION_GATE_CALLBACK_PREFIX = "sg:";

/** Local copy on purpose: the renderer pulls in the whole config module. */
export function escapeGateHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
const CALLBACK_COMPARE = "c";
const CALLBACK_CONTINUE = "d";
const CALLBACK_SEND = "s";

export type SessionGateAction = "compare" | "continue" | "send";

export function parseSessionGateCallback(
  data: string | undefined,
): { action: SessionGateAction; token: string } | null {
  if (!data || !data.startsWith(SESSION_GATE_CALLBACK_PREFIX)) {
    return null;
  }
  const [, code, token] = data.split(":");
  if (!code || !token) {
    return null;
  }
  const action =
    code === CALLBACK_COMPARE ? "compare" : code === CALLBACK_CONTINUE ? "continue" : code === CALLBACK_SEND ? "send" : null;
  return action ? { action, token } : null;
}

/** Deep link into the Telegram topic that owns a session, when we know it. */
export function topicLinkForSession(sessionId: string): string | null {
  const target = getSessionRouteTarget(sessionId);
  if (!target) {
    return null;
  }
  if (target.threadId === null) {
    return buildTopicThreadLinkForChatId(target.chatId, 1);
  }
  return buildTopicThreadLinkForChatId(target.chatId, target.threadId);
}

function relativeDay(updated: number): string {
  if (!updated) {
    return "?";
  }
  const days = Math.max(0, Math.round((Date.now() - updated) / 86_400_000));
  if (days === 0) {
    return t("gate.today");
  }
  if (days === 1) {
    return t("gate.yesterday");
  }
  if (days < 14) {
    return t("gate.days_ago", { days });
  }
  return new Date(updated).toLocaleDateString(getDateLocale());
}

export function formatGateMessage(hits: GateHit[]): string {
  const lines = [t("gate.header"), ""];
  hits.forEach((hit, index) => {
    const meta = t("gate.item_meta", {
      when: relativeDay(hit.updated),
      title: Math.round(hit.titleCoverage * 100),
      scope: Math.round(hit.coverage * 100),
    });
    lines.push(
      t("gate.item", {
        index: index + 1,
        title: escapeGateHtml(hit.title || hit.id),
        meta,
      }),
    );
    if (hit.snippet) {
      const snippet = hit.snippet.length > 160 ? `${hit.snippet.slice(0, 157)}…` : hit.snippet;
      lines.push(t("gate.snippet", { snippet: escapeGateHtml(snippet) }));
    }
  });
  lines.push("", t("gate.footer"));
  return lines.join("\n");
}

export function buildGateKeyboard(hits: GateHit[], token: string): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  hits.forEach((hit, index) => {
    const link = topicLinkForSession(hit.id);
    if (!link) {
      return;
    }
    const title = (hit.title || hit.id).slice(0, 34);
    keyboard.url(t("gate.button.open", { index: index + 1, title }), link).row();
  });
  keyboard
    .text(t("gate.button.compare"), `${SESSION_GATE_CALLBACK_PREFIX}${CALLBACK_COMPARE}:${token}`)
    .text(t("gate.button.continue"), `${SESSION_GATE_CALLBACK_PREFIX}${CALLBACK_CONTINUE}:${token}`)
    .row()
    .text(t("gate.button.send"), `${SESSION_GATE_CALLBACK_PREFIX}${CALLBACK_SEND}:${token}`);
  return keyboard;
}

/**
 * Prompt preamble for "Compare first": the model reads the older sessions and
 * says what is already done, before touching the new request.
 */
export function buildComparePreamble(hits: GateHit[]): string {
  const list = hits
    .map((hit, index) => {
      const link = topicLinkForSession(hit.id);
      const when = relativeDay(hit.updated);
      return `${index + 1}. ${hit.id} "${hit.title || "(untitled)"}" — ${when}, ${Math.round(
        hit.titleCoverage * 100,
      )}% of its title in your message${link ? ` — ${link}` : ""}`;
    })
    .join("\n");

  return [
    "[Session gate] Gunther wrote the message below in a new topic, but it may be work that already has a session:",
    list,
    "",
    "Before doing any of the work: read those sessions (sessions.read, or scripts/session-index.py search \"<keywords>\"), then answer in 3-5 lines: what is already handled there, and what in his message is genuinely new. Do not start implementing until he confirms.",
  ].join("\n");
}

/** Prompt preamble for "Send there": hand the request to the older session. */
export function buildSendPreamble(originalThread: string): string {
  return [
    `[Session gate] Gunther sent the message below in a new topic (${originalThread}) not knowing this session existed.`,
    "Compare it with what this session already covers: state briefly what is already done here, then do only the genuinely new part. If it is entirely covered, say so and point at the earlier answer.",
    "",
    "--- message from Gunther ---",
  ].join("\n");
}

/**
 * Ask the FTS index which sessions already discuss this message's subject.
 * Returns [] on any failure: a broken index must never block a prompt.
 */
export async function findSimilarSessions(
  text: string,
  options: { directory?: string; excludeSessionId?: string } = {},
): Promise<GateHit[]> {
  const trimmed = text.trim();
  if (trimmed.length < GATE_MIN_TEXT_LENGTH) {
    return [];
  }

  const args = [
    SESSION_INDEX_SCRIPT,
    "similar",
    trimmed,
    "--json",
    "-n",
    String(GATE_MAX_HITS),
    "--since",
    GATE_SINCE,
    "--max-level",
    SESSION_INDEX_MAX_LEVEL,
  ];
  if (options.excludeSessionId) {
    args.push("--exclude", options.excludeSessionId);
  }

  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(args[0], args.slice(1), {
      timeout: SESSION_INDEX_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    }));
  } catch (error) {
    const failed = error as { stdout?: string; code?: number; message?: string };
    if (failed.code === 1 && failed.stdout) {
      // Exit code 1 means "ran fine, nothing overlapped".
      stdout = failed.stdout;
    } else {
      logger.warn("[SessionGate] Index unavailable, gate skipped:", failed.message);
      return [];
    }
  }

  try {
    const parsed = JSON.parse(stdout) as {
      sessions?: Array<{
        id: string;
        title?: string;
        directory?: string;
        updated?: number;
        coverage?: number;
        titleCoverage?: number;
        score?: number;
        matchedTerms?: string[];
        matches?: Array<{ snippet?: string }>;
      }>;
    };

    const hits = (parsed.sessions ?? []).map((hit) => ({
      id: hit.id,
      title: hit.title ?? "",
      directory: hit.directory ?? "",
      updated: hit.updated ?? 0,
      coverage: hit.coverage ?? 0,
      titleCoverage: hit.titleCoverage ?? 0,
      score: hit.score ?? 0,
      matchedTerms: hit.matchedTerms ?? [],
      snippet: hit.matches?.[0]?.snippet
        ?.replace(/<<|>>/g, "")
        .replace(/\s+/g, " ")
        .trim(),
    }));

    if (options.directory) {
      // Same project first, but a hit in another project is still worth showing:
      // the whole failure mode is "the work lives in a session I forgot about".
      hits.sort((a, b) => {
        const aLocal = a.directory === options.directory ? 1 : 0;
        const bLocal = b.directory === options.directory ? 1 : 0;
        if (aLocal !== bLocal) {
          return bLocal - aLocal;
        }
        return b.coverage - a.coverage;
      });
    }

    return hits;
  } catch (error) {
    logger.warn("[SessionGate] Could not parse index output:", error);
    return [];
  }
}
