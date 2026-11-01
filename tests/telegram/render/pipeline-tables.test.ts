import { describe, expect, it } from "vitest";
import { renderTelegramMessage } from "../../../src/telegram/render/pipeline.js";

const narrowTable = `| Lot | Qty | Total |
|---|--:|--:|
| ASP-100 | 12 | 50.40 |
| BPC-25 | 40 | 34.00 |`;

const wideTable = `| Lot | Product name | Qty | Unit | Total | Batch | Expiry | Location |
|---|---|---|--:|--:|--:|---|---|
| ASP-100 | Acetylsalicylic acid 100mg | 12 | 4.20 | 50.40 | B-2291 | 2027-03-31 | Shelf A1 |
| BPC-25 | Bisoprolol fumarate 2.5mg | 40 | 0.85 | 34.00 | B-7741 | 2029-06-30 | Cool room C |`;

describe("telegram/render/pipeline table images", () => {
  it("keeps a table that fits inline, without an image request", () => {
    const { parts, images } = renderTelegramMessage(`Before\n\n${narrowTable}\n\nAfter`, {
      tableMaxWidth: 44,
      tableImages: true,
    });

    expect(images).toHaveLength(0);
    const text = parts.map((part) => part.text).join("\n");
    expect(text).toContain("ASP-100");
    expect(text).toContain("|");
    expect(parts[0]?.entities?.[0]?.type).toBe("pre");
  });

  it("turns a table that cannot fit into an image request plus a placeholder line", () => {
    const { parts, images } = renderTelegramMessage(`Before\n\n${wideTable}\n\nAfter`, {
      tableMaxWidth: 44,
      tableImages: true,
    });

    expect(images).toHaveLength(1);
    expect(images[0]?.index).toBe(1);
    expect(images[0]?.rows[0]).toContain("Location");
    expect(images[0]?.rows).toHaveLength(3);

    const text = parts.map((part) => part.text).join("\n");
    expect(text).toContain("📊 Table 1 — rendered as an image below");
    expect(text).not.toContain("Cool room C");
  });

  it("keeps the monospace table when images are disabled", () => {
    const { parts, images } = renderTelegramMessage(`Before\n\n${wideTable}`, {
      tableMaxWidth: 44,
      tableImages: false,
    });

    expect(images).toHaveLength(0);
    expect(parts.map((part) => part.text).join("\n")).toContain("Cool room C");
  });

  it("numbers multiple image tables in order", () => {
    const { images } = renderTelegramMessage(`${wideTable}\n\n${wideTable}`, {
      tableMaxWidth: 44,
      tableImages: true,
    });

    expect(images.map((image) => image.index)).toEqual([1, 2]);
  });
});
