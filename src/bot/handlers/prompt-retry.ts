import { Context } from "grammy";
import { takeFailedPrompt } from "../failed-prompt-store.js";
import { getScopeFromContext } from "../scope.js";
import { t } from "../../i18n/index.js";

export const PROMPT_RETRY_CALLBACK_PREFIX = "rp:";

/**
 * Handles the "Retry delivery" button on a failed prompt message. The original
 * prompt (text + attachments) was kept in memory when submission failed, so
 * the user does not have to resend a lost voice note or transcribe it again.
 */
export async function handlePromptRetryCallback(ctx: Context): Promise<boolean> {
  const data = ctx.callbackQuery?.data;
  if (!data?.startsWith(PROMPT_RETRY_CALLBACK_PREFIX)) {
    return false;
  }

  const token = data.slice(PROMPT_RETRY_CALLBACK_PREFIX.length);
  const scope = getScopeFromContext(ctx);
  const retry = scope ? takeFailedPrompt(token, scope.key) : null;
  if (!retry) {
    await ctx.answerCallbackQuery({ text: t("bot.prompt_retry_expired") }).catch(() => {});
    return true;
  }

  await ctx.answerCallbackQuery({ text: t("bot.prompt_retry_started") }).catch(() => {});
  retry();
  return true;
}
