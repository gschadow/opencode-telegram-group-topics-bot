import { Context } from "grammy";
import { opencodeClient } from "../../opencode/client.js";
import {
  buildComparePreamble,
  buildSendPreamble,
  escapeGateHtml,
  parseSessionGateCallback,
  takeGatePrompt,
  topicLinkForSession,
} from "../../session/gate.js";
import { logger } from "../../utils/logger.js";
import { t } from "../../i18n/index.js";
import { getScopeFromContext, getThreadSendOptions } from "../scope.js";
import { buildTopicThreadLink } from "../utils/topic-link.js";
import { processUserPrompt, type ProcessPromptDeps } from "./prompt.js";
import { runNewCommand } from "../commands/new.js";

/**
 * Handles the three buttons of the redundant-session gate. The prompt was held
 * before any session existed, so "continue" and "compare" simply resume it
 * here, and "send" hands it to the older session instead of creating a
 * duplicate. Nothing is ever created and then deleted.
 */
export async function handleSessionGateCallback(
  ctx: Context,
  deps: ProcessPromptDeps,
): Promise<boolean> {
  const parsed = parseSessionGateCallback(ctx.callbackQuery?.data);
  if (!parsed) {
    return false;
  }

  const pending = takeGatePrompt(parsed.token);
  const scope = getScopeFromContext(ctx);
  if (!pending || !scope || scope.key !== pending.scopeKey) {
    await ctx.answerCallbackQuery({ text: t("gate.expired") }).catch(() => {});
    return true;
  }

  const textFor = (withPreamble: boolean): string => {
    if (!withPreamble) {
      return pending.text;
    }
    return `${buildComparePreamble(pending.hits)}\n\n--- message from Gunther ---\n${pending.text}`;
  };

  // `/new <text>` was held before anything was created, so continuing is the
  // original command, not a prompt into a session that already exists.
  const continuePrompt = async (withPreamble: boolean): Promise<void> => {
    if (pending.kind === "new") {
      await runNewCommand(ctx, deps, {
        initialPrompt: textFor(withPreamble),
        skipGate: true,
      });
      return;
    }
    await processUserPrompt(ctx, textFor(withPreamble), deps, pending.fileParts, {
      responseMode: pending.responseMode,
      skipGate: true,
    });
  };

  if (parsed.action === "continue") {
    await ctx.answerCallbackQuery({ text: t("gate.callback_done") }).catch(() => {});
    await continuePrompt(false);
    return true;
  }

  if (parsed.action === "compare") {
    await ctx.answerCallbackQuery({ text: t("gate.callback_done") }).catch(() => {});
    await continuePrompt(true);
    return true;
  }

  const target = pending.hits[0];
  if (!target) {
    await ctx.answerCallbackQuery({ text: t("gate.no_target") }).catch(() => {});
    return true;
  }

  await ctx.answerCallbackQuery({ text: t("gate.callback_done") }).catch(() => {});

  const threadLink =
    buildTopicThreadLink(ctx.chat, pending.threadId ?? 1) ??
    (pending.threadId !== null ? `thread ${pending.threadId}` : "General topic");
  const text = `${buildSendPreamble(threadLink)}\n${pending.text}`;

  try {
    const { error } = await opencodeClient.session.promptAsync({
      sessionID: target.id,
      parts: [{ type: "text", text }],
    });
    if (error) {
      throw error;
    }
    logger.info(`[SessionGate] Forwarded prompt to ${target.id} ("${target.title}")`);
    const link = topicLinkForSession(target.id);
    const title = escapeGateHtml(target.title || target.id);
    await ctx.reply(
      link ? t("gate.sent", { title, link }) : t("gate.sent_no_link", { title }),
      { parse_mode: "HTML", ...getThreadSendOptions(pending.threadId) },
    );
  } catch (error) {
    logger.error("[SessionGate] Forward failed:", error);
    await ctx.reply(
      t("gate.send_error", {
        title: target.title,
        details: error instanceof Error ? error.message : String(error),
      }),
      getThreadSendOptions(pending.threadId),
    );
  }

  return true;
}
