import { CommandContext, Context } from "grammy";
import { opencodeClient } from "../../opencode/client.js";
import { clearAllInteractionState } from "../../interaction/cleanup.js";
import { INTERACTION_CLEAR_REASON } from "../../interaction/constants.js";
import { getCurrentSession } from "../../session/manager.js";
import { interactionManager } from "../../interaction/manager.js";
import { TOPIC_SESSION_STATUS } from "../../settings/manager.js";
import { summaryAggregator } from "../../summary/aggregator.js";
import { updateTopicBindingStatusBySessionId } from "../../topic/manager.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";
import { getScopeKeyFromContext } from "../scope.js";

type SessionState = "idle" | "busy" | "not-found";

export interface AbortCurrentOperationOptions {
  notifyUser?: boolean;
}

const ABORT_REQUEST_TIMEOUT_MS = 5000;
const ABORT_STATUS_POLL_TIMEOUT_MS = 5000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function stopLocalStreaming(scopeKey: string, sessionId?: string): void {
  clearAllInteractionState(INTERACTION_CLEAR_REASON.STOP_COMMAND, scopeKey);

  if (!sessionId) {
    return;
  }

  summaryAggregator.clearSession(sessionId);
  updateTopicBindingStatusBySessionId(sessionId, TOPIC_SESSION_STATUS.ABANDONED);
}

async function pollSessionStatus(
  sessionId: string,
  directory: string,
  maxWaitMs: number = ABORT_STATUS_POLL_TIMEOUT_MS,
): Promise<SessionState> {
  const startedAt = Date.now();
  const pollIntervalMs = 500;

  while (Date.now() - startedAt < maxWaitMs) {
    try {
      const { data, error } = await opencodeClient.session.status({ directory });

      if (error || !data) {
        break;
      }

      const sessionStatus = (data as Record<string, { type?: string }>)[sessionId];
      if (!sessionStatus) {
        return "not-found";
      }

      if (sessionStatus.type === "idle" || sessionStatus.type === "error") {
        return "idle";
      }

      if (sessionStatus.type !== "busy") {
        return "not-found";
      }

      await sleep(pollIntervalMs);
    } catch (error) {
      logger.warn("[Abort] Failed to poll session status:", error);
      break;
    }
  }

  return "busy";
}

/**
 * Send a status message without letting Telegram's flood control delay, reject
 * or break the abort itself. The call starts immediately (the rate limiter
 * still governs delivery) and its eventual failure is only logged.
 */
function notifySafely(ctx: CommandContext<Context> | Context, text: string): void {
  try {
    void Promise.resolve(ctx.reply(text)).catch((error) => {
      logger.warn("[Abort] Failed to deliver abort status to Telegram:", error);
    });
  } catch (error) {
    logger.warn("[Abort] Failed to deliver abort status to Telegram:", error);
  }
}

async function reportStoppedSession(
  ctx: CommandContext<Context> | Context,
  sessionId: string,
  directory: string,
): Promise<void> {
  try {
    const finalStatus = await pollSessionStatus(sessionId, directory);
    const text =
      finalStatus === "idle" || finalStatus === "not-found"
        ? t("stop.success")
        : t("stop.warn_still_busy");
    await ctx.reply(text);
  } catch (error) {
    logger.warn("[Abort] Failed to deliver abort status to Telegram:", error);
  }
}

export async function abortCurrentOperation(
  ctx: CommandContext<Context> | Context,
  options: AbortCurrentOperationOptions = {},
): Promise<void> {
  const scopeKey = getScopeKeyFromContext(ctx);
  const currentSession = getCurrentSession(scopeKey);
  const activeInteraction = interactionManager.getSnapshot(scopeKey);

  if (!currentSession) {
    stopLocalStreaming(scopeKey);
    if (options.notifyUser !== false) {
      notifySafely(
        ctx,
        activeInteraction ? t("stop.cancelled_interaction") : t("stop.no_active_session"),
      );
    }
    return;
  }

  stopLocalStreaming(scopeKey, currentSession.id);

  // Talk to OpenCode first. Telegram replies run through a rate-limited queue
  // and can wait 20-30 s under group flood control (or fail outright); awaiting
  // one here used to keep the abort from ever reaching the server.
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), ABORT_REQUEST_TIMEOUT_MS);
  let abortResult: boolean | undefined;
  let abortError: unknown = null;

  try {
    const response = await opencodeClient.session.abort(
      {
        sessionID: currentSession.id,
        directory: currentSession.directory,
      },
      { signal: controller.signal },
    );
    abortResult = response.data;
    abortError = response.error;
  } catch (error) {
    abortError = error;
  } finally {
    clearTimeout(timeoutId);
  }

  if (options.notifyUser === false) {
    if (abortError) {
      logger.warn("[Abort] Abort request failed during silent abort:", abortError);
    }
    return;
  }

  if (abortError) {
    logger.warn("[Abort] Abort request failed:", abortError);
    const timedOut = abortError instanceof Error && abortError.name === "AbortError";
    notifySafely(ctx, t(timedOut ? "stop.warn_timeout" : "stop.warn_unconfirmed"));
    return;
  }

  if (abortResult !== true) {
    notifySafely(ctx, t("stop.warn_maybe_finished"));
    return;
  }

  // Do not hold the update loop hostage while Telegram lets our reply through:
  // the abort has already been sent, report the outcome in the background.
  void reportStoppedSession(ctx, currentSession.id, currentSession.directory);
}

export async function abortCommand(ctx: CommandContext<Context>) {
  try {
    await abortCurrentOperation(ctx);
  } catch (error) {
    logger.error("[Abort] Unexpected error:", error);
    notifySafely(ctx, t("stop.error"));
  }
}
