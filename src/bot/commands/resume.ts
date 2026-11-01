import { CommandContext, Context } from "grammy";
import { opencodeClient } from "../../opencode/client.js";
import { getCurrentSession } from "../../session/manager.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";
import { getScopeFromContext, getScopeKeyFromContext, getThreadSendOptions } from "../scope.js";
import {
  activatePromptResponseMode,
  getDefaultPromptResponseMode,
} from "../handlers/prompt.js";

/**
 * `/resume` — continue a turn that was interrupted (accidental /abort or Esc on
 * the TUI). The server keeps the partially written assistant message, so the
 * model still sees its own partial output and the tool results; a short "carry
 * on" prompt is enough to pick up where it stopped.
 *
 * Running sessions are left alone: prompting a busy session would steer it
 * instead of continuing anything.
 */
export async function resumeCommand(ctx: CommandContext<Context>): Promise<void> {
  const scopeKey = getScopeKeyFromContext(ctx);
  const scope = getScopeFromContext(ctx);
  const sendOptions = getThreadSendOptions(scope?.threadId ?? null);

  const currentSession = getCurrentSession(scopeKey);
  if (!currentSession) {
    await ctx.reply(t("resume.session_not_selected"), sendOptions);
    return;
  }

  try {
    const { data: active, error: statusError } = await opencodeClient.session.status({
      directory: currentSession.directory,
    });
    if (statusError) {
      throw statusError;
    }

    if (active && active[currentSession.id]) {
      await ctx.reply(t("resume.already_running"), sendOptions);
      return;
    }

    activatePromptResponseMode(currentSession.id, getDefaultPromptResponseMode());

    const { error: promptError } = await opencodeClient.session.promptAsync({
      sessionID: currentSession.id,
      directory: currentSession.directory,
      parts: [{ type: "text", text: t("resume.prompt") }],
    });
    if (promptError) {
      throw promptError;
    }

    logger.info("[Resume] Requested continuation of an interrupted turn", {
      sessionId: currentSession.id,
      scopeKey,
    });
    await ctx.reply(t("resume.sent"), sendOptions);
  } catch (error) {
    logger.error("[Resume] Failed to resume the interrupted turn:", error);
    await ctx.reply(t("resume.failed"), sendOptions);
  }
}
