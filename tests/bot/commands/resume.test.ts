import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { resumeCommand } from "../../../src/bot/commands/resume.js";
import { t } from "../../../src/i18n/index.js";

const mocked = vi.hoisted(() => ({
  getCurrentSessionMock: vi.fn(),
  statusMock: vi.fn(),
  promptAsyncMock: vi.fn(),
  activatePromptResponseModeMock: vi.fn(),
  getDefaultPromptResponseModeMock: vi.fn(),
}));

vi.mock("../../../src/session/manager.js", () => ({
  getCurrentSession: mocked.getCurrentSessionMock,
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeClient: {
    session: {
      status: mocked.statusMock,
      promptAsync: mocked.promptAsyncMock,
    },
  },
}));

vi.mock("../../../src/bot/handlers/prompt.js", () => ({
  activatePromptResponseMode: mocked.activatePromptResponseModeMock,
  getDefaultPromptResponseMode: mocked.getDefaultPromptResponseModeMock,
}));

function createContext() {
  const reply = vi.fn().mockResolvedValue(undefined);
  return {
    reply,
    chat: { id: -100, type: "supergroup" },
    message: { text: "/resume", message_thread_id: 7 },
  } as unknown as Context & { reply: typeof reply };
}

describe("bot/commands/resume", () => {
  beforeEach(() => {
    mocked.getCurrentSessionMock.mockReset();
    mocked.statusMock.mockReset();
    mocked.promptAsyncMock.mockReset();
    mocked.activatePromptResponseModeMock.mockReset();
    mocked.getDefaultPromptResponseModeMock.mockReset();

    mocked.getCurrentSessionMock.mockReturnValue({
      id: "session-1",
      title: "Session",
      directory: "/repo",
    });
    mocked.getDefaultPromptResponseModeMock.mockReturnValue("text_only");
  });

  it("continues an interrupted turn", async () => {
    const ctx = createContext();
    mocked.statusMock.mockResolvedValue({ data: {}, error: null });
    mocked.promptAsyncMock.mockResolvedValue({ data: undefined, error: null });

    await resumeCommand(ctx as never);

    expect(mocked.activatePromptResponseModeMock).toHaveBeenCalledWith("session-1", "text_only");
    expect(mocked.promptAsyncMock).toHaveBeenCalledWith({
      sessionID: "session-1",
      directory: "/repo",
      parts: [{ type: "text", text: t("resume.prompt") }],
    });
    expect(ctx.reply).toHaveBeenCalledWith(t("resume.sent"), { message_thread_id: 7 });
  });

  it("does not prompt a session that is still running", async () => {
    const ctx = createContext();
    mocked.statusMock.mockResolvedValue({
      data: { "session-1": { type: "running" } },
      error: null,
    });

    await resumeCommand(ctx as never);

    expect(mocked.promptAsyncMock).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(t("resume.already_running"), { message_thread_id: 7 });
  });

  it("explains when no session is selected", async () => {
    const ctx = createContext();
    mocked.getCurrentSessionMock.mockReturnValue(null);

    await resumeCommand(ctx as never);

    expect(mocked.statusMock).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(t("resume.session_not_selected"), {
      message_thread_id: 7,
    });
  });

  it("reports a failed continuation", async () => {
    const ctx = createContext();
    mocked.statusMock.mockResolvedValue({ data: {}, error: null });
    mocked.promptAsyncMock.mockResolvedValue({ data: null, error: { message: "boom" } });

    await resumeCommand(ctx as never);

    expect(ctx.reply).toHaveBeenCalledWith(t("resume.failed"), { message_thread_id: 7 });
  });
});
