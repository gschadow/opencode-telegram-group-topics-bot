import type { Context } from "grammy";
import { CHAT_TYPE } from "../constants.js";
import { getScopeFromContext } from "../scope.js";

/**
 * Tells the session that the bot already relays its answer, so plain text must
 * not be pushed a second time with telegram_send_text.
 */
const REPLY_DELIVERY_NOTE =
  "Your reply in this session is delivered to this Telegram chat automatically — answer normally; " +
  "do not resend it with telegram_send_text (attachments use telegram_send_file).";

/**
 * Builds a compact origin header that identifies who is speaking and from which
 * Telegram chat/thread the prompt originates. It is prepended to the user text
 * so the OpenCode session always knows the speaker and the group it must reply
 * to (chat id + thread id are included so file responses can be routed back).
 *
 * The delivery note is part of the header on purpose: sessions read "chat id X,
 * thread Y" as "post your answer here with the telegram tool" and then both
 * push a tool message and let the bot relay their reply — the user gets the
 * answer twice, the tool copy unrendered (2026-11-15, ses_e1dd4efc…).
 *
 * Returns an empty string when the context carries no sender/chat information.
 */
export function buildSenderOriginHeader(ctx: Context): string {
  const chat = ctx.chat;
  const from = ctx.from;
  if (!chat || !from) {
    return "";
  }

  const name = buildDisplayName(from);
  const scope = getScopeFromContext(ctx);
  const threadId = scope?.threadId ?? null;

  const groupLabel =
    chat.type === CHAT_TYPE.PRIVATE ? "private chat" : `group "${getChatTitle(chat)}"`;

  const parts: string[] = [`[Telegram] ${name} says through ${groupLabel}`];
  parts.push(`chat id ${chat.id}`);
  if (threadId !== null && threadId !== 1) {
    parts.push(`thread ${threadId}`);
  }

  return `${parts.join(", ")}. ${REPLY_DELIVERY_NOTE}`;
}

function buildDisplayName(from: {
  first_name?: string;
  last_name?: string;
  username?: string;
  id: number;
}): string {
  const givenName = [from.first_name, from.last_name].filter(Boolean).join(" ").trim();
  if (givenName) {
    return from.username ? `${givenName} (@${from.username})` : givenName;
  }
  return from.username ? `@${from.username}` : `user ${from.id}`;
}

function getChatTitle(chat: { id: number; type: string; title?: string }): string {
  return chat.title ?? String(chat.id);
}