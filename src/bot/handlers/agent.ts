import { Context, InlineKeyboard } from "grammy";
import {
  getAvailableAgents,
  fetchCurrentAgent,
  resolveProjectAgent,
} from "../../agent/manager.js";
import { getAgentDisplayName } from "../../agent/types.js";
import { readSessionModel } from "../../model/session-state.js";
import { writeSessionAgent } from "../../model/session-state.js";
import { getCurrentSession } from "../../session/manager.js";
import { formatVariantForButton } from "../../variant/manager.js";
import { logger } from "../../utils/logger.js";
import { createMainKeyboard } from "../utils/keyboard.js";
import { pinnedMessageManager } from "../../pinned/manager.js";
import { keyboardManager } from "../../keyboard/manager.js";
import {
  clearActiveInlineMenu,
  ensureActiveInlineMenu,
  replyWithInlineMenu,
} from "./inline-menu.js";
import { t } from "../../i18n/index.js";
import {
  SCOPE_CONTEXT,
  getScopeFromContext,
  getScopeFromKey,
  getScopeKeyFromContext,
  getThreadSendOptions,
} from "../scope.js";

/**
 * Handle agent selection callback
 * @param ctx grammY context
 * @returns true if handled, false otherwise
 */
export async function handleAgentSelect(ctx: Context): Promise<boolean> {
  const callbackQuery = ctx.callbackQuery;

  if (!callbackQuery?.data || !callbackQuery.data.startsWith("agent:")) {
    return false;
  }

  const isActiveMenu = await ensureActiveInlineMenu(ctx, "agent");
  if (!isActiveMenu) {
    return true;
  }

  logger.debug(`[AgentHandler] Received callback: ${callbackQuery.data}`);

  try {
    const scopeKey = getScopeKeyFromContext(ctx);
    if (ctx.chat) {
      keyboardManager.initialize(ctx.api, ctx.chat.id, scopeKey);
    }

    if (pinnedMessageManager.getContextLimit(scopeKey) === 0) {
      await pinnedMessageManager.refreshContextLimit(scopeKey);
    }

    const requestedAgent = callbackQuery.data.replace("agent:", "");
    const agentName = await resolveProjectAgent(requestedAgent, scopeKey);

    // The agent belongs to the session: persist the switch in the backend.
    const session = getCurrentSession(scopeKey);

    if (!session) {
      clearActiveInlineMenu("agent_select_no_session", scopeKey);
      await ctx
        .answerCallbackQuery({ text: t("model.no_session_callback"), show_alert: true })
        .catch(() => {});
      return true;
    }

    const applied = await writeSessionAgent(session.id, agentName);

    if (!applied) {
      await ctx.answerCallbackQuery({ text: t("agent.change_error_callback"), show_alert: true }).catch(() => {});
      return true;
    }

    // Update keyboard manager state
    keyboardManager.updateAgent(agentName, scopeKey);

    // Reply keyboard is driven by the session's model (report only).
    const currentModel =
      (await readSessionModel(session.id, session.directory)) ?? {
        providerID: "",
        modelID: "",
        variant: "default",
      };
    const contextInfo =
      pinnedMessageManager.getContextInfo(scopeKey) ??
      (pinnedMessageManager.getContextLimit(scopeKey) > 0
        ? { tokensUsed: 0, tokensLimit: pinnedMessageManager.getContextLimit(scopeKey) }
        : keyboardManager.getContextInfo(scopeKey));

    keyboardManager.updateModel(currentModel, scopeKey);
    if (contextInfo) {
      keyboardManager.updateContext(contextInfo.tokensUsed, contextInfo.tokensLimit, scopeKey);
    }

    const state = keyboardManager.getState(scopeKey);
    const variantName =
      state?.variantName ?? formatVariantForButton(currentModel.variant || "default");
    const scope = getScopeFromKey(scopeKey);
    const keyboard = createMainKeyboard(
      agentName,
      currentModel,
      contextInfo ?? undefined,
      variantName,
      scope?.context === SCOPE_CONTEXT.GROUP_GENERAL
        ? {
            contextFirst: true,
            contextLabel: t("keyboard.general_defaults"),
          }
        : undefined,
    );
    const displayName = getAgentDisplayName(agentName);
    const threadId = getScopeFromContext(ctx)?.threadId ?? null;

    clearActiveInlineMenu("agent_selected", scopeKey);

    // Send confirmation message with updated keyboard
    await ctx.answerCallbackQuery({ text: t("agent.changed_callback", { name: displayName }) });
    await ctx.reply(t("agent.changed_message", { name: displayName }), {
      reply_markup: keyboard,
      ...getThreadSendOptions(threadId),
    });

    // Delete the inline menu message
    await ctx.deleteMessage().catch(() => {});

    return true;
  } catch (err) {
    clearActiveInlineMenu("agent_select_error", getScopeKeyFromContext(ctx));
    logger.error("[AgentHandler] Error handling agent select:", err);
    await ctx.answerCallbackQuery({ text: t("agent.change_error_callback") }).catch(() => {});
    return false;
  }
}

/**
 * Build inline keyboard with available agents
 * @param currentAgent Current agent name for highlighting
 * @returns InlineKeyboard with agent selection buttons
 */
export async function buildAgentSelectionMenu(
  scopeKey: string,
  currentAgent?: string,
): Promise<InlineKeyboard> {
  const keyboard = new InlineKeyboard();
  const agents = await getAvailableAgents(scopeKey);

  if (agents.length === 0) {
    logger.warn("[AgentHandler] No available agents found");
    return keyboard;
  }

  // Add button for each agent
  agents.forEach((agent) => {
    const isActive = agent.name === currentAgent;
    const label = isActive
      ? `✅ ${getAgentDisplayName(agent.name)}`
      : getAgentDisplayName(agent.name);

    keyboard.text(label, `agent:${agent.name}`).row();
  });

  return keyboard;
}

/**
 * Show agent selection menu
 * @param ctx grammY context
 */
export async function showAgentSelectionMenu(ctx: Context): Promise<void> {
  try {
    const threadId = getScopeFromContext(ctx)?.threadId ?? null;
    const scopeKey = getScopeKeyFromContext(ctx);
    const currentAgent = await fetchCurrentAgent(scopeKey);
    const keyboard = await buildAgentSelectionMenu(scopeKey, currentAgent);

    if (keyboard.inline_keyboard.length === 0) {
      await ctx.reply(t("agent.menu.empty"), getThreadSendOptions(threadId));
      return;
    }

    const text = currentAgent
      ? t("agent.menu.current", { name: getAgentDisplayName(currentAgent) })
      : t("agent.menu.select");

    await replyWithInlineMenu(ctx, {
      menuKind: "agent",
      text,
      keyboard,
    });
  } catch (err) {
    logger.error("[AgentHandler] Error showing agent menu:", err);
    await ctx.reply(
      t("agent.menu.error"),
      getThreadSendOptions(getScopeFromContext(ctx)?.threadId ?? null),
    );
  }
}
