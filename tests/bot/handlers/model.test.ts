import { describe, expect, it } from "vitest";
import {
  calculateModelsPaginationRange,
  filterCatalogModels,
  normalizeModelFilter,
  parseModelPageCallback,
} from "../../../src/bot/handlers/model.js";

describe("bot/handlers/model", () => {
  describe("normalizeModelFilter", () => {
    it("lowercases, trims and collapses whitespace", () => {
      expect(normalizeModelFilter("  Ollama  ")).toBe("ollama");
      expect(normalizeModelFilter("qwen   3")).toBe("qwen 3");
    });

    it("returns null for empty or non-string input", () => {
      expect(normalizeModelFilter("")).toBeNull();
      expect(normalizeModelFilter("   ")).toBeNull();
      expect(normalizeModelFilter(undefined)).toBeNull();
      expect(normalizeModelFilter(null)).toBeNull();
    });
  });

  describe("filterCatalogModels", () => {
    const catalog = [
      { providerID: "opencode", modelID: "deepseek-v4-flash" },
      { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" },
      { providerID: "google", modelID: "gemini-3.5-flash" },
      { providerID: "ollama", modelID: "qwen3.6:latest" },
      { providerID: "ollama", modelID: "superqwen-ablit:latest" },
    ];

    it("matches provider ids, model ids and provider/model ids", () => {
      expect(filterCatalogModels(catalog, "ollama").map((m) => m.modelID)).toEqual([
        "qwen3.6:latest",
        "superqwen-ablit:latest",
      ]);
      expect(filterCatalogModels(catalog, "gemini").map((m) => m.providerID)).toEqual(["google"]);
      expect(filterCatalogModels(catalog, "opencode-go/deepseek")).toHaveLength(1);
    });

    it("is case-insensitive and searches model names from any fragment", () => {
      expect(filterCatalogModels(catalog, "QWEN")).toHaveLength(2);
      expect(filterCatalogModels(catalog, "deepseek-v4")).toHaveLength(2);
    });

    it("returns every model when the filter is empty", () => {
      expect(filterCatalogModels(catalog, null)).toEqual(catalog);
      expect(filterCatalogModels(catalog, "  ")).toEqual(catalog);
    });

    it("returns an empty list when nothing matches", () => {
      expect(filterCatalogModels(catalog, "llama-9000")).toEqual([]);
    });
  });

  describe("parseModelPageCallback", () => {
    it("parses valid page callbacks", () => {
      expect(parseModelPageCallback("model:page:0")).toBe(0);
      expect(parseModelPageCallback("model:page:12")).toBe(12);
    });

    it("returns null for non-page callbacks", () => {
      expect(parseModelPageCallback("model:ollama:qwen3.6")).toBeNull();
      expect(parseModelPageCallback("model:page:-1")).toBeNull();
      expect(parseModelPageCallback("model:page:abc")).toBeNull();
      expect(parseModelPageCallback("model:browse")).toBeNull();
    });
  });

  describe("calculateModelsPaginationRange", () => {
    it("returns first page bounds", () => {
      expect(calculateModelsPaginationRange(25, 0, 10)).toEqual({
        page: 0,
        totalPages: 3,
        startIndex: 0,
        endIndex: 10,
      });
    });

    it("clamps page to the last page", () => {
      expect(calculateModelsPaginationRange(25, 99, 10)).toEqual({
        page: 2,
        totalPages: 3,
        startIndex: 20,
        endIndex: 25,
      });
    });

    it("handles empty models list safely", () => {
      expect(calculateModelsPaginationRange(0, 0, 10)).toEqual({
        page: 0,
        totalPages: 1,
        startIndex: 0,
        endIndex: 0,
      });
    });

    it("applies < pageSize boundary semantics using provided pageSize (not fixed 10)", () => {
      expect(calculateModelsPaginationRange(6, 0, 7)).toEqual({
        page: 0,
        totalPages: 1,
        startIndex: 0,
        endIndex: 6,
      });
    });

    it("applies == pageSize boundary semantics using provided pageSize (single full page)", () => {
      expect(calculateModelsPaginationRange(7, 99, 7)).toEqual({
        page: 0,
        totalPages: 1,
        startIndex: 0,
        endIndex: 7,
      });
    });

    it("applies > pageSize boundary semantics using provided pageSize with overflow on next page", () => {
      expect(calculateModelsPaginationRange(8, 0, 7)).toEqual({
        page: 0,
        totalPages: 2,
        startIndex: 0,
        endIndex: 7,
      });

      expect(calculateModelsPaginationRange(8, 1, 7)).toEqual({
        page: 1,
        totalPages: 2,
        startIndex: 7,
        endIndex: 8,
      });
    });
  });
});