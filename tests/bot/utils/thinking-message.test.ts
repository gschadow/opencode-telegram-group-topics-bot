import { describe, expect, it } from "vitest";
import {
  buildThinkingMessage,
  hasOnlyThinkingLine,
} from "../../../src/bot/utils/thinking-message.js";

describe("bot/utils/thinking-message", () => {
  it("builds a thinking message with updates", () => {
    expect(buildThinkingMessage("Let me think about this...", ["⏳ bash npm test", "✅ read src/app.ts"])).toBe(
      "Let me think about this...\n\n⏳ bash npm test\n\n✅ read src/app.ts",
    );
  });

  it("deduplicates a repeated thinking line from updates", () => {
    expect(buildThinkingMessage("Let me think about this...", ["Let me think about this...", "⏳ bash npm test"])).toBe(
      "Let me think about this...\n\n⏳ bash npm test",
    );
  });

  it("detects thinking-only state", () => {
    expect(hasOnlyThinkingLine("Thinking...", [])).toBe(true);
    expect(hasOnlyThinkingLine("Thinking...", ["⏳ bash npm test"])).toBe(false);
  });

  it("keeps very long reasoning intact", () => {
    const lines = Array.from({ length: 50 }, (_, index) => `reasoning line ${index}`);
    const text = lines.join("\n");
    const block = buildThinkingMessage(text, []);

    expect(block).toBe(text);
  });

  it("returns plain reasoning text without decoration", () => {
    expect(buildThinkingMessage("short reasoning", [])).toBe("short reasoning");
  });
});
