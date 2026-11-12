import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { sessionsCommand } from "../../../src/bot/commands/sessions.js";
import { interactionManager } from "../../../src/interaction/manager.js";
import { t } from "../../../src/i18n/index.js";

const mocked = vi.hoisted(() => ({
  currentProject: { id: "project-1", worktree: "/repo" } as {
    id: string;
    worktree: string;
    name?: string;
  } | null,
  sessionListMock: vi.fn(),
  sessionGetMock: vi.fn(),
  sessionMessagesMock: vi.fn(),
  createForumTopicMock: vi.fn(),
  setCurrentSessionMock: vi.fn(),
  setCurrentProjectMock: vi.fn(),
  setCurrentAgentMock: vi.fn(),
  registerTopicBindingMock: vi.fn(),
  topicBindingBySessionIdMock: vi.fn(),
  clearInteractionMock: vi.fn(),
  pinnedInitializeMock: vi.fn(),
  pinnedOnSessionChangeMock: vi.fn(),
  pinnedLoadContextMock: vi.fn(),
  pinnedGetContextInfoMock: vi.fn(() => null),
  pinnedGetContextLimitMock: vi.fn(() => 0),
  pinnedRefreshContextLimitMock: vi.fn(),
  keyboardInitializeMock: vi.fn(),
  keyboardGetKeyboardMock: vi.fn(() => ({ inline_keyboard: [] })),
  keyboardUpdateContextMock: vi.fn(),
  keyboardGetContextInfoMock: vi.fn(() => null),
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeClient: {
    session: {
      list: mocked.sessionListMock,
      get: mocked.sessionGetMock,
      messages: mocked.sessionMessagesMock,
    },
  },
}));

vi.mock("../../../src/settings/manager.js", () => ({
  getCurrentProject: vi.fn(() => mocked.currentProject),
  setCurrentProject: mocked.setCurrentProjectMock,
  setCurrentAgent: mocked.setCurrentAgentMock,
  TOPIC_SESSION_STATUS: { ACTIVE: "active", CLOSED: "closed" },
}));

vi.mock("../../../src/session/manager.js", () => ({
  setCurrentSession: mocked.setCurrentSessionMock,
}));

vi.mock("../../../src/summary/aggregator.js", () => ({
  summaryAggregator: { clear: vi.fn(), setSession: vi.fn() },
}));

vi.mock("../../../src/interaction/cleanup.js", () => ({
  clearAllInteractionState: mocked.clearInteractionMock,
}));

vi.mock("../../../src/topic/manager.js", () => ({
  getTopicBindingBySessionId: mocked.topicBindingBySessionIdMock,
  registerTopicSessionBinding: mocked.registerTopicBindingMock,
}));

vi.mock("../../../src/pinned/manager.js", () => ({
  pinnedMessageManager: {
    isInitialized: vi.fn(() => false),
    initialize: mocked.pinnedInitializeMock,
    onSessionChange: mocked.pinnedOnSessionChangeMock,
    loadContextFromHistory: mocked.pinnedLoadContextMock,
    getContextInfo: mocked.pinnedGetContextInfoMock,
    getContextLimit: mocked.pinnedGetContextLimitMock,
    refreshContextLimit: mocked.pinnedRefreshContextLimitMock,
  },
}));

vi.mock("../../../src/keyboard/manager.js", () => ({
  keyboardManager: {
    initialize: mocked.keyboardInitializeMock,
    getKeyboard: mocked.keyboardGetKeyboardMock,
    updateContext: mocked.keyboardUpdateContextMock,
    getContextInfo: mocked.keyboardGetContextInfoMock,
  },
}));

vi.mock("../../../src/agent/manager.js", () => ({
  resolveProjectAgent: vi.fn(async () => "build"),
  getStoredAgent: vi.fn(() => "build"),
}));

vi.mock("../../../src/model/manager.js", () => ({
  getStoredModel: vi.fn(() => ({ providerID: "opencode", modelID: "m", variant: "default" })),
}));

vi.mock("../../../src/variant/manager.js", () => ({
  formatVariantForButton: vi.fn(() => "default"),
}));

vi.mock("../../../src/bot/utils/keyboard.js", () => ({
  createMainKeyboard: vi.fn(() => ({ inline_keyboard: [] })),
}));

vi.mock("../../../src/utils/safe-background-task.js", () => ({
  safeBackgroundTask: vi.fn(),
}));

function session(id: string, title: string, updated = 1_700_000_000_000) {
  return { id, title, directory: "/repo", time: { created: updated, updated } };
}

