import { CommandContext, Context } from "grammy";
import { getCurrentProject } from "../../settings/manager.js";
import { getCurrentSession } from "../../session/manager.js";
import { questionManager } from "../../question/manager.js";
import { logger } from "../../utils/logger.js";
import { t } from "../../i18n/index.js";
import { getScopeFromContext, getScopeKeyFromContext, getThreadSendOptions } from "../scope.js";
import { showCurrentQuestion } from "../handlers/question.js";
import { sendLastSessionMessage } from "./last-message.js";

export { truncateForTelegram } from "./last-message.js";

export async function lastCommand(ctx: CommandContext<Context>): Promise<void> {
  try {
    const scopeKey = getScopeKeyFromContext(ctx);
    const scope = getScopeFromContext(ctx);
    const sendOptions = getThreadSendOptions(scope?.threadId ?? null);

    if (
      questionManager.isActive(scopeKey) &&
      questionManager.getActiveMessageId(scopeKey) === null
    ) {
      await showCurrentQuestion(ctx.api, ctx.chat!.id, scopeKey, scope?.threadId ?? null);
      return;
    }

    const currentProject = getCurrentProject(scopeKey);
    if (!currentProject) {
      await ctx.reply(t("bot.project_not_selected"), sendOptions);
      return;
    }

    const currentSession = getCurrentSession(scopeKey);
    if (!currentSession) {
      await ctx.reply(t("last.session_not_selected"), sendOptions);
      return;
    }

    const result = await sendLastSessionMessage({
      api: ctx.api,
      chatId: ctx.chat!.id,
      threadId: scope?.threadId ?? null,
      sessionId: currentSession.id,
      sessionDirectory: currentSession.directory,
    });

    if (result === "empty") {
      await ctx.reply(t("last.empty"), sendOptions);
    }
  } catch (error) {
    logger.error("[Last] Error loading latest session message:", error);
    const scope = getScopeFromContext(ctx);
    await ctx.reply(t("last.fetch_error"), getThreadSendOptions(scope?.threadId ?? null));
  }
}
