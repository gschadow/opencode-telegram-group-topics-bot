import { describe, expect, it } from "vitest";
import {
  THINKING_TRUNCATED_MARKER,
  buildThinkingMessage,
  hasOnlyThinkingLine,
} from "../../../src/bot/utils/thinking-message.js";

describe("bot/utils/thinking-message", () => {
  it("builds a thinking message with updates", () => {
    expect(buildThinkingMessage("Let me think about this...", ["⏳ bash npm test", "✅ read src/app.ts"])).toBe(
      "💭 Let me think about this...\n\n⏳ bash npm test\n\n✅ read src/app.ts",
    );
  });

  it("deduplicates a repeated thinking line from updates", () => {
    expect(buildThinkingMessage("Let me think about this...", ["Let me think about this...", "⏳ bash npm test"])).toBe(
      "💭 Let me think about this...\n\n⏳ bash npm test",
    );
  });

  it("detects thinking-only state", () => {
    expect(hasOnlyThinkingLine("Thinking...", [])).toBe(true);
    expect(hasOnlyThinkingLine("Thinking...", ["⏳ bash npm test"])).toBe(false);
  });

  it("keeps only the tail of very long reasoning", () => {
    const lines = Array.from({ length: 50 }, (_, index) => `reasoning line ${index}`);
    const block = buildThinkingMessage(lines.join("\n"), [], 120);

    expect(block.startsWith(THINKING_TRUNCATED_MARKER)).toBe(true);
    expect(block).toContain(`reasoning line ${lines.length - 1}`);
    expect(block).not.toContain("reasoning line 0\n");
  });

  it("does not truncate reasoning that fits the window", () => {
    const block = buildThinkingMessage("short reasoning", [], 120);

    expect(block).toBe("💭 short reasoning");
    expect(block).not.toContain(THINKING_TRUNCATED_MARKER);
  });
});
