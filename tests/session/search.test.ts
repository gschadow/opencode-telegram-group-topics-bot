import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  deepSearchSessions,
  foldForSearch,
  searchSessionTitles,
  textMatchesQuery,
} from "../../src/session/search.js";

const mocked = vi.hoisted(() => ({
  sessionListMock: vi.fn(),
  firstHistoryMock: vi.fn(),
  lastHistoryMock: vi.fn(),
}));

vi.mock("../../src/opencode/client.js", () => ({
  opencodeClient: {
    session: {
      list: mocked.sessionListMock,
    },
  },
}));

vi.mock("../../src/session/history.js", () => ({
  loadFirstSessionHistoryItems: mocked.firstHistoryMock,
  loadSessionHistoryItems: mocked.lastHistoryMock,
}));

function session(id: string, title: string, directory = "/repo", updated = 1_700_000_000_000) {
  return { id, title, directory, time: { created: updated, updated } };
}

function turn(role: "user" | "assistant", text: string) {
  return { role, text, created: 1 };
}

describe("session/search", () => {
  beforeEach(() => {
    mocked.sessionListMock.mockReset();
    mocked.firstHistoryMock.mockReset();
    mocked.lastHistoryMock.mockReset();
    // Never let a test read the real FTS index: the scan paths below are what
    // is under test, and the index is whole-machine state.
    vi.stubEnv("SESSION_INDEX_SCRIPT", "/nonexistent/session-index.py");
  });

  it("folds diacritics so jurisprudencia finds jurisprudência", () => {
    expect(foldForSearch("Jurisprudência")).toBe("jurisprudencia");
    expect(textMatchesQuery("Estudo de Jurisprudência", "jurisprudencia")).toBe(true);
    expect(textMatchesQuery("Socioaffective parenthood", "juris")).toBe(false);
  });

  it("trusts server title matches and maps them to hits", async () => {
    mocked.sessionListMock.mockResolvedValueOnce({
      data: [session("ses_a", "Jurisprudência study")],
      error: null,
    });

    const hits = await searchSessionTitles("juris", "/repo");

    expect(mocked.sessionListMock).toHaveBeenCalledWith({
      directory: "/repo",
      search: "juris",
      limit: 25,
      roots: true,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ id: "ses_a", matchedIn: "title" });
  });

  it("folds diacritics over recent titles when the server finds nothing", async () => {
    mocked.sessionListMock
      .mockResolvedValueOnce({ data: [], error: null })
      .mockResolvedValueOnce({
        data: [
          session("ses_a", "Estudo de Jurisprudência"),
          session("ses_b", "Unrelated work"),
        ],
        error: null,
      });

    const hits = await searchSessionTitles("jurisprudencia", "/repo");

    expect(mocked.sessionListMock).toHaveBeenLastCalledWith({
      directory: "/repo",
      limit: 300,
      roots: true,
    });
    expect(hits.map((hit) => hit.id)).toEqual(["ses_a"]);
  });

  it("scans the start and end of recent sessions when the title does not match", async () => {
    mocked.sessionListMock.mockResolvedValueOnce({
      data: [session("ses_a", "Some title"), session("ses_b", "Another title")],
      error: null,
    });
    mocked.firstHistoryMock.mockImplementation(async (sessionId: string) =>
      sessionId === "ses_a"
        ? [turn("user", "We need to gather the empirical jurisprudence sources")]
        : [turn("user", "Unrelated opening prompt")],
    );
    mocked.lastHistoryMock.mockResolvedValue([turn("assistant", "Done")]);

    const { hits, truncated } = await deepSearchSessions("jurisprudence", {
      directory: "/repo",
    });

    expect(truncated).toBe(false);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.id).toBe("ses_a");
    expect(hits[0]?.matchedIn).toBe("messages");
    expect(hits[0]?.snippet).toContain("empirical jurisprudence");
  });

  it("returns a snippet centred on the first message match", async () => {
    mocked.sessionListMock.mockResolvedValueOnce({ data: [session("ses_a", "T")], error: null });
    mocked.firstHistoryMock.mockResolvedValue([]);
    mocked.lastHistoryMock.mockResolvedValue([
      turn("assistant", "The final answer mentions jurisprudence in passing"),
    ]);

    const { hits } = await deepSearchSessions("jurisprudence");

    expect(hits[0]?.snippet).toContain("jurisprudence");
  });

  it("reports truncation when the scan budget is already spent", async () => {
    mocked.sessionListMock.mockResolvedValueOnce({
      data: [session("ses_a", "T"), session("ses_b", "U")],
      error: null,
    });
    mocked.firstHistoryMock.mockResolvedValue([]);
    mocked.lastHistoryMock.mockResolvedValue([]);

    const { truncated } = await deepSearchSessions("x", { budgetMs: -1 });

    expect(truncated).toBe(true);
  });
});
