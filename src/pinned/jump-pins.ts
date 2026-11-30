import type { Api } from "grammy";
import { config } from "../config.js";
import { logger } from "../utils/logger.js";
import { getTelegramRetryAfterMs } from "../bot/utils/send-with-markdown-fallback.js";
import { SCOPE_CONTEXT, parseScopeKey } from "../bot/scope.js";
import {
  getJumpPins,
  setJumpPins,
  type JumpPinTarget,
  type JumpPinsState,
} from "../settings/manager.js";

export type JumpPinSlot = "mine" | "others";

export interface JumpPinSender {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  is_bot?: boolean;
}

export interface RecordPromptPinInput {
  /** Telegram API handle for the update that carried the prompt. */
  api: Pick<Api, "pinChatMessage" | "unpinChatMessage">;
  chatId: number;
  scopeKey: string;
  /** The Telegram message id of the prompt (a topic message keeps its own id). */
  messageId: number | undefined;
  /** Sender of the prompt. Bot senders are ignored. */
  from: JumpPinSender | undefined;
  /** Raw message text, used only to skip slash commands. */
  messageText?: string;
}

/**
 * Keeps the two "jump back" pins of a group scope current:
 *
 * - `mine`   — the last prompt written by the bot owner (`TELEGRAM_ALLOWED_USER_ID`)
 * - `others` — the last prompt written by any other person in the group
 *
 * The topic title already shows the session title, so the pinned title panel is
 * not what a reader needs when scrolling back; they need a one-tap target that
 * lands on where a turn started. The prompt message itself is pinned, so tapping
 * the pin in the pinned-message bar opens the prompt (and the answer below it).
 *
 * Telegram allows several pinned messages per chat and silent pinning leaves no
 * "pinned a message" service line, so each new prompt replaces only the previous
 * pin in its own slot and the topic never accumulates pins.
 */
class JumpPinManager {
  private queues = new Map<string, Promise<void>>();

  /**
   * Entry point used by the prompt pipeline. The returned promise settles when
   * this prompt's pin work is done; the caller may ignore it — a failed pin is a
   * lost convenience, not a lost turn.
   */
  recordPrompt(input: RecordPromptPinInput): Promise<void> {
    if (!this.shouldPin(input)) {
      return Promise.resolve();
    }

    const slot: JumpPinSlot =
      input.from!.id === config.telegram.allowedUserId ? "mine" : "others";
    const target: JumpPinTarget = {
      messageId: input.messageId!,
      userId: input.from!.id,
      userName: formatSenderName(input.from!),
      at: Date.now(),
    };

    return this.enqueue(input.scopeKey, async () => {
      await this.apply(input, slot, target);
    });
  }

  getState(scopeKey: string): JumpPinsState | undefined {
    return getJumpPins(scopeKey);
  }

  private shouldPin(input: RecordPromptPinInput): boolean {
    if (!input.messageId || !input.from || input.from.is_bot) {
      return false;
    }

    if (input.messageText?.startsWith("/")) {
      return false;
    }

    const parsed = parseScopeKey(input.scopeKey);
    // Private chats have a single lane and no topic title to replace: the panel
    // stays as it is, jump pins are a group-topic affordance only.
    if (!parsed || parsed.context === SCOPE_CONTEXT.DM) {
      return false;
    }

    return true;
  }

  private enqueue(scopeKey: string, task: () => Promise<void>): Promise<void> {
    const previous = this.queues.get(scopeKey) ?? Promise.resolve();
    const next: Promise<void> = previous
      .then(task)
      .catch((err) => {
        logger.warn("[JumpPins] Error updating jump pins:", err);
      })
      .finally(() => {
        if (this.queues.get(scopeKey) === next) {
          this.queues.delete(scopeKey);
        }
      });
    this.queues.set(scopeKey, next);
    return next;
  }

  private async apply(
    input: RecordPromptPinInput,
    slot: JumpPinSlot,
    target: JumpPinTarget,
  ): Promise<void> {
    const state: JumpPinsState = { ...(getJumpPins(input.scopeKey) ?? {}) };
    const previous = state[slot];
    if (previous?.messageId === target.messageId) {
      return;
    }

    const pinned = await this.pin(input, target.messageId, previous?.messageId);
    if (!pinned) {
      return;
    }

    state[slot] = target;
    setJumpPins(input.scopeKey, state);

    if (previous && previous.messageId !== target.messageId) {
      await this.unpin(input, previous.messageId);
    }

    logger.debug(
      `[JumpPins] Pinned ${slot} prompt ${target.messageId} (user ${target.userId}) in ${input.scopeKey}`,
    );
  }

  private async pin(
    input: RecordPromptPinInput,
    messageId: number,
    previousMessageId: number | undefined,
  ): Promise<boolean> {
    try {
      await this.callWithRetry("pin jump message", () =>
        input.api.pinChatMessage(input.chatId, messageId, { disable_notification: true }),
      );
      return true;
    } catch (err) {
      // A full pin list is the one recoverable case: drop the slot's own old pin
      // (never the status panel) and try once more.
      if (previousMessageId && /too many pinned/i.test(errorText(err))) {
        await this.unpin(input, previousMessageId);
        try {
          await this.callWithRetry("pin jump message (retry)", () =>
            input.api.pinChatMessage(input.chatId, messageId, { disable_notification: true }),
          );
          return true;
        } catch (retryErr) {
          logger.warn("[JumpPins] Could not pin prompt after freeing a slot:", retryErr);
          return false;
        }
      }

      logger.warn("[JumpPins] Could not pin prompt message:", err);
      return false;
    }
  }

  private async unpin(input: RecordPromptPinInput, messageId: number): Promise<void> {
    try {
      await this.callWithRetry("unpin jump message", () =>
        input.api.unpinChatMessage(input.chatId, messageId),
      );
    } catch (err) {
      // The old message may have been deleted with its topic or by an admin.
      logger.debug(`[JumpPins] Could not unpin jump message ${messageId}:`, err);
    }
  }

  private async callWithRetry<T>(label: string, run: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        return await run();
      } catch (error) {
        const retryAfterMs = getTelegramRetryAfterMs(error);
        if (!retryAfterMs) {
          throw error;
        }

        logger.info(`[JumpPins] Telegram rate limit; retrying ${label} in ${retryAfterMs}ms`);
        await new Promise((resolve) => setTimeout(resolve, retryAfterMs + 100));
      }
    }
  }

  /** Test hook: drop queued work and forget cached state. */
  __resetForTests(): void {
    this.queues.clear();
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (error && typeof error === "object") {
    return String(Reflect.get(error, "description") ?? "");
  }
  return String(error ?? "");
}

function formatSenderName(from: JumpPinSender): string {
  const fullName = [from.first_name, from.last_name].filter(Boolean).join(" ").trim();
  if (fullName) {
    return fullName;
  }
  return from.username ? `@${from.username}` : `user ${from.id}`;
}

export const jumpPinManager = new JumpPinManager();
