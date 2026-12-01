import { describe, expect, it } from "vitest";
import {
  buildComparePreamble,
  buildGateKeyboard,
  dropSelfHits,
  formatGateMessage,
  parseSessionGateCallback,
  peekGatePrompt,
  stashGatePrompt,
  takeGatePrompt,
  type GateHit,
} from "../../src/session/gate.js";

function hit(overrides: Partial<GateHit> = {}): GateHit {
  return {
    id: "ses_abc",
    title: "Fan spinning due to Llama servers?",
    directory: "/repo",
    updated: Date.now() - 2 * 86_400_000,
    coverage: 0.82,
    titleCoverage: 0.9,
    score: 6.4,
    matchedTerms: ["fan", "llama"],
    snippet: "… the llama server was spinning the fan …",
    ...overrides,
  };
}

function stash(scopeKey: string, hits: GateHit[] = [hit()]) {
  return stashGatePrompt({
    scopeKey,
    chatId: -1001,
    threadId: 42,
    text: "the fan keeps spinning because of llama",
    fileParts: [],
    responseMode: "text_only",
    hits,
  });
}

describe("session/gate", () => {
  it("issues a token and hands the pending prompt back once", () => {
    const pending = stash("chat:-1001:9001");
    expect(pending.token).toMatch(/^[0-9a-f]{8}$/);
    expect(peekGatePrompt(pending.token)?.text).toContain("fan keeps spinning");

    expect(takeGatePrompt(pending.token)?.scopeKey).toBe("chat:-1001:9001");
    expect(takeGatePrompt(pending.token)).toBeUndefined();
  });

  it("keeps one open gate per scope and forgets the replaced one", () => {
    const first = stash("chat:-1001:9002");
    const second = stash("chat:-1001:9002");
    expect(peekGatePrompt(first.token)).toBeUndefined();
    expect(peekGatePrompt(second.token)?.token).toBe(second.token);
    takeGatePrompt(second.token);
  });

  it("parses its own callback data and ignores everything else", () => {
    expect(parseSessionGateCallback("sg:c:deadbeef")).toEqual({
      action: "compare",
      token: "deadbeef",
    });
    expect(parseSessionGateCallback("sg:s:deadbeef")).toEqual({
      action: "send",
      token: "deadbeef",
    });
    expect(parseSessionGateCallback("sg:x:deadbeef")).toBeNull();
    expect(parseSessionGateCallback("session:ses_123")).toBeNull();
    expect(parseSessionGateCallback(undefined)).toBeNull();
  });

  it("never points the user at the topic's own session", () => {
    const hits = [hit({ id: "ses_own" }), hit({ id: "ses_other" })];
    expect(dropSelfHits(hits, ["ses_own"]).map((h) => h.id)).toEqual(["ses_other"]);
  });

  it("renders the match percentage and escapes session titles", () => {
    const text = formatGateMessage([hit({ title: "Fix <b>markup</b> & stuff" })]);
    expect(text).toContain("90%");
    expect(text).toContain("Fix &lt;b&gt;markup&lt;/b&gt; &amp; stuff");
    expect(text).not.toContain("<b>markup</b>");
  });

  it("puts compare/continue/send buttons on the keyboard", () => {
    const keyboard = buildGateKeyboard([hit()], "deadbeef");
    const data = keyboard.inline_keyboard
      .flat()
      .map((button) => ("callback_data" in button ? button.callback_data : undefined))
      .filter(Boolean);
    expect(data).toEqual(["sg:c:deadbeef", "sg:d:deadbeef", "sg:s:deadbeef"]);
  });

  it("tells the model to compare before doing the work", () => {
    const preamble = buildComparePreamble([hit({ id: "ses_old", title: "Old work" })]);
    expect(preamble).toContain("ses_old");
    expect(preamble).toContain("Old work");
    expect(preamble).toContain("Do not start implementing");
  });
});
