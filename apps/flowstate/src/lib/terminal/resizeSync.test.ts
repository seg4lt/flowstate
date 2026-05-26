import { describe, expect, it } from "vitest";
import {
  fitColsToWidth,
  fitRowsToHeight,
  measureTerminalGrid,
  resolvedRowHeightPx,
} from "./resizeSync";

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

describe("resolvedRowHeightPx", () => {
  it("reads --term-row-height from the host when rows are not mounted yet", () => {
    const host = document.createElement("div");
    host.className = "wterm flowstate-terminal-host";
    host.style.setProperty("--term-row-height", "17px");
    host.style.fontSize = "13px";
    document.body.appendChild(host);
    expect(resolvedRowHeightPx(host)).toBe(17);
    host.remove();
  });
});

describe("measureTerminalGrid", () => {
  it("uses host clientHeight and row height for row count", () => {
    const container = document.createElement("div");
    const host = document.createElement("div");
    host.className = "wterm flowstate-terminal-host";
    host.style.setProperty("--term-row-height", "17px");
    host.style.width = "400px";
    host.style.height = "200px";
    host.style.padding = "0";
    container.style.width = "400px";
    container.style.height = "200px";
    container.appendChild(host);
    document.body.appendChild(container);

    Object.defineProperty(host, "clientHeight", { value: 200, configurable: true });
    Object.defineProperty(host, "clientWidth", { value: 400, configurable: true });
    Object.defineProperty(container, "clientWidth", { value: 400, configurable: true });

    const measured = measureTerminalGrid(container, host);
    expect(measured).not.toBeNull();
    expect(measured!.rows).toBe(Math.floor((200 - 1) / 17));
    container.remove();
  });
});
