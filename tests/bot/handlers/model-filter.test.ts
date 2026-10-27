import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context, InlineKeyboard } from "grammy";

const mocked = vi.hoisted(() => ({
  providersMock: vi.fn(),
  fetchCurrentModelMock: vi.fn(),
  replyMock: vi.fn(),
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeClient: {
    config: {
      providers: mocked.providersMock,
    },
    // The bot reads the model from the session; with no session bound the
    // catalog simply renders without a "current" marker.
    session: {
      get: async () => ({ data: undefined, error: new Error("no session") }),
      messages: async () => ({ data: [], error: undefined }),
      switchModel: async () => ({ data: undefined, error: undefined }),
    },
  },
}));

vi.mock("../../../src/model/manager.js", () => ({
  selectModel: vi.fn(),
  fetchCurrentModel: mocked.fetchCurrentModelMock,
  getModelSelectionLists: vi.fn(async () => ({ favorites: [], recent: [] })),
}));

vi.mock("../../../src/variant/manager.js", () => ({
  formatVariantForButton: vi.fn((name: string) => name),
}));

vi.mock("../../../src/bot/utils/keyboard.js", () => ({
  createMainKeyboard: vi.fn(() => ({ keyboard: true })),
}));

vi.mock("../../../src/i18n/index.js", () => ({
  t: vi.fn((key: string, params?: Record<string, string>) =>
    params ? `${key}|${JSON.stringify(params)}` : key,
  ),
}));

vi.mock("../../../src/bot/scope.js", () => ({
  GLOBAL_SCOPE_KEY: "global",
  SCOPE_CONTEXT: { GROUP_GENERAL: "group_general", DM: "dm", TOPIC: "topic" },
  getScopeFromContext: vi.fn(() => ({ key: "chat:1", threadId: null })),
  getScopeFromKey: vi.fn(() => null),
  getScopeKeyFromContext: vi.fn(() => "chat:1"),
  getThreadSendOptions: vi.fn(() => ({})),
}));

vi.mock("../../../src/config.js", () => ({
  config: { bot: { modelsListLimit: 2 } },
}));

