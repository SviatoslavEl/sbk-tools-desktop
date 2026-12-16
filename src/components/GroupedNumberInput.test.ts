import { describe, expect, it } from "vitest";
import { canonicalNumberText, groupNumberText, groupedCaret, numberRangeIssue } from "./GroupedNumberInput";

describe("grouped numeric input", () => {
  it("reports invalid partial values and both endpoints while allowing optional blanks", () => {
    for (const raw of ["", "0", "33.3", "100"]) expect(numberRangeIssue(raw, "0", 100)).toBe("");
    expect(numberRangeIssue("500", 0, "100")).toContain("100");
    expect(numberRangeIssue("-1", 0, "100")).toContain("Минимум");
    for (const raw of ["-", ".", "NaN", "Infinity"]) expect(numberRangeIssue(raw, 0, 100)).toBeTruthy();
  });

  it("groups only the integer part and preserves editable precision and signs", () => {
    expect(groupNumberText("1220000.00")).toBe("1\u202f220\u202f000,00");
    expect(groupNumberText("− 12\u00a0345,")).toBe("-12\u202f345,");
    expect(groupNumberText("-")).toBe("-");
    expect(groupNumberText("")).toBe("");
    expect(groupNumberText(".50")).toBe(",50");
    expect(groupNumberText(1e-8)).toBe("0,00000001");
    expect(groupNumberText(1e21)).toBe("1\u202f000\u202f000\u202f000\u202f000\u202f000\u202f000\u202f000");
  });

  it("normalizes pasted spaces and keeps the insertion point when grouping changes", () => {
    expect(canonicalNumberText("1\u2009220\u202f000,01")).toBe("1220000.01");
    const display = groupNumberText("1123456.02");
    expect(groupedCaret(display, 2)).toBe(3);
    expect(groupedCaret(display, 8)).toBe(10);
    expect(groupedCaret(display, 0)).toBe(0);
    expect(groupedCaret(display, 99)).toBe(display.length);
  });
});
