import { beforeEach, describe, expect, it, vi } from "vitest";

const mocked = vi.hoisted(() => ({
  getScopeFromKeyMock: vi.fn(),
  getGroupDefaultModelMock: vi.fn(),
}));

vi.mock("../../../src/bot/scope.js", () => ({
  SCOPE_CONTEXT: {
    DM: "dm",
    GROUP_GENERAL: "group-general",
    GROUP_TOPIC: "group-topic",
  },
  getScopeFromKey: mocked.getScopeFromKeyMock,
}));

vi.mock("../../../src/settings/manager.js", () => ({
  getGroupDefaultModel: mocked.getGroupDefaultModelMock,
}));

import { getGroupDefaultModelForScope } from "../../../src/bot/utils/group-default-model.js";

const PINNED = { providerID: "ollama", modelID: "qwen3.8-27b-ablit:Q6_K" };

describe("getGroupDefaultModelForScope", () => {
  beforeEach(() => {
    mocked.getScopeFromKeyMock.mockReset();
    mocked.getGroupDefaultModelMock.mockReset();
  });

  it("returns the group's pinned model for a group scope", () => {
    mocked.getScopeFromKeyMock.mockReturnValue({
      key: "chat:-100123:general",
      chatId: -100123,
      threadId: null,
      context: "group-general",
    });
    mocked.getGroupDefaultModelMock.mockReturnValue(PINNED);

    expect(getGroupDefaultModelForScope("chat:-100123:general")).toEqual(PINNED);
    expect(mocked.getGroupDefaultModelMock).toHaveBeenCalledWith(-100123);
  });

  it("uses the same group pin for topics (topics inherit)", () => {
    mocked.getScopeFromKeyMock.mockReturnValue({
      key: "chat:-100123:777",
      chatId: -100123,
      threadId: 777,
      context: "group-topic",
    });
    mocked.getGroupDefaultModelMock.mockReturnValue(PINNED);

    expect(getGroupDefaultModelForScope("chat:-100123:777")).toEqual(PINNED);
  });

  it("returns undefined for DMs", () => {
    mocked.getScopeFromKeyMock.mockReturnValue({
      key: "dm:123",
      chatId: 123,
      threadId: null,
      context: "dm",
    });

    expect(getGroupDefaultModelForScope("dm:123")).toBeUndefined();
    expect(mocked.getGroupDefaultModelMock).not.toHaveBeenCalled();
  });

  it("returns undefined when the scope cannot be parsed", () => {
    mocked.getScopeFromKeyMock.mockReturnValue(null);
    expect(getGroupDefaultModelForScope("global")).toBeUndefined();
  });

  it("returns undefined when nothing is pinned", () => {
    mocked.getScopeFromKeyMock.mockReturnValue({
      key: "chat:-100123:general",
      chatId: -100123,
      threadId: null,
      context: "group-general",
    });
    mocked.getGroupDefaultModelMock.mockReturnValue(undefined);

    expect(getGroupDefaultModelForScope("chat:-100123:general")).toBeUndefined();
  });
});
