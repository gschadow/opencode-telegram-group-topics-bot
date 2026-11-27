import { describe, expect, it } from "vitest";
import { formatLateralPromptNotice } from "../../../src/bot/utils/lateral-prompt.js";

const marker = "[Lateral prompt from another agent session — not from the user]";

const withHeader = (body: string) =>
  [
    marker,
    'Sender: ses_sender "Meta sessions for cross-session prompting" in /home/gunther/opencode-dev.',
    "Work on it in this session. This channel is one-way: do not create or prompt other sessions in response,",
    "and do not repeat work that the sender says is already underway.",
    "",
    body,
  ].join("\n");

describe("bot/utils/lateral-prompt", () => {
  it("ignores synthetic inputs that are not lateral prompts", () => {
    expect(
      formatLateralPromptNotice({ sessionID: "ses_a", text: "subagent milestone" }),
    ).toBeNull();
    expect(
      formatLateralPromptNotice({
        sessionID: "ses_a",
        text: "subagent milestone",
        metadata: { source: "subagent" },
      }),
    ).toBeNull();
  });

  it("renders the prompt body without the provenance header", () => {
    const notice = formatLateralPromptNotice({
      sessionID: "ses_target",
      text: withHeader("Check that staging returns 200 for /health and report the result here."),
      metadata: {
        lateral: {
          origin: "ses_sender",
          title: "Meta sessions for cross-session prompting",
          directory: "/home/gunther/opencode-dev",
        },
        key: "countdown-staging",
      },
    });

    expect(notice).toContain("Proactive task from");
    expect(notice).toContain(
      "Meta sessions for cross-session prompting (ses_sender)",
    );
    expect(notice).toContain(
      "<blockquote>Check that staging returns 200 for /health and report the result here.</blockquote>",
    );
    expect(notice).not.toContain("Lateral prompt from another agent session");
    expect(notice).not.toContain("one-way");
  });

  it("escapes HTML in the origin title and body", () => {
    const notice = formatLateralPromptNotice({
      sessionID: "ses_target",
      text: withHeader("use <b>bold</b> & don't break"),
      metadata: { lateral: { origin: "ses_sender", title: "a & b <c>" } },
    });

    expect(notice).toContain("a &amp; b &lt;c&gt;");
    expect(notice).toContain("use &lt;b&gt;bold&lt;/b&gt; &amp; don't break");
  });

  it("falls back to the whole text when the header is absent", () => {
    const notice = formatLateralPromptNotice({
      sessionID: "ses_target",
      text: "plain hand-off",
      metadata: { lateral: { origin: "ses_sender" } },
    });

    expect(notice).toContain("ses_sender");
    expect(notice).toContain("<blockquote>plain hand-off</blockquote>");
  });

  it("truncates long prompts and names an unknown origin", () => {
    const notice = formatLateralPromptNotice({
      sessionID: "ses_target",
      text: withHeader("x".repeat(5000)),
      metadata: { lateral: {} },
    });

    expect(notice).toContain("another session");
    expect(notice).toContain("…");
    expect(notice).not.toContain("x".repeat(1600));
  });
});