function createContext(options: { threadId?: number; match: string }): Context {
  return {
    chat: { id: -100123, type: "supergroup", is_forum: true },
    message: { text: `/sessions ${options.match}`, message_thread_id: options.threadId },
    match: options.match,
    reply: vi.fn().mockResolvedValue({ message_id: 5 }),
    deleteMessage: vi.fn().mockResolvedValue(true),
    api: {
      sendMessage: vi.fn().mockResolvedValue({ message_id: 6 }),
      deleteMessage: vi.fn().mockResolvedValue(true),
      editMessageText: vi.fn().mockResolvedValue(true),
      createForumTopic: mocked.createForumTopicMock,
    },
  } as unknown as Context;
}

describe("bot/commands/sessions — keyword search", () => {
  beforeEach(() => {
    interactionManager.clear("test_setup");
    mocked.currentProject = { id: "project-1", worktree: "/repo" };
    mocked.sessionListMock.mockReset();
    mocked.sessionGetMock.mockReset();
    mocked.createForumTopicMock.mockReset();
    mocked.registerTopicBindingMock.mockReset();
    mocked.topicBindingBySessionIdMock.mockReset();
    mocked.topicBindingBySessionIdMock.mockReturnValue(undefined);
  });

  it("searches titles with the query and offers only matching sessions", async () => {
    mocked.sessionListMock.mockResolvedValueOnce({
      data: [session("ses_a", "Jurisprudence study"), session("ses_b", "Jurisprudence gatherer")],
      error: null,
    });

    const ctx = createContext({ threadId: 1, match: "juris" });
    await sessionsCommand(ctx as never);

    expect(mocked.sessionListMock).toHaveBeenCalledWith({
      directory: "/repo",
      search: "juris",
      limit: 25,
      roots: true,
    });

    const [, options] = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      { reply_markup: { inline_keyboard: Array<Array<{ callback_data?: string }>> } },
    ];
    const buttons = options.reply_markup.inline_keyboard.flat();
    expect(buttons.map((button) => button.callback_data)).toEqual([
      "session:ses_a",
      "session:ses_b",
      "inline:cancel:session",
    ]);
    expect(mocked.sessionGetMock).not.toHaveBeenCalled();
    expect(mocked.createForumTopicMock).not.toHaveBeenCalled();
  });

  it("opens a single title match immediately in General", async () => {
    mocked.sessionListMock.mockResolvedValueOnce({
      data: [session("ses_a", "Jurisprudence study")],
      error: null,
    });
    mocked.sessionGetMock.mockResolvedValueOnce({
      data: { id: "ses_a", title: "Jurisprudence study", directory: "/repo" },
      error: null,
    });
    mocked.createForumTopicMock.mockResolvedValueOnce({ message_thread_id: 77 });

    const ctx = createContext({ threadId: 1, match: "juris" });
    await sessionsCommand(ctx as never);

    expect(mocked.createForumTopicMock).toHaveBeenCalledTimes(1);
    expect(mocked.pinnedLoadContextMock).toHaveBeenCalled();
    expect(mocked.registerTopicBindingMock).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "ses_a", threadId: 77 }),
    );

    const texts = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0]);
    expect(texts.some((text) => String(text).includes("t.me/c/123/77"))).toBe(true);
  });

  it("lists matches with topic links inside a topic without switching sessions", async () => {
    mocked.sessionListMock.mockResolvedValueOnce({
      data: [session("ses_a", "Jurisprudence study")],
      error: null,
    });
    mocked.topicBindingBySessionIdMock.mockReturnValue({ chatId: -100123, threadId: 42 });

    const ctx = createContext({ threadId: 42, match: "juris" });
    await sessionsCommand(ctx as never);

    expect(mocked.sessionGetMock).not.toHaveBeenCalled();
    expect(mocked.createForumTopicMock).not.toHaveBeenCalled();

    const text = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(text).toContain("Jurisprudence study");
    expect(text).toContain("t.me/c/123/42");
    expect(text).toContain(t("sessions.search.topic_hint", { query: "juris", project: "—" }));
  });

  it("falls back to other projects when this project has no title match", async () => {
    mocked.sessionListMock.mockImplementation(async (args: { directory?: string; search?: string }) => {
      if (args.search === "juris" && args.directory === "/repo") {
        return { data: [], error: null };
      }
      if (args.search === "juris" && args.directory === undefined) {
        return {
          data: [
            {
              id: "ses_x",
              title: "Jurisprudence elsewhere",
              directory: "/other",
              time: { created: 1, updated: 2 },
            },
          ],
          error: null,
        };
      }
      return { data: [], error: null };
    });

    const ctx = createContext({ threadId: 1, match: "juris" });
    await sessionsCommand(ctx as never);

    expect(mocked.sessionListMock).toHaveBeenCalledWith({
      directory: undefined,
      search: "juris",
      limit: 25,
      roots: true,
    });

    const text = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(text).toContain("/other");
    expect(text).toContain(t("sessions.search.switch_project"));
    expect(mocked.createForumTopicMock).not.toHaveBeenCalled();
  });
});
