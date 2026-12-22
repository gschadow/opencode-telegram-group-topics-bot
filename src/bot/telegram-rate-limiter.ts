import { logger } from "../utils/logger.js";
import { createScopeKeyFromParams } from "./scope.js";
import { getTelegramRetryAfterMs } from "./utils/send-with-markdown-fallback.js";

const GLOBAL_MIN_INTERVAL_MS = 40;
const PER_CHAT_SEND_INTERVAL_MS = 1100;
const PER_CHAT_EDIT_INTERVAL_MS = 250;
const PER_CHAT_CHAT_ACTION_INTERVAL_MS = 5000;
const GROUP_WINDOW_MS = 60_000;
const GROUP_LIMIT_PER_WINDOW = 20;

/**
 * Which traffic gets the chat's flood-control budget when it is scarce.
 * 0 = a reply someone is waiting for (command reply, answer, error message).
 * -1 = a streaming edit: useful, but the next one supersedes it.
 * -2 = a typing indicator: pure decoration.
 */
const PRIORITY_INTERACTIVE = 0;
const PRIORITY_STREAM_EDIT = -1;
const PRIORITY_CHAT_ACTION = -2;

const RATE_LIMITED_METHODS = new Set<string>([
  "sendMessage",
  "sendChatAction",
  "editMessageText",
  "sendDocument",
  "sendPhoto",
  "sendAudio",
  "sendVoice",
  "sendVideo",
  "sendAnimation",
  "sendMediaGroup",
]);

interface QueueJob {
  method: string;
  payload: unknown;
  scopeKey: string | null;
  chatId: number | null;
  isGroupLike: boolean;
  priority: number;
  dedupeKey: string | null;
  notBefore: number;
  run: () => Promise<unknown>;
  resolves: Array<(value: unknown) => void>;
  rejects: Array<(error: unknown) => void>;
}

function chatActionKey(payload: unknown): string | null {
  const chatId = parseChatId(payload);
  if (chatId === null) {
    return null;
  }

  return `${chatId}:${parseThreadId(payload) ?? 1}`;
}

function priorityFor(method: string): number {
  if (method === "sendChatAction") {
    return PRIORITY_CHAT_ACTION;
  }

  if (method === "editMessageText") {
    return PRIORITY_STREAM_EDIT;
  }

  return PRIORITY_INTERACTIVE;
}

function isEditMessageJob(job: QueueJob): boolean {
  return job.method === "editMessageText";
}

function isChatActionJob(job: QueueJob): boolean {
  return job.method === "sendChatAction";
}

function getPerChatIntervalMs(job: QueueJob): number {
  if (isEditMessageJob(job)) {
    return PER_CHAT_EDIT_INTERVAL_MS;
  }

  if (isChatActionJob(job)) {
    return PER_CHAT_CHAT_ACTION_INTERVAL_MS;
  }

  return PER_CHAT_SEND_INTERVAL_MS;
}

function countsTowardsGroupWindow(job: QueueJob): boolean {
  return !isEditMessageJob(job) && !isChatActionJob(job);
}

function parseMessageId(payload: unknown): number | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const value = Reflect.get(payload, "message_id");
  return typeof value === "number" ? value : null;
}

function parseChatId(payload: unknown): number | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const value = Reflect.get(payload, "chat_id");
  if (typeof value === "number") {
    return value;
  }

  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

function parseThreadId(payload: unknown): number | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const value = Reflect.get(payload, "message_thread_id");
  return typeof value === "number" ? value : null;
}

function scopeKeyFromPayload(payload: unknown): string | null {
  const chatId = parseChatId(payload);
  if (chatId === null) {
    return null;
  }

  if (chatId > 0) {
    return createScopeKeyFromParams({
      chatId,
      context: "dm",
    });
  }

  const threadId = parseThreadId(payload);
  if (threadId !== null) {
    return createScopeKeyFromParams({
      chatId,
      threadId,
      context: threadId === 1 ? "group-general" : "group-topic",
    });
  }

  return createScopeKeyFromParams({
    chatId,
    context: "group-general",
  });
}

