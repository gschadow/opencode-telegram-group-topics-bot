import { describe, expect, it } from "vitest";
import { renderTelegramMessage } from "../../../src/telegram/render/pipeline.js";

/**
 * The final answer goes out through the entity pipeline, while the live stream
 * uses Telegram HTML. Both must show a quote as a quote: a "> " marker left in
 * the text is displayed to the reader on top of the blockquote entity.
 */
describe("telegram/render/pipeline blockquotes", () => {
  it("emits a blockquote entity instead of literal markers", () => {
    const { parts } = renderTelegramMessage("> Linha citada\n> Segunda linha");
    const part = parts[0];

    expect(part?.text).toBe("Linha citada\nSegunda linha");
    expect(part?.entities).toEqual([
      { type: "blockquote", offset: 0, length: part?.text.length },
    ]);
    expect(part?.fallbackText).toBe("> Linha citada\n> Segunda linha");
  });

  it("keeps inline formatting inside the quote", () => {
    const { parts } = renderTelegramMessage("Antes.\n\n> **negrito** e texto\n\nDepois.");
    const part = parts[0];

    expect(part?.text).toBe("Antes.\n\nnegrito e texto\n\nDepois.");
    expect(part?.entities).toContainEqual({
      type: "blockquote",
      offset: 8,
      length: "negrito e texto".length,
    });
    expect(part?.entities).toContainEqual({ type: "bold", offset: 8, length: 7 });
  });

  it("keeps a quoted list as a quote", () => {
    const { parts } = renderTelegramMessage("> - um\n> - dois");

    expect(parts[0]?.text).toBe("- um\n- dois");
    expect(parts[0]?.entities).toEqual([
      { type: "blockquote", offset: 0, length: parts[0]?.text.length },
    ]);
  });

  it("normalizes a heading written without a space", () => {
    const { parts } = renderTelegramMessage("###Título\n\ntexto");

    expect(parts[0]?.text).toBe("Título\n\ntexto");
    expect(parts[0]?.text).not.toContain("###");
  });
});
