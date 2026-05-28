import { describe, expect, it } from "vitest";
import { fitColsToWidth, fitRowsToHeight } from "./resizeSync";

describe("fitRowsToHeight", () => {
  it("shrinks rows when floor over-estimates fit", () => {
    expect(fitRowsToHeight(500, 16)).toBe(31);
    expect(31 * 16).toBeLessThanOrEqual(500);
    expect(32 * 16).toBeGreaterThan(500);
  });

  it("keeps at least one row for tiny panes", () => {
    expect(fitRowsToHeight(10, 16)).toBe(1);
  });

  it("uses exact fit when dimensions align", () => {
    expect(fitRowsToHeight(320, 16)).toBe(20);
    expect(20 * 16).toBe(320);
  });

  it("uses fractional row height without allocating a clipped extra row", () => {
    expect(fitRowsToHeight(100, 16.7)).toBe(5);
    expect(5 * 16.7).toBeLessThanOrEqual(100);
    expect(6 * 16.7).toBeGreaterThan(100);
  });

  it("keeps a valid minimum for unusable measurements", () => {
    expect(fitRowsToHeight(100, 0)).toBe(1);
    expect(fitRowsToHeight(100, Number.NaN)).toBe(1);
    expect(fitRowsToHeight(0, 16)).toBe(1);
  });
});

describe("fitColsToWidth", () => {
  it("shrinks cols when floor over-estimates fit", () => {
    expect(fitColsToWidth(800, 9.5)).toBe(84);
    expect(84 * 9.5).toBeLessThanOrEqual(800);
  });

  it("collapses to one column when cell width equals pane width", () => {
    expect(fitColsToWidth(800, 800)).toBe(1);
    expect(fitColsToWidth(800, 9)).toBeGreaterThan(1);
  });

  it("keeps a valid minimum for unusable measurements", () => {
    expect(fitColsToWidth(800, 0)).toBe(1);
    expect(fitColsToWidth(Number.NaN, 9)).toBe(1);
  });
});