vi.mock("../../../src/utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { showModelSelectionMenu } = await import("../../../src/bot/handlers/model.js");
const { interactionManager } = await import("../../../src/interaction/manager.js");

const providersResponse = {
  providers: [
    { id: "opencode", models: { "deepseek-v4-flash": {}, "gemini-4-argon": {} } },
    { id: "google", models: { "gemini-4-argon": {} } },
    { id: "ollama", models: { "qwen3.6:latest": {}, "superqwen-ablit:latest": {} } },
  ],
};

const longOllamaModelId =
  "hf.co/hauhaucs/qwen3.6-35b-a3b-uncensored-hauhaucs-aggressive:latest";

function createContext(): Context {
  mocked.replyMock.mockResolvedValue({ message_id: 42 });

  return {
    chat: { id: 1, type: "private" },
    reply: mocked.replyMock,
  } as unknown as Context;
}

function getMenuReply(): { text: string; keyboard: InlineKeyboard } {
  const [text, options] = mocked.replyMock.mock.calls[0] as [
    string,
    { reply_markup: InlineKeyboard },
  ];

  return { text, keyboard: options.reply_markup };
}

function getButtonLabels(keyboard: InlineKeyboard): string[] {
  return keyboard.inline_keyboard.flat().map((button) => button.text);
}

function getButtonData(keyboard: InlineKeyboard): string[] {
  return keyboard.inline_keyboard
    .flat()
    .map((button) => ("callback_data" in button ? button.callback_data : undefined))
    .filter((data): data is string => typeof data === "string");
}

describe("showModelSelectionMenu with a filter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocked.providersMock.mockResolvedValue({ data: providersResponse, error: undefined });
    mocked.fetchCurrentModelMock.mockReturnValue(null);
  });

  it("opens the catalog restricted to substring matches", async () => {
    await showModelSelectionMenu(createContext(), "ollama");

    expect(mocked.replyMock).toHaveBeenCalledTimes(1);
    const { text, keyboard } = getMenuReply();
    expect(text).toContain("model.menu.browse_filtered");
    expect(text).toContain('"filter":"ollama"');
    expect(text).toContain('"count":"2"');

    expect(getButtonLabels(keyboard)).toEqual([
      "ollama/qwen3.6:latest",
      "ollama/superqwen-ablit:latest",
      "model.button.favorites",
      "model.button.clear_filter",
      "inline.button.cancel",
    ]);
    // Index-based callback data (Telegram's 64-byte limit).
    expect(getButtonData(keyboard)).toEqual([
      "model:pick:0",
      "model:pick:1",
      "model:favorites",
      "model:clear-filter",
      "inline:cancel:model",
    ]);
  });

  it("keeps every callback_data within Telegram's 64-byte limit", async () => {
    mocked.providersMock.mockResolvedValue({
      data: {
        providers: [{ id: "ollama", models: { [longOllamaModelId]: {} } }],
      },
      error: undefined,
    });

    await showModelSelectionMenu(createContext(), "ollama");

    const { keyboard } = getMenuReply();
    const data = getButtonData(keyboard);
    expect(data.length).toBeGreaterThan(0);

    for (const callbackData of data) {
      expect(Buffer.byteLength(callbackData, "utf8")).toBeLessThanOrEqual(64);
    }

    // The long id still renders (truncated) as the label.
    expect(getButtonLabels(keyboard)[0]?.endsWith("...")).toBe(true);
  });

  it("matches case-insensitively across provider and model ids", async () => {
    await showModelSelectionMenu(createContext(), "  GEMINI ");

    const { keyboard } = getMenuReply();
    expect(getButtonLabels(keyboard).slice(0, 2)).toEqual([
      "opencode/gemini-4-argon",
      "google/gemini-4-argon",
    ]);
  });

  it("falls back to the favorites menu when no filter is given", async () => {
    await showModelSelectionMenu(createContext(), "   ");

    const { text, keyboard } = getMenuReply();
    expect(text).toContain("model.menu.select");
    expect(getButtonLabels(keyboard)).toContain("model.button.all_models");
    expect(getButtonData(keyboard)).not.toContain("model:clear-filter");
  });

  it("reports available providers when nothing matches", async () => {
    await showModelSelectionMenu(createContext(), "llama-9000");

    expect(mocked.replyMock).toHaveBeenCalledTimes(1);
    const message = mocked.replyMock.mock.calls[0]?.[0] as string;
    expect(message).toContain("model.filter.no_match");
    expect(message).toContain("opencode, google, ollama");
  });
});

describe("resolveSelectedModel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("resolves an index-based pick from the active menu choices", async () => {
    const { replyWithInlineMenu } = await import("../../../src/bot/handlers/inline-menu.js");
    const ctx = createContext();

    await replyWithInlineMenu(ctx, {
      menuKind: "model",
      text: "menu",
      keyboard: new (await import("grammy")).InlineKeyboard(),
      metadata: {
        modelChoices: [{ providerID: "ollama", modelID: longOllamaModelId }],
      },
    });

    const { resolveSelectedModel } = await import("../../../src/bot/handlers/model.js");
    expect(resolveSelectedModel(ctx, "model:pick:0")).toEqual({
      providerID: "ollama",
      modelID: longOllamaModelId,
    });
    expect(resolveSelectedModel(ctx, "model:pick:5")).toBeNull();
    expect(resolveSelectedModel(ctx, "model:pick:abc")).toBeNull();
  });

  it("still resolves the legacy provider:model callback", async () => {
    const { resolveSelectedModel } = await import("../../../src/bot/handlers/model.js");
    const ctx = createContext();

    interactionManager.clear("test");

    expect(resolveSelectedModel(ctx, "model:ollama:qwen3.6:latest")).toEqual({
      providerID: "ollama",
      modelID: "qwen3.6:latest",
    });
    expect(resolveSelectedModel(ctx, "model:browse")).toBeNull();
  });
});
