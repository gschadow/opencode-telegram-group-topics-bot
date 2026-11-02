import { describe, expect, it } from "vitest";
import { formatToolMessageHtml } from "../../../src/bot/utils/tool-message.js";
import type { ToolInfo } from "../../../src/summary/aggregator.js";

function toolInfo(overrides: Partial<ToolInfo> = {}): ToolInfo {
  return {
    sessionId: "ses_1",
    messageId: "msg_1",
    callId: "call_1",
    tool: "bash",
    state: {
      status: "running",
      input: { command: "npm test" },
      time: { start: Date.now() },
    },
    ...overrides,
  } as ToolInfo;
}

describe("bot/utils/tool-message", () => {
  it("renders a running call as a status line plus an expandable argument block", () => {
    const message = formatToolMessageHtml(toolInfo());

    expect(message?.plain.startsWith("⏳")).toBe(true);
    expect(message?.plain).not.toContain("<");
    expect(message?.html).toContain("command: npm test");
    expect(message?.html).toContain("<blockquote expandable>");
    // No result block while the call is still running.
    expect(message?.html?.match(/<blockquote/g)?.length).toBe(1);
  });

  it("adds the tool output as its own expandable block when the call completes", () => {
    const message = formatToolMessageHtml(
      toolInfo({
        state: {
          status: "completed",
          input: { command: "npm test" },
          output: "12 tests passed",
          title: "",
          metadata: { exit: 0 },
          time: { start: Date.now(), end: Date.now() },
        },
      }),
    );

    expect(message?.plain.startsWith("✅")).toBe(true);
    expect(message?.html).toContain("<blockquote expandable>command: npm test</blockquote>");
    expect(message?.html).toContain("<blockquote expandable>exit 0\n12 tests passed</blockquote>");
  });

  it("renders a failure with the error text", () => {
    const message = formatToolMessageHtml(
      toolInfo({
        state: {
          status: "error",
          input: { command: "npm test" },
          error: "command not found",
          time: { start: Date.now(), end: Date.now() },
        },
      }),
    );

    expect(message?.plain.startsWith("❌")).toBe(true);
    expect(message?.html).toContain("<blockquote expandable>command not found</blockquote>");
  });

  it("truncates oversized argument and result blocks", () => {
    const message = formatToolMessageHtml(
      toolInfo({
        state: {
          status: "completed",
          input: { command: "x".repeat(5000) },
          output: "y".repeat(5000),
          title: "",
          metadata: { exit: 1 },
          time: { start: Date.now(), end: Date.now() },
        },
      }),
      { maxBlockChars: 100 },
    );

    const html = message?.html ?? "";
    expect(html.length).toBeLessThan(1000);
    expect(html).toContain("more characters");
  });

  it("escapes HTML in arguments and output", () => {
    const message = formatToolMessageHtml(
      toolInfo({
        state: {
          status: "completed",
          input: { command: "echo <b>x</b>" },
          output: "a & b",
          title: "",
          metadata: {},
          time: { start: Date.now(), end: Date.now() },
        },
      }),
    );

    const html = message?.html ?? "";
    expect(html).toContain("echo &lt;b&gt;x&lt;/b&gt;");
    expect(html).toContain("a &amp; b");
  });

  it("keeps multi-line summaries in a separate block", () => {
    const message = formatToolMessageHtml(
      toolInfo({
        tool: "todowrite",
        metadata: { todos: [{ id: "1", content: "write tests", status: "pending" }] },
        state: { status: "completed", input: {}, output: "", title: "", metadata: {}, time: { start: 0, end: 0 } },
      }),
    );

    expect(message?.html).toContain("<blockquote expandable>");
    expect(message?.html?.match(/<blockquote/g)?.length).toBeGreaterThanOrEqual(1);
  });
});
