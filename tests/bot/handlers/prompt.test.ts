import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Context } from "grammy";
import { consumePromptResponseMode, processUserPrompt } from "../../../src/bot/handlers/prompt.js";
import { handlePromptRetryCallback } from "../../../src/bot/handlers/prompt-retry.js";
import { clearFailedPromptsForTests } from "../../../src/bot/failed-prompt-store.js";
import { t } from "../../../src/i18n/index.js";

const mocked = vi.hoisted(() => ({
  getCurrentProjectMock: vi.fn(),
  isTtsEnabledMock: vi.fn(),
  getScheduledTaskTopicByChatAndThreadMock: vi.fn(),
  getCurrentSessionMock: vi.fn(),
  getStoredAgentMock: vi.fn(),
  getStoredModelMock: vi.fn(),
  getTopicBindingByScopeKeyMock: vi.fn(),
  safeBackgroundTaskMock: vi.fn(),
  sessionStatusMock: vi.fn(),
  sessionPromptAsyncMock: vi.fn(),
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeClient: {
    session: {
      status: mocked.sessionStatusMock,
      create: vi.fn(),
      promptAsync: mocked.sessionPromptAsyncMock,
    },
  },
}));

vi.mock("../../../src/session/manager.js", () => ({
  clearSession: vi.fn(),
  getCurrentSession: mocked.getCurrentSessionMock,
  setCurrentSession: vi.fn(),
}));

vi.mock("../../../src/session/cache-manager.js", () => ({
  ingestSessionInfoForCache: vi.fn(),
  __resetSessionDirectoryCacheForTests: vi.fn(),
}));

vi.mock("../../../src/settings/manager.js", () => ({
  getCurrentProject: mocked.getCurrentProjectMock,
  isTtsEnabled: mocked.isTtsEnabledMock,
}));

vi.mock("../../../src/agent/manager.js", () => ({
  getStoredAgent: mocked.getStoredAgentMock,
  resolveProjectAgent: vi.fn(async (agent: string) => agent),
}));

vi.mock("../../../src/model/session-state.js", () => ({
  // The session owns the model/agent; the bot only reports them.
  readSessionModel: mocked.getStoredModelMock,
  readSessionAgent: vi.fn(async () => "builder"),
  readScopeSessionModel: mocked.getStoredModelMock,
}));

vi.mock("../../../src/variant/manager.js", () => ({
  formatVariantForButton: vi.fn(),
}));

vi.mock("../../../src/bot/utils/keyboard.js", () => ({
  createMainKeyboard: vi.fn(),
}));

vi.mock("../../../src/keyboard/manager.js", () => ({
  keyboardManager: {
    initialize: vi.fn(),
    getContextInfo: vi.fn(),
  },
}));

vi.mock("../../../src/pinned/manager.js", () => ({
  pinnedMessageManager: {
    isInitialized: vi.fn(),
    initialize: vi.fn(),
    onSessionChange: vi.fn(),
    getContextLimit: vi.fn(),
    refreshContextLimit: vi.fn(),
    getContextInfo: vi.fn(),
    getState: vi.fn(() => ({ messageId: null })),
  },
}));

vi.mock("../../../src/summary/aggregator.js", () => ({
  summaryAggregator: {
    setSession: vi.fn(),
    clear: vi.fn(),
  },
}));

vi.mock("../../../src/interaction/manager.js", () => ({
  interactionManager: {
    getSnapshot: vi.fn(),
    clear: vi.fn(),
  },
}));

vi.mock("../../../src/interaction/cleanup.js", () => ({
  clearAllInteractionState: vi.fn(),
}));

vi.mock("../../../src/utils/safe-background-task.js", () => ({
  safeBackgroundTask: mocked.safeBackgroundTaskMock,
}));

vi.mock("../../../src/utils/error-format.js", () => ({
  formatErrorDetails: vi.fn(),
}));

vi.mock("../../../src/utils/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("../../../src/bot/scope.js", () => ({
  GLOBAL_SCOPE_KEY: "global",
  SCOPE_CONTEXT: {
    GROUP_TOPIC: "group-topic",
  },
  getScopeFromContext: vi.fn((ctx: Context) => ({
    key: "-100123:555",
    context: "group-topic",
    threadId: ctx.message?.message_thread_id ?? null,
  })),
  getThreadSendOptions: vi.fn((threadId: number | null) =>
    threadId === null ? {} : { message_thread_id: threadId },
  ),
}));

vi.mock("../../../src/bot/constants.js", () => ({
  BOT_I18N_KEY: {
    TOPIC_UNBOUND: "topic.unbound",
  },
  CHAT_TYPE: {
    PRIVATE: "private",
  },
}));

vi.mock("../../../src/interaction/constants.js", () => ({
  INTERACTION_CLEAR_REASON: {
    SESSION_MISMATCH_RESET: "session_mismatch_reset",
  },
}));

vi.mock("../../../src/topic/manager.js", () => ({
  getTopicBindingByScopeKey: mocked.getTopicBindingByScopeKeyMock,
}));

