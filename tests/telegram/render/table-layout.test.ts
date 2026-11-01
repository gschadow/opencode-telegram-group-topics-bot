import { describe, expect, it } from "vitest";
import {
  DEFAULT_TABLE_FIT_WIDTH,
  displayWidth,
  layoutTable,
  wrapCellText,
} from "../../../src/telegram/render/table-layout.js";

const sample = [
  ["Lot", "Product name", "Qty", "Total"],
  ["ASP-100", "Acetylsalicylic acid 100mg", "12", "50.40"],
  ["BPC-25", "Bisoprolol fumarate 2.5mg", "40", "34.00"],
];

describe("telegram/render/table-layout", () => {
  it("keeps a narrow table on one line per row and reports that it fits", () => {
    const layout = layoutTable([["Lot", "Qty"], ["ASP-100", "12"]]);
    expect(layout.fits).toBe(true);
    // Qty is a numeric column, so its values are right-aligned.
    expect(layout.lines).toEqual(["Lot     |  Qty", "--------+-----", "ASP-100 |   12"]);
  });

  it("never exceeds the width cap when a layout inside it exists", () => {
    for (const maxWidth of [44, 60, 80]) {
      const layout = layoutTable(sample, { maxWidth });
      expect(layout.fits).toBe(true);
      expect(layout.width).toBeLessThanOrEqual(maxWidth);
    }
  });

  it("falls back to the natural width when the cap is below the minimum", () => {
    const layout = layoutTable(sample, { maxWidth: 12 });
    expect(layout.fits).toBe(false);
  });

  it("wraps cell text inside its column instead of widening the table", () => {
    const layout = layoutTable(sample, { maxWidth: 48 });
    expect(layout.fits).toBe(true);
    expect(layout.lines.length).toBeGreaterThan(sample.length + 1);
    for (const line of layout.lines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(48);
    }
  });

  it("never breaks a word just to squeeze a table under the cap", () => {
    const eightColumns = [
      ["Lot", "Product name", "Qty", "Unit", "Total", "Batch", "Expiry", "Location"],
      ["ASP-100", "Acetylsalicylic acid 100mg", "12", "4.20", "50.40", "B-2291", "2027-03-31", "Shelf A1"],
    ];
    // This table needs 80 columns without breaking a word; a cap below that
    // must not produce "Acetylsali / cylic", it must report that it does not fit.
    const tight = layoutTable(eightColumns, { maxWidth: 76 });
    expect(tight.fits).toBe(false);
    expect(tight.lines.join("\n")).not.toContain("Acetylsali\n");

    const roomy = layoutTable(eightColumns, { maxWidth: 80 });
    expect(roomy.fits).toBe(true);
    expect(roomy.lines.join("\n")).toContain("Acetylsalicylic");
    expect(DEFAULT_TABLE_FIT_WIDTH).toBe(88);
  });

  it("reports fits=false for a table that cannot be squeezed", () => {
    const wide = [
      ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N"],
      ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14"],
    ];
    const layout = layoutTable(wide, { maxWidth: 40 });
    expect(layout.fits).toBe(false);
    expect(layout.width).toBeGreaterThan(40);
  });

  it("right-aligns numeric columns", () => {
    const layout = layoutTable(
      [
        ["Item", "Qty"],
        ["ab", "1"],
        ["c", "1234"],
      ],
      { maxWidth: 40 },
    );
    // The numeric cell is padded on the left, the text cell on the right.
    expect(layout.lines[2]).toBe("ab   |    1");
    expect(layout.lines[3]).toBe("c    | 1234");
  });

  it("counts wide characters (CJK/emoji) as two cells and never splits them", () => {
    expect(displayWidth("abc")).toBe(3);
    expect(displayWidth("表格")).toBe(4);
    expect(wrapCellText("表格內容", 4)).toEqual(["表格", "內容"]);
  });

  it("hard-breaks a token that is wider than the column", () => {
    expect(wrapCellText("https://example.com/very/long/path", 10)).toEqual([
      "https://ex",
      "ample.com/",
      "very/long/",
      "path",
    ]);
  });

  it("returns an empty layout for an empty table", () => {
    expect(layoutTable([])).toEqual({ width: 0, lines: [], columnWidths: [], fits: true });
  });
});