function isGroupLikeChat(chatId: number | null): boolean {
  return chatId !== null && chatId < 0;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }

  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class TelegramRateLimiter {
  private readonly queue: QueueJob[] = [];
  private processing = false;
  private lastGlobalSentAt = 0;
  private readonly lastSentAtByChat = new Map<number, number>();
  private readonly groupWindowByChat = new Map<number, number[]>();
  private readonly penaltyUntilByChat = new Map<number, number>();
  private readonly inFlightChatActions = new Set<string>();
  private readonly maxSleepMs = 250;
  private activeScopeKey: string | null = null;

  private findCoalescibleEditIndex(payload: unknown): number {
    const scopeKey = scopeKeyFromPayload(payload);
    const messageId = parseMessageId(payload);
    if (!scopeKey || messageId === null) {
      return -1;
    }

    for (let index = this.queue.length - 1; index >= 0; index--) {
      const job = this.queue[index];
      if (!isEditMessageJob(job) || job.scopeKey !== scopeKey) {
        continue;
      }

      if (parseMessageId(job.payload) === messageId) {
        return index;
      }
    }

    return -1;
  }

  setActiveScopeKey(scopeKey: string | null): void {
    this.activeScopeKey = scopeKey;
  }

  private async executeWithRetryAfter<T>(method: string, run: () => Promise<T>): Promise<T> {
    while (true) {
      try {
        const result = await run();
        // grammY rate-limit transformers sit below Api.callApi(), so a
        // Telegram 429 arrives as a raw { ok: false, error_code: 429 } response
        // rather than a thrown GrammyError. Handle both shapes.
        const retryAfterMs = getTelegramRetryAfterMs(result);
        if (!retryAfterMs) {
          return result;
        }

        const delayMs = retryAfterMs + 100;
        logger.info(`[RateLimiter] Telegram rate limit for ${method}; retry in ${delayMs}ms`);
        await sleep(delayMs);
      } catch (error) {
        const retryAfterMs = getTelegramRetryAfterMs(error);
        if (!retryAfterMs) {
          throw error;
        }

        const delayMs = retryAfterMs + 100;
        logger.info(`[RateLimiter] Telegram rate limit for ${method}; retry in ${delayMs}ms`);
        await sleep(delayMs);
      }
    }
  }

  enqueue<T>(method: string, payload: unknown, run: () => Promise<T>): Promise<T> {
    if (!RATE_LIMITED_METHODS.has(method)) {
      return this.executeWithRetryAfter(method, run);
    }

    const promise = new Promise<unknown>((resolve, reject) => {
      if (method === "editMessageText") {
        const existingIndex = this.findCoalescibleEditIndex(payload);
        if (existingIndex >= 0) {
          const existingJob = this.queue[existingIndex];
          existingJob.payload = payload;
          existingJob.run = run as () => Promise<unknown>;
          existingJob.resolves.push(resolve);
          existingJob.rejects.push(reject);
          return;
        }
      }

      const chatId = parseChatId(payload);
      const dedupeKey = method === "sendChatAction" ? chatActionKey(payload) : null;

      // A typing indicator for a chat that already has one queued or in flight
      // adds nothing: Telegram only shows it for a few seconds anyway.
      if (dedupeKey !== null) {
        const duplicate =
          this.inFlightChatActions.has(dedupeKey) ||
          this.queue.some((queued) => queued.dedupeKey === dedupeKey);
        if (duplicate) {
          resolve(undefined);
          return;
        }
      }

      const job: QueueJob = {
        method,
        payload,
        scopeKey: scopeKeyFromPayload(payload),
        chatId,
        isGroupLike: isGroupLikeChat(chatId),
        priority: priorityFor(method),
        dedupeKey,
        notBefore: 0,
        run: run as () => Promise<unknown>,
        resolves: [resolve],
        rejects: [reject],
      };

      this.queue.push(job);
      if (this.queue.length > 25) {
        logger.debug(`[RateLimiter] Outbound queue depth=${this.queue.length}`);
      }

      this.ensureProcessing();
    });
    return promise as Promise<T>;
  }

  private ensureProcessing(): void {
    if (this.processing) {
      return;
    }

    this.processing = true;
    void this.processLoop();
  }

  private findNextIndex(now: number): { index: number; waitMs: number } {
    let prioritizedReadyIndex = -1;
    let firstReadyIndex = -1;
    let minWaitMs = Number.POSITIVE_INFINITY;
    let minWaitIndex = 0;
    const seenScopeKeys = new Set<string>();

    for (let index = 0; index < this.queue.length; index++) {
      const job = this.queue[index];

      // Keep strict in-order delivery per scope.
      // If a scope already has an earlier queued job, skip later jobs for the same scope
      // until the head-of-line job is processed.
      if (job.scopeKey) {
        if (seenScopeKeys.has(job.scopeKey)) {
          continue;
        }

        seenScopeKeys.add(job.scopeKey);
      }

      const waitMs = this.getWaitMs(job, now);

      if (waitMs <= 0) {
        // Highest priority wins; the scope the user is currently writing in
        // breaks ties, then the queue order.
        const isActiveScope = Boolean(this.activeScopeKey && job.scopeKey === this.activeScopeKey);
        const better =
          prioritizedReadyIndex < 0 ||
          job.priority > this.queue[prioritizedReadyIndex].priority ||
          (job.priority === this.queue[prioritizedReadyIndex].priority &&
            isActiveScope &&
            this.queue[prioritizedReadyIndex].scopeKey !== this.activeScopeKey);

        if (better) {
          prioritizedReadyIndex = index;
        }

        if (firstReadyIndex < 0) {
          firstReadyIndex = index;
        }

        continue;
      }

      if (waitMs < minWaitMs) {
        minWaitMs = waitMs;
        minWaitIndex = index;
      }
    }

    if (prioritizedReadyIndex >= 0) {
      return { index: prioritizedReadyIndex, waitMs: 0 };
    }

    if (firstReadyIndex >= 0) {
      return { index: firstReadyIndex, waitMs: 0 };
    }

    return {
      index: minWaitIndex,
      waitMs: Number.isFinite(minWaitMs) ? Math.max(1, minWaitMs) : 1,
    };
  }

  private pruneGroupWindow(chatId: number, now: number): number[] {
    const current = this.groupWindowByChat.get(chatId) ?? [];
    const pruned = current.filter((ts) => now - ts < GROUP_WINDOW_MS);
    this.groupWindowByChat.set(chatId, pruned);
    return pruned;
  }

  private getWaitMs(job: QueueJob, now: number = Date.now()): number {
    const waits: number[] = [];

    waits.push(job.notBefore - now);

    waits.push(this.lastGlobalSentAt + GLOBAL_MIN_INTERVAL_MS - now);

    if (job.chatId !== null) {
      const lastPerChat = this.lastSentAtByChat.get(job.chatId) ?? 0;
      waits.push(lastPerChat + getPerChatIntervalMs(job) - now);
    }

    if (job.isGroupLike && job.chatId !== null && countsTowardsGroupWindow(job)) {
      const timestamps = this.pruneGroupWindow(job.chatId, now);
      if (timestamps.length >= GROUP_LIMIT_PER_WINDOW) {
        waits.push(timestamps[0] + GROUP_WINDOW_MS - now);
      }
    }

    // After a 429 the chat is under flood control. Waiting anything less just
    // buys another rejection, so hold bulk traffic (stream edits, typing
    // indicators) until the penalty expires and leave the budget to replies.
    if (job.priority < PRIORITY_INTERACTIVE && job.chatId !== null) {
      const penaltyUntil = this.penaltyUntilByChat.get(job.chatId) ?? 0;
      if (penaltyUntil > now) {
        waits.push(penaltyUntil - now);
      }
    }

    return Math.max(0, ...waits);
  }

  private markSent(job: QueueJob): void {
    const now = Date.now();
    this.lastGlobalSentAt = now;

    if (job.chatId !== null) {
      this.lastSentAtByChat.set(job.chatId, now);
    }

    if (job.isGroupLike && job.chatId !== null && countsTowardsGroupWindow(job)) {
      const timestamps = this.pruneGroupWindow(job.chatId, now);
      timestamps.push(now);
      this.groupWindowByChat.set(job.chatId, timestamps);
    }
  }

  private scheduleRetry(job: QueueJob, retryAfterMs: number): "retry" {
    const delayMs = retryAfterMs + 100;
    job.notBefore = Date.now() + delayMs;
    if (job.chatId !== null) {
      this.penaltyUntilByChat.set(job.chatId, Date.now() + delayMs);
    }
    logger.info(`[RateLimiter] Telegram rate limit for ${job.method}; retry in ${delayMs}ms`);
    return "retry";
  }

  private async executeJob(job: QueueJob): Promise<"done" | "retry"> {
    if (job.dedupeKey !== null) {
      this.inFlightChatActions.add(job.dedupeKey);
    }

    try {
      const result = await job.run();
      // Transformers see the raw Bot API response, not a GrammyError: a 429
      // is returned as { ok: false, error_code: 429, ... }. Retry it here —
      // catching only thrown errors let every real flood-control 429 through
      // to the caller, which reported it as a failed download.
      const retryAfterMs = getTelegramRetryAfterMs(result);
      if (retryAfterMs) {
        return this.scheduleRetry(job, retryAfterMs);
      }

      const failed = typeof result === "object" && result !== null && Reflect.get(result, "ok") === false;
      if (!failed) {
        this.markSent(job);
      }
      for (const resolve of job.resolves) {
        resolve(result);
      }
      return "done";
    } catch (error) {
      const retryAfterMs = getTelegramRetryAfterMs(error);
      if (!retryAfterMs) {
        for (const reject of job.rejects) {
          reject(error);
        }
        return "done";
      }

      return this.scheduleRetry(job, retryAfterMs);
    } finally {
      if (job.dedupeKey !== null) {
        this.inFlightChatActions.delete(job.dedupeKey);
      }
    }
  }

  private requeueRetryJob(job: QueueJob): void {
    if (!job.scopeKey) {
      this.queue.push(job);
      return;
    }

    const sameScopeIndex = this.queue.findIndex((queued) => queued.scopeKey === job.scopeKey);
    if (sameScopeIndex < 0) {
      this.queue.push(job);
      return;
    }

    this.queue.splice(sameScopeIndex, 0, job);
  }

  private async processLoop(): Promise<void> {
    try {
      while (this.queue.length > 0) {
        const now = Date.now();
        const selection = this.findNextIndex(now);
        if (selection.waitMs > 0) {
          // Never sleep for the whole wait: a reply enqueued while a bulk job
          // is parked behind the group window would otherwise sit unexamined
          // until that window ends (up to 60 s).
          await sleep(Math.min(selection.waitMs, this.maxSleepMs));
          continue;
        }

        const index = selection.index;
        const [job] = this.queue.splice(index, 1);
        const outcome = await this.executeJob(job);
        if (outcome === "retry") {
          this.requeueRetryJob(job);
        }
      }
    } finally {
      this.processing = false;
      if (this.queue.length > 0) {
        this.ensureProcessing();
      }
    }
  }
}