vi.mock("../../../src/scheduled-task/store.js", () => ({
  getScheduledTaskTopicByChatAndThread: mocked.getScheduledTaskTopicByChatAndThreadMock,
}));

function createContext(): Context {
  return {
    chat: {
      id: -100123,
      type: "supergroup",
      title: "Test Group",
    },
    from: {
      id: 42,
      first_name: "Gunther",
      last_name: "Schadow",
      username: "gschadow",
    },
    message: {
      text: "Test",
      message_thread_id: 555,
    },
    reply: vi.fn().mockResolvedValue(undefined),
  } as unknown as Context;
}

describe("bot/handlers/prompt", () => {
  beforeEach(() => {
    mocked.getCurrentProjectMock.mockReset();
    mocked.isTtsEnabledMock.mockReset();
    mocked.getScheduledTaskTopicByChatAndThreadMock.mockReset();
    mocked.getCurrentSessionMock.mockReset();
    mocked.getStoredAgentMock.mockReset();
    mocked.getStoredModelMock.mockReset();
    mocked.getTopicBindingByScopeKeyMock.mockReset();
    mocked.safeBackgroundTaskMock.mockReset();
    mocked.sessionStatusMock.mockReset();
    mocked.sessionPromptAsyncMock.mockReset();
    clearFailedPromptsForTests();

    mocked.getCurrentProjectMock.mockReturnValue({ id: "project-1", worktree: "/repo/app" });
    mocked.isTtsEnabledMock.mockReturnValue(false);
    mocked.getCurrentSessionMock.mockReturnValue({
      id: "session-1",
      title: "Session",
      directory: "/repo/app",
    });
    mocked.getStoredAgentMock.mockReturnValue("builder");
    mocked.getStoredModelMock.mockReturnValue({
      providerID: "openai",
      modelID: "gpt-5",
      variant: "fast",
    });
    mocked.getTopicBindingByScopeKeyMock.mockReturnValue({ sessionId: "session-1" });
    mocked.sessionStatusMock.mockResolvedValue({
      data: { "session-1": { type: "idle" } },
      error: null,
    });
    mocked.sessionPromptAsyncMock.mockResolvedValue({ error: null });
    mocked.safeBackgroundTaskMock.mockImplementation(
      async ({
        task,
        onSuccess,
        onError,
      }: {
        task: () => Promise<unknown>;
        onSuccess?: (value: unknown) => void | Promise<void>;
        onError?: (error: unknown) => void | Promise<void>;
      }) => {
        try {
          const value = await task();
          if (onSuccess) {
            await onSuccess(value);
          }
        } catch (error) {
          if (onError) {
            await onError(error);
          }
        }
      },
    );
  });

  it("blocks prompt text in scheduled task output topics with better guidance", async () => {
    mocked.getScheduledTaskTopicByChatAndThreadMock.mockResolvedValue({
      chatId: -100123,
      projectId: "project-1",
      projectWorktree: "/repo/app",
      threadId: 555,
      topicName: "⏰ Scheduled Task Output",
      createdAt: "2026-03-26T00:00:00.000Z",
      updatedAt: "2026-03-26T00:00:00.000Z",
    });

    const ctx = createContext();
    const result = await processUserPrompt(ctx, "Test", {
      bot: {} as Bot<Context>,
      ensureEventSubscription: vi.fn(),
    });

    expect(result).toBe(false);
    expect(ctx.reply).toHaveBeenCalledWith(t("task.output_topic_blocked"), {
      message_thread_id: 555,
    });
    expect(mocked.getCurrentProjectMock).not.toHaveBeenCalled();
  });

  it("submits prompts directly while the session is busy (mid-turn injection)", async () => {
    mocked.getScheduledTaskTopicByChatAndThreadMock.mockResolvedValue(null);
    mocked.sessionStatusMock.mockResolvedValue({
      data: { "session-1": { type: "busy" } },
      error: null,
    });

    const ctx = createContext();
    const bot = {
      api: {
        sendMessage: vi.fn().mockResolvedValue(undefined),
      },
    } as unknown as Bot<Context>;

    const result = await processUserPrompt(
      ctx,
      "Test",
      {
        bot,
        ensureEventSubscription: vi.fn(),
      },
      [],
      { responseMode: "text_and_tts" },
    );

    expect(result).toBe(true);
    expect(ctx.reply).not.toHaveBeenCalledWith(t("bot.session_queued", { position: "1" }));
    expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith({
      sessionID: "session-1",
      directory: "/repo/app",
      parts: [
        {
          type: "text",
          text: '[Telegram] Gunther Schadow (@gschadow) says through group "Test Group", chat id -100123, thread 555. Your reply in this session is delivered to this Telegram chat automatically — answer normally; do not resend it with telegram_send_text (attachments use telegram_send_file).\n\nTest',
        },
      ],
    });
    expect(consumePromptResponseMode("session-1")).toBe("text_and_tts");
  });

  it("uses TTS response mode by default when the scope setting is enabled", async () => {
    mocked.getScheduledTaskTopicByChatAndThreadMock.mockResolvedValue(null);
    mocked.isTtsEnabledMock.mockReturnValue(true);

    const ctx = createContext();

    await processUserPrompt(ctx, "Test", {
      bot: {} as Bot<Context>,
      ensureEventSubscription: vi.fn(),
    });

    expect(consumePromptResponseMode("session-1")).toBe("text_and_tts");
    expect(mocked.isTtsEnabledMock).toHaveBeenCalledWith();
  });

  it("names stored attachments in the prompt so later turns can retrieve them", async () => {
    mocked.getScheduledTaskTopicByChatAndThreadMock.mockResolvedValue(null);

    const ctx = createContext();
    await processUserPrompt(
      ctx,
      "Look at this",
      {
        bot: {} as Bot<Context>,
        ensureEventSubscription: vi.fn(),
      },
      [{ type: "file", mime: "image/jpeg", filename: "photo.jpg", url: "data:image/jpeg;base64,AAAA" }],
    );

    const request = mocked.sessionPromptAsyncMock.mock.calls.at(-1)?.[0];
    expect(request.parts[0]).toEqual(
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining("Look at this"),
      }),
    );
    expect(request.parts[0].text).toContain("[Attachment: photo.jpg (image/jpeg)");
    expect(request.parts[0].text).toContain("telegram_session_media");
    expect(request.parts[1]).toMatchObject({ type: "file", mime: "image/jpeg" });
  });

  it("tells the agent a voice note is already transcribed instead of naming it as a pending attachment", async () => {
    mocked.getScheduledTaskTopicByChatAndThreadMock.mockResolvedValue(null);

    const ctx = createContext();
    await processUserPrompt(
      ctx,
      "Check the FDA emails",
      {
        bot: {} as Bot<Context>,
        ensureEventSubscription: vi.fn(),
      },
      [{ type: "file", mime: "audio/ogg", filename: "file_943.ogg", url: "data:audio/ogg;base64,AAAA" }],
    );

    const request = mocked.sessionPromptAsyncMock.mock.calls.at(-1)?.[0];
    expect(request.parts[0].text).toContain("already transcribed");
    expect(request.parts[0].text).toContain("Do not transcribe it again");
    expect(request.parts[0].text).not.toContain("[Attachment: file_943.ogg");
  });

  it("keeps a failed prompt and retries the same payload from the Retry button", async () => {
    mocked.getScheduledTaskTopicByChatAndThreadMock.mockResolvedValue(null);
    mocked.sessionPromptAsyncMock.mockResolvedValueOnce({
      error: new Error("UnexpectedStatus: 500"),
    });
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 1 });
    const bot = { api: { sendMessage } } as unknown as Bot<Context>;
    const ctx = createContext();

    await processUserPrompt(ctx, "Recovered voice transcript", {
      bot,
      ensureEventSubscription: vi.fn(),
    });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [chatId, errorText, options] = sendMessage.mock.calls[0];
    expect(chatId).toBe(-100123);
    expect(errorText).toContain("kept the message");
    const button = options.reply_markup.inline_keyboard[0][0];
    expect(button.callback_data).toMatch(/^rp:[0-9a-f]+$/);
    const firstOptions = mocked.sessionPromptAsyncMock.mock.calls[0][0];

    mocked.sessionPromptAsyncMock.mockResolvedValueOnce({ error: null });
    const answerCallbackQuery = vi.fn().mockResolvedValue(undefined);
    const callbackCtx = {
      callbackQuery: { data: button.callback_data },
      answerCallbackQuery,
      chat: ctx.chat,
      from: ctx.from,
    } as unknown as Context;
    const handled = await handlePromptRetryCallback(callbackCtx);

    expect(handled).toBe(true);
    expect(answerCallbackQuery).toHaveBeenCalledWith({
      text: t("bot.prompt_retry_started"),
    });
    expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledTimes(2);
    expect(mocked.sessionPromptAsyncMock.mock.calls[1][0]).toEqual(firstOptions);
  });

  it("expires the Retry button after it was used once", async () => {
    const answerCallbackQuery = vi.fn().mockResolvedValue(undefined);
    const callbackCtx = {
      callbackQuery: { data: "rp:deadbeef" },
      answerCallbackQuery,
      chat: { id: -100123, type: "supergroup" },
      from: { id: 42 },
    } as unknown as Context;

    const handled = await handlePromptRetryCallback(callbackCtx);

    expect(handled).toBe(true);
    expect(answerCallbackQuery).toHaveBeenCalledWith({
      text: t("bot.prompt_retry_expired"),
    });
  });

  it("prepends the sender origin header to the prompt text", async () => {
    mocked.getScheduledTaskTopicByChatAndThreadMock.mockResolvedValue(null);

    const ctx = createContext();
    await processUserPrompt(ctx, "Show me the picture", {
      bot: {} as Bot<Context>,
      ensureEventSubscription: vi.fn(),
    });

    expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        parts: [
          {
            type: "text",
            text: '[Telegram] Gunther Schadow (@gschadow) says through group "Test Group", chat id -100123, thread 555. Your reply in this session is delivered to this Telegram chat automatically — answer normally; do not resend it with telegram_send_text (attachments use telegram_send_file).\n\nShow me the picture',
          },
        ],
      }),
    );
  });
});
