import { t } from "../../i18n/index.js";
import { escapeTelegramHtml } from "./markdown-to-telegram-html.js";

/**
 * The provenance header that `sessions.prompt` prepends to a lateral prompt.
 * Duplicated from opencode-v2's `session-control.ts` on purpose: the bot and the
 * server are separate repos, and this is the only way the notice can recover the
 * prompt body from the message the session actually received. When the header is
 * absent (an older server, or a hand-written synthetic input) the whole text is
 * shown instead of dropping the notice.
 */
const LATERAL_MARKER = "[Lateral prompt from another agent session — not from the user]";

const MAX_BODY_CHARS = 1500;

export interface SessionSyntheticProperties {
  sessionID: string;
  text: string;
  description?: string;
  metadata?: { [key: string]: unknown };
}

interface LateralMetadata {
  origin?: unknown;
  title?: unknown;
  directory?: unknown;
}

/**
 * Render a synthetic session input for Telegram when — and only when — it is a
 * lateral prompt sent by another session. Subagent notices and other synthetic
 * inputs return null: their sessions are already represented by subagent cards.
 */
export function formatLateralPromptNotice(properties: SessionSyntheticProperties): string | null {
  const lateral = properties.metadata?.["lateral"];
  if (!lateral || typeof lateral !== "object") {
    return null;
  }

  const body = lateralBody(properties.text);
  if (!body) {
    return null;
  }

  const { origin, title } = lateral as LateralMetadata;
  const originID = typeof origin === "string" ? origin : undefined;
  const originTitle = typeof title === "string" && title.trim().length > 0 ? title.trim() : undefined;
  const originLabel =
    originTitle === undefined
      ? (originID ?? t("session.lateral.unknown_origin"))
      : originID === undefined
        ? originTitle
        : `${originTitle} (${originID})`;

  const truncated =
    body.length > MAX_BODY_CHARS ? `${body.slice(0, MAX_BODY_CHARS - 1).trimEnd()}…` : body;

  return [
    t("session.lateral.notice", { origin: escapeTelegramHtml(originLabel) }),
    `<blockquote>${escapeTelegramHtml(truncated)}</blockquote>`,
  ].join("\n");
}

function lateralBody(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith(LATERAL_MARKER)) {
    return trimmed;
  }
  const separator = trimmed.indexOf("\n\n");
  return separator === -1 ? "" : trimmed.slice(separator + 2).trim();
}
