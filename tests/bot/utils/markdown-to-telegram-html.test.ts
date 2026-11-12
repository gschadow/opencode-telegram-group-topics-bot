import { describe, expect, it } from "vitest";
import {
  convertThinkingToTelegramHtml,
  convertToTelegramHtml,
} from "../../../src/bot/utils/markdown-to-telegram-html.js";

describe("bot/utils/markdown-to-telegram-html", () => {
  it("renders inline formatting as Telegram HTML", () => {
    expect(convertToTelegramHtml("Hello **bold** and _italic_ and `code`")).toBe(
      "Hello <b>bold</b> and <i>italic</i> and <code>code</code>",
    );
  });

  it("escapes characters that Telegram HTML would otherwise interpret", () => {
    expect(convertToTelegramHtml("a < b & c > d")).toBe("a &lt; b &amp; c &gt; d");
  });

  it("keeps incoming HTML tags as literal text", () => {
    const html = convertToTelegramHtml("use <b>this</b> tag");
    expect(html).toContain("&lt;b&gt;this&lt;/b&gt;");
  });

  it("renders fenced code blocks with their language", () => {
    expect(convertToTelegramHtml("```ts\nconst a = 1;\n```")).toBe(
      '<pre><code class="language-ts">const a = 1;</code></pre>',
    );
  });

  it("renders blockquotes as blockquote tags", () => {
    expect(convertToTelegramHtml("> quoted line")).toBe("<blockquote>quoted line</blockquote>");
  });

  it("renders lists without markdown markers", () => {
    expect(convertToTelegramHtml("- one\n- two")).toBe("• one\n• two");
  });

  it("renders links", () => {
    expect(convertToTelegramHtml("[docs](https://example.com/a?b=1&c=2)")).toBe(
      '<a href="https://example.com/a?b=1&amp;c=2">docs</a>',
    );
  });

  it("produces balanced HTML for partial markdown while streaming", () => {
    // Unclosed emphasis cannot be recognised yet, so it stays literal text —
    // never a dangling tag.
    expect(convertToTelegramHtml("**bold that is still streaming")).toBe(
      "**bold that is still streaming",
    );

    const code = convertToTelegramHtml("```js\nconsole.log(1)");
    expect(code.startsWith("<pre><code")).toBe(true);
    expect(code.endsWith("</code></pre>")).toBe(true);
  });

  it("renders a thinking phase as an expandable blockquote", () => {
    expect(convertThinkingToTelegramHtml("first line\nsecond line")).toBe(
      "<blockquote expandable>first line\nsecond line</blockquote>",
    );
  });

  it("renders a still-streaming thinking phase as a plain blockquote", () => {
    // Telegram resets the expand state on every editMessageText, so text that is
    // still growing must not be rendered as a collapsible quote.
    expect(convertThinkingToTelegramHtml("thinking", { expandable: false })).toBe(
      "<blockquote>thinking</blockquote>",
    );
  });

  it("escapes thinking text instead of parsing it as markdown", () => {
    expect(convertThinkingToTelegramHtml("1 < 2 & **not bold**")).toBe(
      "<blockquote expandable>1 &lt; 2 &amp; **not bold**</blockquote>",
    );
  });

  it("returns an empty string for empty input", () => {
    expect(convertToTelegramHtml("   ")).toBe("");
    expect(convertThinkingToTelegramHtml("   ")).toBe("");
  });
});
