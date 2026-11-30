import type { Context } from "grammy";
import {
  CHAT_TYPE,
  TELEGRAM_CHAT_ID_PREFIX,
  TELEGRAM_URL,
  TELEGRAM_CHAT_FIELD,
} from "../constants.js";

function getInternalSupergroupId(chatId: number): string {
  const absoluteId = Math.abs(chatId).toString();
  if (absoluteId.startsWith(TELEGRAM_CHAT_ID_PREFIX.PRIVATE_SUPERGROUP)) {
    return absoluteId.slice(TELEGRAM_CHAT_ID_PREFIX.PRIVATE_SUPERGROUP.length);
  }

  return absoluteId;
}

export function buildTopicMessageLink(
  chat: Context["chat"] | undefined,
  messageId: number,
): string | null {
  if (!chat) {
    return null;
  }

  const username = Reflect.get(chat, TELEGRAM_CHAT_FIELD.USERNAME);
  if (typeof username === "string" && username.length > 0) {
    return `${TELEGRAM_URL.BASE}/${username}/${messageId}`;
  }

  if (chat.type !== CHAT_TYPE.SUPERGROUP) {
    return null;
  }

  const internalId = getInternalSupergroupId(chat.id);
  return `${TELEGRAM_URL.BASE}${TELEGRAM_URL.PRIVATE_SUPERGROUP_PATH}/${internalId}/${messageId}`;
}

export function buildTopicThreadLink(
  chat: Context["chat"] | undefined,
  threadId: number,
): string | null {
  if (!chat || chat.type !== CHAT_TYPE.SUPERGROUP) {
    return null;
  }

  const internalId = getInternalSupergroupId(chat.id);
  return `${TELEGRAM_URL.BASE}${TELEGRAM_URL.PRIVATE_SUPERGROUP_PATH}/${internalId}/${threadId}`;
}

/**
 * Topic link for a supergroup we only know by id (no Chat object at hand).
 * Used by session search: a hit often lives in a topic of *another* group, and
 * a tappable link into that group is the whole point of the locator. Private
 * supergroup ids (-100…) are the only ones this can address.
 */
export function buildTopicThreadLinkForChatId(
  chatId: number | string,
  threadId: number,
): string | null {
  const numeric = typeof chatId === "string" ? Number(chatId) : chatId;
  if (!Number.isFinite(numeric)) {
    return null;
  }

  const absoluteId = Math.abs(numeric).toString();
  if (!absoluteId.startsWith(TELEGRAM_CHAT_ID_PREFIX.PRIVATE_SUPERGROUP)) {
    return null;
  }

  return `${TELEGRAM_URL.BASE}${TELEGRAM_URL.PRIVATE_SUPERGROUP_PATH}/${getInternalSupergroupId(
    numeric,
  )}/${threadId}`;
}
