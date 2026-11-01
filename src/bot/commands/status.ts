import { CommandContext, Context } from "grammy";
import { fetchServerInfo, opencodeClient } from "../../opencode/client.js";
import { getCurrentSession } from "../../session/manager.js";
import { getCurrentProject, isTtsEnabled } from "../../settings/manager.js";
import { fetchCurrentAgent } from "../../agent/manager.js";
import { getAgentDisplayName } from "../../agent/types.js";
import { readSessionModel } from "../../model/session-state.js";
import { formatModelForDisplay } from "../../model/types.js";
import { processManager } from "../../process/manager.js";
import { keyboardManager } from "../../keyboard/manager.js";
import { pinnedMessageManager } from "../../pinned/manager.js";
import { logger } from "../../utils/logger.js";
import { t } from "../../i18n/index.js";
import { getScopeFromContext, getScopeKeyFromContext, getThreadSendOptions } from "../scope.js";
import { formatCost, formatTokenCount, formatTokenTotal } from "../utils/format.js";

interface SessionUsage {
  cost?: number;
  tokens?: { input?: number; output?: number };
  metadata?: { budget?: { maxCost?: number } };
}

/**
 * Budget line: the spent amount, plus the session limit when one is configured.
 */
function formatCostLine(usage: SessionUsage | undefined): string | null {
  if (usage?.cost === undefined) {
    return null;
  }

  const maxCost = usage.metadata?.budget?.maxCost;
  const cost =
    typeof maxCost === "number" ? `${formatCost(usage.cost)} / ${formatCost(maxCost)}` : formatCost(usage.cost);

  return t("status.line.cost", { cost });
}

