import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadLastAssistantMessage,
  loadLastVisibleTurn,
  loadSessionHistoryItems,
} from "../../src/session/history.js";

const mocked = vi.hoisted(() => ({
  sessionMessagesMock: vi.fn(),
}));

vi.mock("../../src/opencode/client.js", () => ({
  opencodeClient: {
    session: {
      messages: mocked.sessionMessagesMock,
    },
  },
}));

type Entry = {
  info: { role: "user" | "assistant"; summary?: boolean; time?: { created: number } };
  parts: Array<{ type: string; text?: string }>;
};

function message(
  role: "user" | "assistant",
  text: string,
  created: number,
  extra: { summary?: boolean } = {},
): Entry {
  return {
    info: { role, time: { created }, ...(extra.summary ? { summary: true } : {}) },
    parts: text ? [{ type: "text", text }] : [],
  };
}

describe("session/history", () => {
  beforeEach(() => {
    mocked.sessionMessagesMock.mockReset();
    mocked.sessionMessagesMock.mockResolvedValue({ data: [], error: null });
  });

  it("always asks for the newest page of history", async () => {
    await loadSessionHistoryItems("session-1", "/repo");

    expect(mocked.sessionMessagesMock).toHaveBeenCalledWith({
      sessionID: "session-1",
      directory: "/repo",
      order: "desc",
      limit: 200,
    });
  });

  it("passes a smaller explicit limit through and clamps oversized ones", async () => {
    await loadSessionHistoryItems("session-1", "/repo", 5);
    expect(mocked.sessionMessagesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ order: "desc", limit: 5 }),
    );

    await loadSessionHistoryItems("session-1", "/repo", 5000);
    expect(mocked.sessionMessagesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ order: "desc", limit: 200 }),
    );
  });

  it("sorts the newest message first and ignores assistant summaries", async () => {
    mocked.sessionMessagesMock.mockResolvedValueOnce({
      data: [
        message("assistant", "Newest reply", 3),
        message("assistant", "Compaction summary", 2, { summary: true }),
        message("user", "Earlier prompt", 1),
      ],
      error: null,
    });

    const items = await loadSessionHistoryItems("session-1", "/repo");

    expect(items.map((item) => item.text)).toEqual(["Newest reply", "Earlier prompt"]);
  });

  it("picks the final assistant reply behind tool-only step messages", async () => {
    mocked.sessionMessagesMock.mockResolvedValueOnce({
      data: [
        { info: { role: "assistant", time: { created: 5 } }, parts: [{ type: "tool" }] },
        message("assistant", "The final answer", 4),
        message("user", "Do the thing", 3),
      ],
      error: null,
    });

    await expect(loadLastAssistantMessage("session-1", "/repo")).resolves.toMatchObject({
      role: "assistant",
      text: "The final answer",
    });
  });

  it("falls back to the newest user prompt when no assistant text exists yet", async () => {
    mocked.sessionMessagesMock.mockResolvedValueOnce({
      data: [
        message("user", "Just asked", 2),
        message("assistant", "Old answer", 1),
      ],
      error: null,
    });

    // The newest assistant text is still "Old answer", so `/last` prefers it.
    await expect(loadLastAssistantMessage("session-1", "/repo")).resolves.toMatchObject({
      text: "Old answer",
    });

    mocked.sessionMessagesMock.mockResolvedValueOnce({
      data: [message("user", "Just asked", 2)],
      error: null,
    });
    await expect(loadLastVisibleTurn("session-1", "/repo")).resolves.toMatchObject({
      role: "user",
      text: "Just asked",
    });
  });
});
