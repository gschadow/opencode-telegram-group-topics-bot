/**
 * Session model / agent state.
 *
 * The OpenCode backend binds the model and the agent to the SESSION
 * (`session_v2.model`, `session_v2.agent`), and every other client (TUI, web)
 * reads them from there. The Telegram bot therefore keeps no model state of
 * its own: it reads the session's values when it needs to display or act on
 * them, and it only writes when the user explicitly picks a model/agent.
 *
 * Reads are cached for a couple of seconds because a single Telegram turn asks
 * for the model several times (status line, pinned panel, run footer).
 */
import { opencodeClient } from "../opencode/client.js";
import { getCurrentSession } from "../session/manager.js";
import { logger } from "../utils/logger.js";
import type { ModelInfo } from "./types.js";

const CACHE_TTL_MS = 3_000;

interface CacheEntry {
  model: ModelInfo | null;
  fetchedAt: number;
}

const modelCache = new Map<string, CacheEntry>();

function toModelInfo(sessionModel: {
  id: string;
  providerID: string;
  variant?: string;
}): ModelInfo {
  return {
    providerID: sessionModel.providerID,
    modelID: sessionModel.id,
    variant: sessionModel.variant || "default",
  };
}

function getCached(sessionID: string): CacheEntry | null {
  const entry = modelCache.get(sessionID);

  if (!entry || Date.now() - entry.fetchedAt > CACHE_TTL_MS) {
    return null;
  }

  return entry;
}

function remember(sessionID: string, model: ModelInfo | null): void {
  modelCache.set(sessionID, { model, fetchedAt: Date.now() });
}

export function invalidateSessionModel(sessionID: string): void {
  modelCache.delete(sessionID);
}

export function __resetSessionModelCacheForTests(): void {
  modelCache.clear();
}

/**
 * Read the model the backend has bound to this session.
 *
 * `session.model` is authoritative. Sessions that have never had an explicit
 * selection carry none, in which case the model actually used by the newest
 * assistant message is used for display purposes.
 */
export async function readSessionModel(
  sessionID: string,
  directory?: string,
): Promise<ModelInfo | null> {
  const cached = getCached(sessionID);

  if (cached) {
    return cached.model;
  }

  try {
    const { data: session, error } = await opencodeClient.session.get({
      sessionID,
      directory,
    });

    if (error) {
      logger.debug("[SessionModel] Failed to read session:", error);
      return null;
    }

    if (session?.model?.providerID && session.model.id) {
      const model = toModelInfo(session.model);
      remember(sessionID, model);
      return model;
    }

    // No explicit selection yet: report what the last assistant turn used.
    const { data: messages } = await opencodeClient.session.messages({
      sessionID,
      directory,
      limit: 10,
      order: "desc",
      type: "assistant",
    });

    const lastWithModel = Array.isArray(messages)
      ? messages.find(
          (entry) =>
            entry.info?.role === "assistant" &&
            typeof entry.info.providerID === "string" &&
            typeof entry.info.modelID === "string",
        )
      : undefined;

    const assistantInfo =
      lastWithModel?.info?.role === "assistant" ? lastWithModel.info : undefined;

    const model =
      assistantInfo?.providerID && assistantInfo.modelID
        ? {
            providerID: assistantInfo.providerID,
            modelID: assistantInfo.modelID,
            variant: "default",
          }
        : null;

    remember(sessionID, model);
    return model;
  } catch (err) {
    logger.debug("[SessionModel] Error reading session model:", err);
    return null;
  }
}

/**
 * Explicitly switch the session's model (persisted by the backend).
 * Returns false when the backend rejected the switch (e.g. a model that the
 * project's configuration does not offer).
 */
export async function writeSessionModel(sessionID: string, model: ModelInfo): Promise<boolean> {
  const { error } = await opencodeClient.session.switchModel({
    sessionID,
    providerID: model.providerID,
    modelID: model.modelID,
    variant: model.variant === "default" ? undefined : model.variant,
  });

  if (error) {
    logger.error("[SessionModel] Failed to switch session model:", error);
    invalidateSessionModel(sessionID);
    return false;
  }

  remember(sessionID, {
    providerID: model.providerID,
    modelID: model.modelID,
    variant: model.variant || "default",
  });

  return true;
}

/**
 * Read the agent the backend has bound to this session (falls back to the
 * agent of the newest assistant message for sessions that predate it).
 */
export async function readSessionAgent(
  sessionID: string,
  directory?: string,
): Promise<string | null> {
  try {
    const { data: session, error } = await opencodeClient.session.get({
      sessionID,
      directory,
    });

    if (error) {
      return null;
    }

    if (session?.agent) {
      return session.agent;
    }

    const { data: messages } = await opencodeClient.session.messages({
      sessionID,
      directory,
      limit: 10,
      order: "desc",
      type: "assistant",
    });

    if (!Array.isArray(messages)) {
      return null;
    }

    return messages.find((entry) => typeof entry.info?.agent === "string")?.info?.agent ?? null;
  } catch (err) {
    logger.debug("[SessionModel] Error reading session agent:", err);
    return null;
  }
}

/** Explicitly switch the session's agent (persisted by the backend). */
export async function writeSessionAgent(sessionID: string, agent: string): Promise<boolean> {
  const { error } = await opencodeClient.session.switchAgent({ sessionID, agent });

  if (error) {
    logger.error("[SessionModel] Failed to switch session agent:", error);
    return false;
  }

  return true;
}

/**
 * Convenience wrapper: the model of the session bound to a Telegram scope.
 * Returns null when the scope has no session or the session has none yet.
 */
export async function readScopeSessionModel(scopeKey: string): Promise<ModelInfo | null> {
  const session = getCurrentSession(scopeKey);

  if (!session) {
    return null;
  }

  return readSessionModel(session.id, session.directory);
}