export async function statusCommand(ctx: CommandContext<Context>) {
  try {
    const scopeKey = getScopeKeyFromContext(ctx);
    const scope = getScopeFromContext(ctx);
    const usePinned = ctx.chat?.type !== "private";
    const isPrivateChat = ctx.chat?.type === "private";
    const { data, error } = await fetchServerInfo();

    if (error || !data) {
      throw error || new Error("No data received from server");
    }

    if (isPrivateChat) {
      const [projectsResult, sessionsResult] = await Promise.all([
        opencodeClient.project.list(),
        opencodeClient.session.list({ limit: 200 }),
      ]);

      const projectCount = projectsResult.data?.length ?? 0;
      const sessionCount = sessionsResult.data?.length ?? 0;

      const healthLabel = data.healthy ? t("status.health.healthy") : t("status.health.unhealthy");
      let dmMessage = `📊 ${t("status.dm.title")}\n\n`;
      dmMessage += `${t("status.line.health", { health: healthLabel })}\n`;
      if (data.version) {
        dmMessage += `${t("status.line.version", { version: data.version })}\n`;
      }
      dmMessage += `${t("status.line.tts", { tts: isTtsEnabled() ? t("status.tts.on") : t("status.tts.off") })}\n`;

      if (processManager.isRunning()) {
        const uptime = processManager.getUptime();
        const uptimeStr = uptime ? Math.floor(uptime / 1000) : 0;
        dmMessage += `${t("status.line.managed_yes")}\n`;
        dmMessage += `${t("status.line.pid", { pid: processManager.getPID() ?? "-" })}\n`;
        dmMessage += `${t("status.line.uptime_sec", { seconds: uptimeStr })}\n`;
      } else {
        dmMessage += `${t("status.line.managed_no")}\n`;
      }

      dmMessage += `\n${t("status.global_overview")}\n`;
      dmMessage += `${t("status.global_projects", { count: projectCount })}\n`;
      dmMessage += `${t("status.global_sessions", { count: sessionCount })}\n\n`;
      dmMessage += t("status.dm.hint");

      await ctx.reply(dmMessage);
      return;
    }

    // Initialize pinned/keyboard state first: the message below reports the
    // context window, which is only known once the model limit is resolved.
    if (ctx.chat) {
      if (usePinned && !pinnedMessageManager.isInitialized(scopeKey)) {
        pinnedMessageManager.initialize(ctx.api, ctx.chat.id, scopeKey, scope?.threadId ?? null);
      }
      if (usePinned && pinnedMessageManager.getContextLimit(scopeKey) === 0) {
        await pinnedMessageManager.refreshContextLimit(scopeKey);
      }
      keyboardManager.initialize(ctx.api, ctx.chat.id, scopeKey);
    }

    let message = `${t("status.header_running")}\n\n`;
    const healthLabel = data.healthy ? t("status.health.healthy") : t("status.health.unhealthy");
    message += `${t("status.line.health", { health: healthLabel })}\n`;
    if (data.version) {
      message += `${t("status.line.version", { version: data.version })}\n`;
    }
    message += `${t("status.line.tts", { tts: isTtsEnabled() ? t("status.tts.on") : t("status.tts.off") })}\n`;

    // Add process management information
    if (processManager.isRunning()) {
      const uptime = processManager.getUptime();
      const uptimeStr = uptime ? Math.floor(uptime / 1000) : 0;
      message += `${t("status.line.managed_yes")}\n`;
      message += `${t("status.line.pid", { pid: processManager.getPID() ?? "-" })}\n`;
      message += `${t("status.line.uptime_sec", { seconds: uptimeStr })}\n`;
    } else {
      message += `${t("status.line.managed_no")}\n`;
    }

    // Add agent information
    const currentAgent = await fetchCurrentAgent(scopeKey);
    const agentDisplay = currentAgent
      ? getAgentDisplayName(currentAgent)
      : t("status.agent_not_set");
    message += `${t("status.line.mode", { mode: agentDisplay })}\n`;

    const currentProject = getCurrentProject(scopeKey);
    if (currentProject) {
      const projectName = currentProject.name || currentProject.worktree;
      message += `\n${t("status.project_selected", { project: projectName })}\n`;
    } else {
      message += `\n${t("status.project_not_selected")}\n`;
      message += t("status.project_hint");
    }

    const currentSession = getCurrentSession(scopeKey);
    if (currentSession) {
      message += `\n${t("status.session_selected", { title: currentSession.title })}\n`;
      message += `${t("status.line.session_id", { id: currentSession.id })}\n`;

      // The model is reported from the session, never from bot-side state.
      const sessionModel = await readSessionModel(currentSession.id, currentSession.directory);
      const modelDisplay = sessionModel
        ? `${formatModelForDisplay(sessionModel.providerID, sessionModel.modelID)}${
            sessionModel.variant && sessionModel.variant !== "default"
              ? ` (${sessionModel.variant})`
              : ""
          }`
        : t("status.model_not_set");
      message += `${t("status.line.model", { model: modelDisplay })}\n`;

      try {
        const { data: sessionInfo } = await opencodeClient.session.get({
          sessionID: currentSession.id,
          directory: currentSession.directory,
        });
        const info = sessionInfo as SessionUsage | undefined;
        const costLine = formatCostLine(info);
        if (costLine) {
          message += `${costLine}\n`;
          message += `${t("status.line.tokens", {
            input: formatTokenTotal(info?.tokens?.input ?? 0),
            output: formatTokenTotal(info?.tokens?.output ?? 0),
          })}\n`;
        }
      } catch (error) {
        logger.debug("[Bot] Failed to fetch session cost:", error);
      }

      // Context window usage: how full the conversation is right now.
      const usageContext = usePinned
        ? pinnedMessageManager.getContextInfo(scopeKey)
        : keyboardManager.getContextInfo(scopeKey);
      if (usageContext) {
        const percent = Math.round((usageContext.tokensUsed / usageContext.tokensLimit) * 100);
        message += `${t("status.line.context", {
          used: formatTokenCount(usageContext.tokensUsed),
          limit: formatTokenCount(usageContext.tokensLimit),
          percent,
        })}\n`;
      }
    } else {
      message += `\n${t("status.session_not_selected")}\n`;
      message += t("status.session_hint");
    }

    const contextInfo =
      (usePinned ? pinnedMessageManager.getContextInfo(scopeKey) : null) ??
      keyboardManager.getContextInfo(scopeKey);
    if (contextInfo) {
      keyboardManager.updateContext(contextInfo.tokensUsed, contextInfo.tokensLimit, scopeKey);
    } else if (usePinned && pinnedMessageManager.getContextLimit(scopeKey) > 0) {
      keyboardManager.updateContext(0, pinnedMessageManager.getContextLimit(scopeKey), scopeKey);
    }
    const keyboard = keyboardManager.getKeyboard(scopeKey);
    if (ctx.chat) {
      await ctx.reply(message, {
        reply_markup: keyboard,
        ...getThreadSendOptions(scope?.threadId ?? null),
      });
    } else {
      await ctx.reply(message, { reply_markup: keyboard });
    }
  } catch (error) {
    logger.error("[Bot] Error checking server status:", error);
    await ctx.reply(t("status.server_unavailable"));
  }
}
