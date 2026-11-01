import { describe, expect, it } from "vitest";
import { parseTelegramBlocks } from "../../../src/telegram/render/block-parser.js";

const tableFrom = (markdown: string) => {
  const blocks = parseTelegramBlocks(markdown);
  const table = blocks.find((block) => block.type === "table");
  return table?.type === "table" ? table.rows : null;
};

describe("telegram/render table repair", () => {
  it("repairs a separator row with fewer cells than the header", () => {
    const rows = tableFrom(
      [
        "| Lot | Product name | Manufacturer | Country | Qty | Unit | Total | Batch | Expiry | Location |",
        "|---|---|--:|--:|--:|---|---|---|",
        "| ASP-100 | Acetylsalicylic acid | Bayer | Germany | 12 | 4.20 | 50.40 | B-2291 | 2027-03-31 | Shelf A1 |",
      ].join("\n"),
    );

    expect(rows).not.toBeNull();
    expect(rows?.[0]).toHaveLength(10);
    expect(rows?.[1]).toHaveLength(10);
    expect(rows?.[1]?.[9]).toBe("Shelf A1");
  });

  it("pads a body row that is short and trims one that is too long", () => {
    const rows = tableFrom(
      [
        "| a | b | c |",
        "|---|---|---|",
        "| 1 | 2 |",
        "| 4 | 5 | 6 | 7 |",
      ].join("\n"),
    );

    expect(rows?.[1]).toEqual(["1", "2", ""]);
    expect(rows?.[2]).toEqual(["4", "5", "6"]);
  });

  it("leaves a well-formed table untouched", () => {
    const rows = tableFrom(["| a | b |", "|:--|--:|", "| 1 | 2 |"].join("\n"));
    expect(rows).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });

  it("does not touch pipes inside a fenced code block", () => {
    const blocks = parseTelegramBlocks(
      ["```", "| a | b |", "|---|---|", "```"].join("\n"),
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.type).toBe("code");
  });

  it("does not touch an escaped pipe", () => {
    const blocks = parseTelegramBlocks(["| a \\| b | c |", "|---|---|", "| 1 | 2 |"].join("\n"));
    expect(blocks.some((block) => block.type === "table")).toBe(true);
    const rows = tableFrom(["| a \\| b | c |", "|---|---|", "| 1 | 2 |"].join("\n"));
    expect(rows?.[0]).toEqual(["a | b", "c"]);
  });
});
