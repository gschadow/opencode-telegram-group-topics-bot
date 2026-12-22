import { describe, expect, it, vi } from "vitest";
import { TelegramRateLimiter } from "../../src/bot/telegram-rate-limiter.js";

function createRetryAfterError(seconds: number): { parameters: { retry_after: number } } {
  return {
    parameters: {
      retry_after: seconds,
    },
  };
}

describe("bot/telegram-rate-limiter", () => {
  it("keeps in-order delivery for same scope after retry", async () => {
    vi.useFakeTimers();

    const limiter = new TelegramRateLimiter();
    const executionOrder: string[] = [];
    let firstJobAttempt = 0;

    const firstJob = limiter.enqueue(
      "sendMessage",
      {
        chat_id: -1001,
        message_thread_id: 77,
      },
      async () => {
        firstJobAttempt += 1;
        executionOrder.push(`first-${firstJobAttempt}`);

        if (firstJobAttempt === 1) {
          throw createRetryAfterError(1);
        }

        return "first-ok";
      },
    );

    const secondJob = limiter.enqueue(
      "sendMessage",
      {
        chat_id: -1001,
        message_thread_id: 77,
      },
      async () => {
        executionOrder.push("second");
        return "second-ok";
      },
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(executionOrder).toEqual(["first-1"]);

    await vi.advanceTimersByTimeAsync(3_000);
    await Promise.all([firstJob, secondJob]);

    expect(executionOrder).toEqual(["first-1", "first-2", "second"]);

    vi.useRealTimers();
  });

  it("coalesces queued edits for the same message without changing queue order", async () => {
    vi.useFakeTimers();

    const limiter = new TelegramRateLimiter();
    const executionOrder: string[] = [];

    const primeJob = limiter.enqueue(
      "sendMessage",
      {
        chat_id: -1001,
        message_thread_id: 77,
      },
      async () => {
        executionOrder.push("prime");
        return "prime-ok";
      },
    );

    await vi.advanceTimersByTimeAsync(0);
    await primeJob;

    const firstEditJob = limiter.enqueue(
      "editMessageText",
      {
        chat_id: -1001,
        message_thread_id: 77,
        message_id: 10,
      },
      async () => {
        executionOrder.push("edit-1");
        return "edit-1-ok";
      },
    );

    const fileJob = limiter.enqueue(
      "sendDocument",
      {
        chat_id: -1001,
        message_thread_id: 77,
      },
      async () => {
        executionOrder.push("file");
        return "file-ok";
      },
    );

    const secondEditJob = limiter.enqueue(
      "editMessageText",
      {
        chat_id: -1001,
        message_thread_id: 77,
        message_id: 10,
      },
      async () => {
        executionOrder.push("edit-2");
        return "edit-2-ok";
      },
    );

    await vi.advanceTimersByTimeAsync(3_000);
    await Promise.all([firstEditJob, secondEditJob, fileJob]);

    expect(executionOrder).toEqual(["prime", "edit-2", "file"]);

    vi.useRealTimers();
  });

  it("enqueues a new edit after an in-flight edit instead of coalescing it", async () => {
    vi.useFakeTimers();

    const limiter = new TelegramRateLimiter();
    const executionOrder: string[] = [];
    const firstEditGateControl: { release: (() => void) | null } = { release: null };
    const firstEditGate = new Promise<void>((resolve) => {
      firstEditGateControl.release = resolve;
    });

    const firstEditJob = limiter.enqueue(
      "editMessageText",
      {
        chat_id: -1001,
        message_thread_id: 77,
        message_id: 10,
      },
      async () => {
        executionOrder.push("edit-1");
        await firstEditGate;
        return "edit-1-ok";
      },
    );

    await vi.advanceTimersByTimeAsync(0);

    const fileJob = limiter.enqueue(
      "sendDocument",
      {
        chat_id: -1001,
        message_thread_id: 77,
      },
      async () => {
        executionOrder.push("file");
        return "file-ok";
      },
    );

    const secondEditJob = limiter.enqueue(
      "editMessageText",
      {
        chat_id: -1001,
        message_thread_id: 77,
        message_id: 10,
      },
      async () => {
        executionOrder.push("edit-2");
        return "edit-2-ok";
      },
    );

    const release = firstEditGateControl.release;
    if (typeof release === "function") {
      release();
    }

    await vi.advanceTimersByTimeAsync(3_000);
    await Promise.all([firstEditJob, fileJob, secondEditJob]);

    expect(executionOrder).toEqual(["edit-1", "file", "edit-2"]);

    vi.useRealTimers();
  });

  it("does not let frequent edits exhaust the group send window", async () => {
    vi.useFakeTimers();

    const limiter = new TelegramRateLimiter();
    const executionOrder: string[] = [];

    for (let index = 0; index < 20; index++) {
      limiter.enqueue(
        "editMessageText",
        {
          chat_id: -1001,
          message_thread_id: 77,
          message_id: 10,
        },
        async () => {
          executionOrder.push(`edit-${index}`);
          return `edit-${index}-ok`;
        },
      );
    }

    const finalSend = limiter.enqueue(
      "sendMessage",
      {
        chat_id: -1001,
        message_thread_id: 77,
      },
      async () => {
        executionOrder.push("final-send");
        return "final-ok";
      },
    );

    await vi.advanceTimersByTimeAsync(10_000);
    await finalSend;

    expect(executionOrder).toContain("final-send");

    vi.useRealTimers();
  });

  it("waits for the full Telegram retry_after duration", async () => {
    vi.useFakeTimers();

    const limiter = new TelegramRateLimiter();
    const executionOrder: string[] = [];
    let attempts = 0;

    const job = limiter.enqueue(
      "sendDocument",
      {
        chat_id: -1001,
        message_thread_id: 77,
      },
      async () => {
        attempts += 1;
        executionOrder.push(`attempt-${attempts}`);
        if (attempts === 1) {
          throw createRetryAfterError(23);
        }

        return "ok";
      },
    );

    await vi.advanceTimersByTimeAsync(10_000);
    expect(executionOrder).toEqual(["attempt-1"]);

    await vi.advanceTimersByTimeAsync(13_500);
    await expect(job).resolves.toBe("ok");
    expect(executionOrder).toEqual(["attempt-1", "attempt-2"]);

    vi.useRealTimers();
  });

  it("retries retry_after for non-queued Telegram methods too", async () => {
    vi.useFakeTimers();

    const limiter = new TelegramRateLimiter();
    const executionOrder: string[] = [];
    let attempts = 0;

    const job = limiter.enqueue(
      "deleteMessage",
      {
        chat_id: -1001,
        message_id: 99,
      },
      async () => {
        attempts += 1;
        executionOrder.push(`attempt-${attempts}`);
        if (attempts === 1) {
          throw createRetryAfterError(2);
        }

        return "ok";
      },
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(executionOrder).toEqual(["attempt-1"]);

    await vi.advanceTimersByTimeAsync(1_500);
    await expect(job).resolves.toBe("ok");
    expect(executionOrder).toEqual(["attempt-1", "attempt-2"]);

    vi.useRealTimers();
  });

  it("retries a 429 that carries retry_after only in the description", async () => {
    vi.useFakeTimers();

    const limiter = new TelegramRateLimiter();
    const executionOrder: string[] = [];
    let attempts = 0;

    const job = limiter.enqueue(
      "sendMessage",
      {
        chat_id: -1001,
        message_thread_id: 77,
      },
      async () => {
        attempts += 1;
        executionOrder.push(`attempt-${attempts}`);
        if (attempts === 1) {
          throw {
            error_code: 429,
            description: "Too Many Requests: retry after 27",
          };
        }

        return "ok";
      },
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(executionOrder).toEqual(["attempt-1"]);

    await vi.advanceTimersByTimeAsync(27_500);
    await expect(job).resolves.toBe("ok");
    expect(executionOrder).toEqual(["attempt-1", "attempt-2"]);

    vi.useRealTimers();
  });

  it("holds stream edits during a flood-control penalty so replies go first", async () => {
    vi.useFakeTimers();

    const limiter = new TelegramRateLimiter();
    const order: string[] = [];
    let attempts = 0;

    const failing = limiter.enqueue(
      "sendMessage",
      { chat_id: -1001, message_thread_id: 10 },
      async () => {
        attempts += 1;
        order.push(`first-${attempts}`);
        if (attempts === 1) {
          throw { error_code: 429, description: "Too Many Requests: retry after 3" };
        }
        return "ok";
      },
    );

    await vi.advanceTimersByTimeAsync(50);
    expect(order).toEqual(["first-1"]);

    const edit = limiter.enqueue(
      "editMessageText",
      { chat_id: -1001, message_id: 42 },
      async () => {
        order.push("edit");
        return "ok";
      },
    );
    const reply = limiter.enqueue(
      "sendMessage",
      { chat_id: -1001, message_thread_id: 11 },
      async () => {
        order.push("reply");
        return "ok";
      },
    );

    await vi.advanceTimersByTimeAsync(1_200);
    expect(order).toContain("reply");
    expect(order).not.toContain("edit");

    await vi.advanceTimersByTimeAsync(3_000);
    await Promise.all([failing, edit, reply]);
    expect(order.indexOf("edit")).toBeGreaterThan(order.indexOf("reply"));

    vi.useRealTimers();
  });

  it("throttles and coalesces typing indicators per chat", async () => {
    vi.useFakeTimers();

    const limiter = new TelegramRateLimiter();
    let chatActions = 0;

    const first = limiter.enqueue(
      "sendChatAction",
      { chat_id: -1001, message_thread_id: 77, action: "typing" },
      async () => {
        chatActions += 1;
        return "ok";
      },
    );
    // Identical action while one is already running: dropped, not sent twice.
    const duplicate = limiter.enqueue(
      "sendChatAction",
      { chat_id: -1001, message_thread_id: 77, action: "typing" },
      async () => {
        chatActions += 1;
        return "ok";
      },
    );

    await vi.advanceTimersByTimeAsync(0);
    await expect(duplicate).resolves.toBeUndefined();
    await expect(first).resolves.toBe("ok");
    expect(chatActions).toBe(1);

    await vi.advanceTimersByTimeAsync(2_000);

    const second = limiter.enqueue(
      "sendChatAction",
      { chat_id: -1001, message_thread_id: 77, action: "typing" },
      async () => {
        chatActions += 1;
        return "ok";
      },
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(chatActions).toBe(1);

    await vi.advanceTimersByTimeAsync(2_500);
    await expect(second).resolves.toBe("ok");
    expect(chatActions).toBe(2);

    vi.useRealTimers();
  });

  it("retries a raw grammY 429 response returned by the transformer chain", async () => {
    vi.useFakeTimers();

    const limiter = new TelegramRateLimiter();
    const order: string[] = [];
    let attempts = 0;

    // grammY transformers sit below Api.callApi(): a 429 arrives as a raw
    // response object with ok:false, not as a thrown GrammyError.
    const job = limiter.enqueue(
      "sendMessage",
      { chat_id: -1001, message_thread_id: 77 },
      async () => {
        attempts += 1;
        order.push(`attempt-${attempts}`);
        if (attempts === 1) {
          return {
            ok: false,
            error_code: 429,
            description: "Too Many Requests: retry after 22",
            parameters: { retry_after: 22 },
          };
        }
        return { ok: true, result: { message_id: 1 } };
      },
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(order).toEqual(["attempt-1"]);

    await vi.advanceTimersByTimeAsync(22_500);
    await expect(job).resolves.toEqual({ ok: true, result: { message_id: 1 } });
    expect(order).toEqual(["attempt-1", "attempt-2"]);

    vi.useRealTimers();
  });

  it("retries a raw grammY 429 for non-queued Telegram methods", async () => {
    vi.useFakeTimers();

    const limiter = new TelegramRateLimiter();
    const order: string[] = [];
    let attempts = 0;

    const job = limiter.enqueue(
      "editGeneralForumTopic",
      { chat_id: -1001, name: "Session Control" },
      async () => {
        attempts += 1;
        order.push(`attempt-${attempts}`);
        if (attempts === 1) {
          return {
            ok: false,
            error_code: 429,
            description: "Too Many Requests: retry after 5",
            parameters: { retry_after: 5 },
          };
        }
        return { ok: true, result: true };
      },
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(order).toEqual(["attempt-1"]);

    await vi.advanceTimersByTimeAsync(5_500);
    await expect(job).resolves.toEqual({ ok: true, result: true });
    expect(order).toEqual(["attempt-1", "attempt-2"]);

    vi.useRealTimers();
  });
});
