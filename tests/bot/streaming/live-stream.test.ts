import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveStream } from "../../../src/bot/streaming/live-stream.js";

describe("bot/streaming/live-stream", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps assistant and service updates in one stream lane", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValue(101);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    await stream.updateAssistant("s1", "m1", "Assistant start");
    stream.pushServiceUpdate("s1", "⏳ bash npm test");
    await vi.advanceTimersByTimeAsync(50);

    expect(sendText).toHaveBeenCalledWith(
      "s1",
      "Assistant start\n\n⏳ bash npm test",
      "html",
      false,
    );
    expect(editText).not.toHaveBeenCalled();
  });

  it("seals thinking into its own message and starts assistant text fresh", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValueOnce(102).mockResolvedValueOnce(103);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    await stream.showThinking("s1", "Thinking");
    await vi.advanceTimersByTimeAsync(50);
    await stream.updateAssistant("s1", "m1", "Assistant start");
    await vi.advanceTimersByTimeAsync(50);

    // The thinking block must be sealed into its own message and the final
    // response must start a fresh, separate message (never appended onto the
    // thinking message).
    expect(sendText).toHaveBeenNthCalledWith(1, "s1", "<blockquote>Thinking</blockquote>", "html", false);
    expect(sendText).toHaveBeenNthCalledWith(2, "s1", "Assistant start", "html", false);
    // Sealing collapses the reasoning once, as the last edit of that message.
    expect(editText).toHaveBeenCalledTimes(1);
    expect(editText).toHaveBeenCalledWith(
      "s1",
      102,
      "<blockquote expandable>Thinking</blockquote>",
      "html",
      false,
    );
  });

  it("starts a new streamed message after a file boundary seal", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValueOnce(10).mockResolvedValueOnce(11);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    await stream.completeAssistant("s1", "m1", "Before file");
    await stream.sealCurrentMessage("s1");
    await stream.updateAssistant("s1", "m1", "Before file\n\nAfter file");
    await vi.advanceTimersByTimeAsync(50);

    expect(sendText).toHaveBeenNthCalledWith(1, "s1", "Before file", "html", false);
    expect(sendText).toHaveBeenNthCalledWith(2, "s1", "After file", "html", false);
  });

  it("does not replay the just-sealed assistant prefix after a file boundary", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValueOnce(12).mockResolvedValueOnce(13);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    await stream.updateAssistant("s1", "m1", "Cycle 1: first update to the file.");
    await vi.advanceTimersByTimeAsync(50);

    await stream.sealCurrentMessage("s1", false, true);
    await stream.updateAssistant(
      "s1",
      "m2",
      "Cycle 1: first update to the file.\n\nCycle 2: second update to the file.",
    );
    await vi.advanceTimersByTimeAsync(50);

    expect(sendText).toHaveBeenNthCalledWith(
      1,
      "s1",
      "Cycle 1: first update to the file.",
      "html",
      false,
    );
    expect(sendText).toHaveBeenNthCalledWith(
      2,
      "s1",
      "Cycle 2: second update to the file.",
      "html",
      false,
    );
  });

  it("starts a fresh streamed message after a hard seal", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValueOnce(14).mockResolvedValueOnce(15);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    await stream.updateAssistant("s1", "m1", "Before question");
    await vi.advanceTimersByTimeAsync(50);

    await stream.sealCurrentMessage("s1", true);
    await stream.updateAssistant("s1", "m1", "After question");
    await vi.advanceTimersByTimeAsync(50);

    expect(sendText).toHaveBeenNthCalledWith(1, "s1", "Before question", "html", false);
    expect(sendText).toHaveBeenNthCalledWith(2, "s1", "After question", "html", false);
  });

  it("starts a new service stream after an assistant-only boundary break", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValueOnce(16).mockResolvedValueOnce(17);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    await stream.updateAssistant("s1", "m1", "Interim answer");
    await vi.advanceTimersByTimeAsync(50);

    await stream.breakServiceBoundary("s1");
    stream.replaceServiceByPrefix("s1", "__tool__:call-1", "⏳ bash npm test");
    await vi.advanceTimersByTimeAsync(50);

    expect(sendText).toHaveBeenNthCalledWith(1, "s1", "Interim answer", "html", false);
    expect(sendText).toHaveBeenNthCalledWith(2, "s1", "⏳ bash npm test", "html", false);
    expect(editText).not.toHaveBeenCalled();
  });

  it("starts a new assistant stream after a service-only boundary break", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValueOnce(21).mockResolvedValueOnce(22);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    stream.replaceServiceByPrefix("s1", "__tool__:call-1", "⏳ bash npm test");
    await vi.advanceTimersByTimeAsync(50);

    await stream.updateAssistant("s1", "m2", "Small reply");
    await vi.advanceTimersByTimeAsync(50);

    expect(sendText).toHaveBeenNthCalledWith(1, "s1", "⏳ bash npm test", "html", false);
    expect(sendText).toHaveBeenNthCalledWith(2, "s1", "Small reply", "html", false);
    expect(editText).not.toHaveBeenCalled();
  });

  it("updates the current assistant entry in place while keeping service order", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValue(20);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    await stream.updateAssistant("s1", "m1", "First message");
    await vi.advanceTimersByTimeAsync(50);
    stream.pushServiceUpdate("s1", "✅ tool finished");
    await stream.updateAssistant("s1", "m1", "First message extended");
    await vi.advanceTimersByTimeAsync(50);

    expect(editText).toHaveBeenCalledWith(
      "s1",
      20,
      "First message extended\n\n✅ tool finished",
      "html",
      false,
    );
  });

  it("rolls over into a new message when the stream exceeds Telegram length", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValueOnce(31).mockResolvedValueOnce(32);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    const longText = `${"A".repeat(3000)}\n\n${"B".repeat(1800)}`;
    await stream.updateAssistant("s1", "m1", longText);
    await vi.advanceTimersByTimeAsync(50);

    expect(sendText).toHaveBeenCalledTimes(2);
    expect(sendText.mock.calls[0][1].length).toBeLessThanOrEqual(4096);
    expect(sendText.mock.calls[1][1].length).toBeLessThanOrEqual(4096);
    expect(editText).not.toHaveBeenCalled();
  });

  it("does not re-send archived thinking prefix when thinking grows past the Telegram limit", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValue(200);
    const editText = vi.fn().mockResolvedValue(undefined);
    // A window larger than the thinking text keeps the incremental-commit path
    // under test (a configured window would cap the block below the limit).
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    // One giant thinking line that already exceeds one Telegram message.
    const bigThinking = "x".repeat(4200);
    await stream.showThinking("s1", bigThinking);
    await vi.advanceTimersByTimeAsync(50);

    // Extend the thinking further. The extension must only carry the delta —
    // it must be applied via edit on the growing message, never re-sent as a
    // fresh message that re-includes the already-archived prefix.
    await stream.showThinking("s1", `${bigThinking} yyy`);
    await vi.advanceTimersByTimeAsync(50);

    const sentTexts = sendText.mock.calls.map((call) => call[1]);
    // First send: the 4096-char prefix. Second send: the 107-char tail that
    // could not fit. The " yyy" extension must NOT produce a third send.
    expect(sendText).toHaveBeenCalledTimes(2);
    expect(sentTexts[0].length).toBe(4096);
    // The extension lands as an edit appending the delta to the tail message.
    expect(editText).toHaveBeenCalled();
    const lastEditText = editText.mock.calls.at(-1)![2] as string;
    expect(lastEditText).toContain(" yyy");
    expect(lastEditText.length).toBeLessThanOrEqual(4096);
  });

  it("splits oversized replaceable service updates at the Telegram limit without truncating content", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValue(51);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    const payload = `🧩 ${"x".repeat(5000)}`;
    stream.replaceServiceByPrefix("s1", "🧩", payload);
    await vi.advanceTimersByTimeAsync(50);

    const sentTexts = sendText.mock.calls.map((call) => call[1]);
    expect(sentTexts.length).toBeGreaterThan(1);
    expect(sentTexts.every((text) => text.length <= 4096)).toBe(true);
    expect(sentTexts.join("")).toBe(payload);
    expect(sentTexts.join("")).not.toContain("...");
  });

  it("splits oversized streams by the rendered HTML length, not the raw length", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValue(71);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    // Raw text is ~2400 chars (under the 4096 raw limit) but HTML escaping
    // turns each "&" into "&amp;", inflating it past Telegram's hard limit.
    const longText = `${"&".repeat(2400)}\n\n${"B".repeat(500)}`;
    await stream.updateAssistant("s1", "m1", longText);
    await vi.advanceTimersByTimeAsync(50);

    const sentTexts = sendText.mock.calls.map((call) => call[1]);
    expect(sentTexts.length).toBeGreaterThan(1);
    expect(sentTexts.every((text) => text.length <= 4096)).toBe(true);

    const restored = sentTexts.join("").replace(/&amp;/g, "&");
    expect(restored.replace(/\s/g, "")).toBe(longText.replace(/\s/g, ""));
  });

  it("replaces prior replace-keyed service updates instead of accumulating them", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValue(52);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    stream.replaceServiceByPrefix("s1", "__todo__", "⏳ todo step 1");
    await vi.advanceTimersByTimeAsync(50);
    stream.replaceServiceByPrefix("s1", "__todo__", "✅ todo step 2");
    await vi.advanceTimersByTimeAsync(50);

    const internalState = (
      stream as unknown as {
        states: Map<
          string,
          {
            service: { updates: string[] };
          }
        >;
      }
    ).states.get("s1");

    expect(editText).toHaveBeenLastCalledWith("s1", 52, "✅ todo step 2", "html", false);
    expect(internalState?.service.updates).toEqual(["✅ todo step 2"]);
  });

  it("replaces a tool status update in place when the same call progresses", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValue(53);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    stream.replaceServiceByPrefix("s1", "__tool__:call-1", "⏳ bash npm test");
    await vi.advanceTimersByTimeAsync(50);
    stream.replaceServiceByPrefix("s1", "__tool__:call-1", "✅ bash npm test");
    await vi.advanceTimersByTimeAsync(50);

    const internalState = (
      stream as unknown as {
        states: Map<
          string,
          {
            service: { updates: string[] };
          }
        >;
      }
    ).states.get("s1");

    expect(sendText).toHaveBeenCalledWith("s1", "⏳ bash npm test", "html", false);
    expect(editText).toHaveBeenLastCalledWith("s1", 53, "✅ bash npm test", "html", false);
    expect(internalState?.service.updates).toEqual(["✅ bash npm test"]);
  });

  it("keeps assistant rollover progress correct across trimmed boundaries", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValueOnce(61).mockResolvedValueOnce(62);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    const firstPass = `${"A".repeat(4094)}\n\nB`;
    await stream.updateAssistant("s1", "m1", firstPass);
    await vi.advanceTimersByTimeAsync(50);

    await stream.updateAssistant("s1", "m1", `${firstPass}CCCC`);
    await vi.advanceTimersByTimeAsync(50);

    const renderedParts = sendText.mock.calls.map((call) => call[1]);
    expect(renderedParts[0]).toBe("A".repeat(4094));
    expect(renderedParts[1]).toBe("B");
    expect(editText).toHaveBeenLastCalledWith("s1", 62, "BCCCC", "html", false);
  });

  it("seals thinking into its own message and deletes the transient assistant message during final cleanup", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValueOnce(71).mockResolvedValueOnce(72);
    const editText = vi.fn().mockResolvedValue(undefined);
    const deleteText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, deleteText, throttleMs: 50 });

    await stream.showThinking("s1", "Thinking");
    await stream.updateAssistant("s1", "m1", "Final answer");
    await vi.advanceTimersByTimeAsync(50);

    await stream.cleanupAfterFinalDelivery("s1");

    expect(sendText).toHaveBeenNthCalledWith(1, "s1", "<blockquote>Thinking</blockquote>", "html", false);
    expect(sendText).toHaveBeenNthCalledWith(2, "s1", "Final answer", "html", false);
    // The transient assistant-only message is deleted; the thinking message stays,
    // collapsed as the final edit of the sealed message.
    expect(deleteText).toHaveBeenCalledWith("s1", 72);
    expect(editText).toHaveBeenCalledWith(
      "s1",
      71,
      "<blockquote expandable>Thinking</blockquote>",
      "html",
      false,
    );
  });

  it("deletes the transient stream message when it only contained assistant text", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValue(81);
    const editText = vi.fn().mockResolvedValue(undefined);
    const deleteText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, deleteText, throttleMs: 50 });

    await stream.updateAssistant("s1", "m1", "Final answer");
    await vi.advanceTimersByTimeAsync(50);

    await stream.cleanupAfterFinalDelivery("s1");

    expect(deleteText).toHaveBeenCalledWith("s1", 81);
    expect(editText).not.toHaveBeenCalled();
  });

  it("survives a failed transient delete and does not retry it on the next cleanup", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValue(83);
    const editText = vi.fn().mockResolvedValue(undefined);
    const deleteText = vi
      .fn()
      .mockRejectedValueOnce(new Error("Bad Request: message to delete not found"))
      .mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, deleteText, throttleMs: 50 });

    await stream.updateAssistant("s1", "m1", "Final answer");
    await vi.advanceTimersByTimeAsync(50);

    // Cleanup must not reject: the answer is already delivered.
    await expect(stream.cleanupAfterFinalDelivery("s1")).resolves.toBeUndefined();

    // A second cleanup (e.g. a new prompt arriving before state reset) must not
    // replay the dead message id.
    await stream.cleanupAfterFinalDelivery("s1");

    expect(deleteText).toHaveBeenCalledTimes(1);
    expect(deleteText).toHaveBeenCalledWith("s1", 83);
  });

  it("deletes rolled assistant-only stream messages during final cleanup", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValueOnce(91).mockResolvedValueOnce(92);
    const editText = vi.fn().mockResolvedValue(undefined);
    const deleteText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, deleteText, throttleMs: 50 });

    const longText = `${"A".repeat(3000)}\n\n${"B".repeat(1800)}`;
    await stream.updateAssistant("s1", "m1", longText);
    await vi.advanceTimersByTimeAsync(50);

    await stream.cleanupAfterFinalDelivery("s1");

    expect(deleteText).toHaveBeenNthCalledWith(1, "s1", 91);
    expect(deleteText).toHaveBeenNthCalledWith(2, "s1", 92);
  });

  it("finalizes a single assistant-only stream message in place", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValue(101);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    await stream.updateAssistant("s1", "m1", "Final answer");
    await vi.advanceTimersByTimeAsync(50);

    await expect(
      stream.finalizeCurrentMessage("s1", {
        includeKeyboard: true,
      }),
    ).resolves.toBe(true);

    expect(editText).toHaveBeenLastCalledWith("s1", 101, "Final answer", "html", true);
    const internalState = (
      stream as unknown as {
        states: Map<
          string,
          {
            messageId: number | null;
            entries: unknown[];
          }
        >;
      }
    ).states.get("s1");
    expect(internalState?.messageId).toBeNull();
    expect(internalState?.entries).toEqual([]);
  });

  it("does not finalize in place after stream rollover", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValueOnce(111).mockResolvedValueOnce(112);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    const longText = `${"A".repeat(3000)}\n\n${"B".repeat(1800)}`;
    await stream.updateAssistant("s1", "m1", longText);
    await vi.advanceTimersByTimeAsync(50);

    await expect(
      stream.finalizeCurrentMessage("s1", {
        format: "html",
        includeKeyboard: true,
        rawFallbackText: longText,
      }),
    ).resolves.toBe(false);

    expect(editText).not.toHaveBeenCalledWith(
      "s1",
      112,
      expect.any(String),
      "html",
      true,
      longText,
    );
  });

  it("does not leak an unhandled rejection when a queued task fails", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValue(101);
    const editText = vi.fn().mockResolvedValue(undefined);
    const editRenderedPart = vi.fn().mockRejectedValue(new Error("boom"));
    const stream = new LiveStream({ sendText, editText, editRenderedPart, throttleMs: 50 });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      await stream.updateAssistant("s1", "m1", "Final answer");
      await vi.advanceTimersByTimeAsync(50);

      await expect(
        stream.finalizeCurrentMessage("s1", {
          format: "html",
          includeKeyboard: false,
          renderedPart: { text: "Final answer", fallbackText: "Final answer", source: "plain" },
        }),
      ).rejects.toThrow("boom");

      // Let any derived microtask rejections surface.
      await vi.advanceTimersByTimeAsync(0);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("does not emit a new message after the final answer (late thinking)", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValue(201);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    // The answer was delivered as a separate message (in-place finalization did
    // not apply), so the stream lane is empty when this late thinking arrives.
    await stream.showThinking("s1", "late reasoning about the finished turn");
    await stream.cleanupAfterFinalDelivery("s1");
    await vi.advanceTimersByTimeAsync(5_000);

    expect(sendText).not.toHaveBeenCalled();
  });

  it("cancels a pending rate-limit retry when the final answer is delivered", async () => {
    vi.useFakeTimers();

    const rateLimitError = { parameters: { retry_after: 30 } };
    const sendText = vi.fn().mockRejectedValueOnce(rateLimitError).mockResolvedValue(202);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    await stream.showThinking("s1", "thinking before the answer");
    await vi.advanceTimersByTimeAsync(50);
    expect(sendText).toHaveBeenCalledTimes(1);

    await stream.cleanupAfterFinalDelivery("s1");
    await vi.advanceTimersByTimeAsync(60_000);

    // The retry timer must not resurrect the leftover thinking below the answer.
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it("continues thinking in the next message after a seal without re-sending the prefix", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValueOnce(401).mockResolvedValueOnce(402);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    await stream.showThinking("s1", "first part of the reasoning");
    stream.pushServiceUpdate("s1", "✅ read src/app.ts");
    await stream.sealCurrentMessage("s1");

    await stream.showThinking("s1", "first part of the reasoning and the continuation");
    await vi.advanceTimersByTimeAsync(50);

    // The sealed message keeps the reasoning shown so far (plus the tool line);
    // the next message continues from where it stopped instead of replaying
    // the whole reasoning block.
    expect(sendText).toHaveBeenNthCalledWith(
      1,
      "s1",
      "<blockquote>first part of the reasoning</blockquote>\n\n✅ read src/app.ts",
      "html",
      false,
    );
    // Seal collapses it once; the live continuation below stays readable.
    expect(editText).toHaveBeenCalledWith(
      "s1",
      401,
      "<blockquote expandable>first part of the reasoning</blockquote>\n\n✅ read src/app.ts",
      "html",
      false,
    );
    expect(sendText).toHaveBeenNthCalledWith(
      2,
      "s1",
      "<blockquote>and the continuation</blockquote>",
      "html",
      false,
    );
  });

  it("grows the thinking message by appending instead of replacing it", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValue(501);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    await stream.showThinking("s1", "step one");
    await vi.advanceTimersByTimeAsync(50);
    await stream.showThinking("s1", "step one\nstep two");
    await vi.advanceTimersByTimeAsync(50);

    expect(sendText).toHaveBeenCalledTimes(1);
    const lastEdit = editText.mock.calls.at(-1);
    // Earlier reasoning must still be present: the block only ever grows.
    expect(lastEdit?.[0]).toBe("s1");
    expect(lastEdit?.[1]).toBe(501);
    // Live text must stay a plain quote — an `expandable` one would collapse
    // (and scroll the chat) on every one of these edits.
    expect(lastEdit?.[2]).toBe("<blockquote>step one\nstep two</blockquote>");
  });

  it("keeps the whole thinking block (no truncation) while streaming", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValue(203);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    const longThinking = Array.from({ length: 40 }, (_, index) => `thought ${index}`).join("\n");
    await stream.showThinking("s1", longThinking);
    await vi.advanceTimersByTimeAsync(50);

    const sentText = sendText.mock.calls[0]?.[1] as string;
    expect(sentText.startsWith("<blockquote>")).toBe(true);
    expect(sentText.endsWith("</blockquote>")).toBe(true);
    expect(sentText).toContain("thought 0\n");
    expect(sentText).toContain("thought 39");
  });

  it("never edits a message with an expandable reasoning quote before it is sealed", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValue(701);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    // A reasoning phase that keeps growing must never be re-rendered in its
    // collapsed form, otherwise every update resets the expansion on the user's
    // screen and scrolls the chat back up.
    for (let index = 1; index <= 5; index++) {
      const text = Array.from({ length: index }, (_, line) => `line ${line}`).join("\n");
      await stream.showThinking("s1", text);
      await vi.advanceTimersByTimeAsync(50);
    }

    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText.mock.calls[0]?.[1] as string).not.toContain("expandable");
    for (const call of editText.mock.calls) {
      expect(call[2] as string).not.toContain("expandable");
    }

    await stream.sealCurrentMessage("s1");

    const lastEdit = editText.mock.calls.at(-1);
    expect(lastEdit?.[2]).toBe(`<blockquote expandable>${"line 0\nline 1\nline 2\nline 3\nline 4"}</blockquote>`);
    // Nothing is rendered into that message after the collapse.
    const editsAfterSeal = editText.mock.calls.length;
    await vi.advanceTimersByTimeAsync(200);
    expect(editText).toHaveBeenCalledTimes(editsAfterSeal);
  });

  it("renders a pre-rendered service entry verbatim instead of escaping it", async () => {
    vi.useFakeTimers();

    const sendText = vi.fn().mockResolvedValue(601);
    const editText = vi.fn().mockResolvedValue(undefined);
    const stream = new LiveStream({ sendText, editText, throttleMs: 50 });

    stream.replaceServiceByPrefix(
      "s1",
      "__tool__",
      "✅ shell npm test",
      "✅ <b>shell</b> npm test\n<blockquote expandable>command: npm test</blockquote>",
    );
    await vi.advanceTimersByTimeAsync(50);

    expect(sendText).toHaveBeenCalledWith(
      "s1",
      "✅ <b>shell</b> npm test\n<blockquote expandable>command: npm test</blockquote>",
      "html",
      false,
    );
  });
});
