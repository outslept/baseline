import { describe, expect, it } from "vitest";
import { normalizeQuery, q } from "./index";
import type { QueryBuilder } from "./index";

describe("q()", () => {
  it("renders an empty builder as an empty string", () => {
    expect(q().toString()).toBe("");
  });

  it.each<[string, () => QueryBuilder, string]>([
    ["baseline status", () => q().baseline("widely"), "baseline_status:widely"],
    ["group", () => q().group("css"), "group:css"],
    ["feature id", () => q().id("subgrid"), "id:subgrid"],
    ["snapshot", () => q().snapshot("ecmascript-2023"), "snapshot:ecmascript-2023"],
  ])("renders a single %s term", (_name, build, expected) => {
    expect(build().toString()).toBe(expected);
  });

  it("joins terms with AND in insertion order", () => {
    expect(q().group("css").baseline("widely").toString()).toBe(
      "group:css AND baseline_status:widely",
    );
  });

  it("is mutable: methods change the builder they are called on", () => {
    const query = q();
    query.group("css");
    expect(query.toString()).toBe("group:css");
  });

  it("clone() produces an independent copy", () => {
    const original = q().group("css");
    const copy = original.clone().baseline("widely");

    expect(original.toString()).toBe("group:css");
    expect(copy.toString()).toBe("group:css AND baseline_status:widely");
  });

  it("q(builder) copies the builder instead of sharing it", () => {
    const original = q().group("css");
    const derived = q(original);
    derived.baseline("widely");

    expect(original.toString()).toBe("group:css");
    expect(derived.toString()).toBe("group:css AND baseline_status:widely");
  });

  describe("validation", () => {
    it.each(["", "   "])("rejects blank id %j", (value) => {
      expect(() => q().id(value)).toThrow(TypeError);
    });

    it.each(["", "   "])("rejects blank group %j", (value) => {
      expect(() => q().group(value)).toThrow(TypeError);
    });

    it.each(["", "   "])("rejects blank snapshot %j", (value) => {
      expect(() => q().snapshot(value)).toThrow(TypeError);
    });

    it.each(["2024 01-01", "2024)-01-01", '2024"-01-01'])(
      "rejects an unsafe date range bound %j",
      (start) => {
        expect(() => normalizeQuery({ baselineDateRange: { start, end: "2024-12-31" } })).toThrow(
          TypeError,
        );
      },
    );
  });

  describe("quoting", () => {
    it("quotes values with whitespace", () => {
      expect(q().id("a b").toString()).toBe('id:"a b"');
    });

    it("escapes double quotes", () => {
      expect(q().id('a"b').toString()).toBe('id:"a\\"b"');
    });

    it("escapes backslashes", () => {
      expect(q().id("a\\b").toString()).toBe('id:"a\\\\b"');
    });
  });

  describe("raw terms", () => {
    it("keeps a lone raw term as is", () => {
      expect(q("group:css OR group:html").toString()).toBe("group:css OR group:html");
    });

    it("parenthesizes a raw term with whitespace when combined with others", () => {
      expect(q("group:css OR group:html").baseline("widely").toString()).toBe(
        "(group:css OR group:html) AND baseline_status:widely",
      );
    });

    it("does the same for custom()", () => {
      expect(q().custom("group:css OR group:html").baseline("widely").toString()).toBe(
        "(group:css OR group:html) AND baseline_status:widely",
      );
    });

    it("does not parenthesize a raw term without whitespace", () => {
      expect(q("group:css").baseline("widely").toString()).toBe(
        "group:css AND baseline_status:widely",
      );
    });
  });
});

describe("normalizeQuery()", () => {
  it("passes a string through", () => {
    expect(normalizeQuery("group:css")).toBe("group:css");
  });

  it("renders a builder", () => {
    expect(normalizeQuery(q().group("css"))).toBe("group:css");
  });

  it("renders a FeatureQuery object", () => {
    const result = normalizeQuery({ baselineStatus: "widely", group: "css" });

    expect(result).toContain("baseline_status:widely");
    expect(result).toContain("group:css");
    expect(result).toContain(" AND ");
  });

  it("renders a baseline date range", () => {
    expect(normalizeQuery({ baselineDateRange: { start: "2024-01-01", end: "2024-12-31" } })).toBe(
      "baseline_date:2024-01-01..2024-12-31",
    );
  });

  it("parenthesizes customQuery when combined with other fields", () => {
    const result = normalizeQuery({
      customQuery: "group:css OR group:html",
      baselineStatus: "widely",
    });

    expect(result).toContain("(group:css OR group:html)");
    expect(result).toContain("baseline_status:widely");
  });
});
