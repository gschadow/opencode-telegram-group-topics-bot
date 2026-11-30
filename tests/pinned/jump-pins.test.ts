import { beforeEach, describe, expect, it, vi } from "vitest";
import { jumpPinManager } from "../../src/pinned/jump-pins.js";
import { __resetSettingsForTests, getJumpPins } from "../../src/settings/manager.js";

const OWNER_ID = 123456789;
const OTHER_ID = 987654321;
const TOPIC_SCOPE = "chat:-100:42";

function createApi() {
  return {
    pinChatMessage: vi.fn().mockResolvedValue(true),
    unpinChatMessage: vi.fn().mockResolvedValue(true),
  };
}

function record(
  api: ReturnType<typeof createApi>,
  messageId: number,
  from: { id: number; is_bot?: boolean; first_name?: string; username?: string },
  scopeKey: string = TOPIC_SCOPE,
  messageText?: string,
) {
  return jumpPinManager.recordPrompt({
    api: api as never,
    chatId: -100,
    scopeKey,
    messageId,
    from,
    messageText,
  });
}

describe("jump pins", () => {
  beforeEach(() => {
    __resetSettingsForTests();
    jumpPinManager.__resetForTests();
  });

  it("pins the owner's prompt silently into the 'mine' slot", async () => {
    const api = createApi();

    await record(api, 11, { id: OWNER_ID, first_name: "Gunther" });

    expect(api.pinChatMessage).toHaveBeenCalledWith(-100, 11, { disable_notification: true });
    expect(api.unpinChatMessage).not.toHaveBeenCalled();
    expect(getJumpPins(TOPIC_SCOPE)?.mine).toMatchObject({
      messageId: 11,
      userId: OWNER_ID,
      userName: "Gunther",
    });
    expect(getJumpPins(TOPIC_SCOPE)?.others).toBeUndefined();
  });

  it("replaces only the previous pin of the same slot", async () => {
    const api = createApi();

    await record(api, 11, { id: OWNER_ID });
    await record(api, 12, { id: OWNER_ID });

    expect(api.pinChatMessage).toHaveBeenLastCalledWith(-100, 12, {
      disable_notification: true,
    });
    expect(api.unpinChatMessage).toHaveBeenCalledTimes(1);
    expect(api.unpinChatMessage).toHaveBeenCalledWith(-100, 11);
    expect(getJumpPins(TOPIC_SCOPE)?.mine?.messageId).toBe(12);
  });

  it("keeps the owner pin when somebody else prompts", async () => {
    const api = createApi();

    await record(api, 11, { id: OWNER_ID });
    await record(api, 20, { id: OTHER_ID, first_name: "Marina" });

    expect(api.pinChatMessage).toHaveBeenLastCalledWith(-100, 20, {
      disable_notification: true,
    });
    expect(api.unpinChatMessage).not.toHaveBeenCalled();
    expect(getJumpPins(TOPIC_SCOPE)?.mine?.messageId).toBe(11);
    expect(getJumpPins(TOPIC_SCOPE)?.others).toMatchObject({
      messageId: 20,
      userId: OTHER_ID,
      userName: "Marina",
    });
  });

  it("serializes rapid prompts so the last one wins", async () => {
    const api = createApi();

    const first = record(api, 11, { id: OWNER_ID });
    const second = record(api, 12, { id: OWNER_ID });
    await Promise.all([first, second]);

    expect(api.pinChatMessage.mock.calls.map((call) => call[1])).toEqual([11, 12]);
    expect(getJumpPins(TOPIC_SCOPE)?.mine?.messageId).toBe(12);
  });

  it("does nothing when the same message is recorded twice", async () => {
    const api = createApi();

    await record(api, 11, { id: OWNER_ID });
    await record(api, 11, { id: OWNER_ID });

    expect(api.pinChatMessage).toHaveBeenCalledTimes(1);
    expect(api.unpinChatMessage).not.toHaveBeenCalled();
  });

  it("ignores slash commands, bot senders, and private chats", async () => {
    const api = createApi();

    await record(api, 11, { id: OWNER_ID }, TOPIC_SCOPE, "/status");
    await record(api, 12, { id: 555, is_bot: true });
    await record(api, 13, { id: OWNER_ID }, "dm:123456789");
    await jumpPinManager.recordPrompt({
      api: api as never,
      chatId: -100,
      scopeKey: TOPIC_SCOPE,
      messageId: undefined,
      from: { id: OWNER_ID },
    });

    expect(api.pinChatMessage).not.toHaveBeenCalled();
    expect(getJumpPins(TOPIC_SCOPE)).toBeUndefined();
  });

  it("leaves the slot untouched when Telegram refuses the pin", async () => {
    const api = createApi();
    api.pinChatMessage.mockRejectedValue(new Error("Bad Request: not enough rights"));

    await expect(record(api, 11, { id: OWNER_ID })).resolves.toBeUndefined();

    expect(getJumpPins(TOPIC_SCOPE)).toBeUndefined();
    expect(api.unpinChatMessage).not.toHaveBeenCalled();
  });

  it("frees the slot's own pin when the pin list is full", async () => {
    const api = createApi();

    await record(api, 11, { id: OWNER_ID });
    api.pinChatMessage.mockRejectedValueOnce(new Error("Bad Request: too many pinned messages"));

    await record(api, 12, { id: OWNER_ID });

    expect(api.unpinChatMessage).toHaveBeenCalledWith(-100, 11);
    expect(api.pinChatMessage).toHaveBeenLastCalledWith(-100, 12, {
      disable_notification: true,
    });
    expect(getJumpPins(TOPIC_SCOPE)?.mine?.messageId).toBe(12);
  });
});
