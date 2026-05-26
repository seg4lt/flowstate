export const RESIZE_DEBOUNCE_MS = 100;

export interface TerminalDimensions {
  cols: number;
  rows: number;
  pixelWidth: number;
  pixelHeight: number;
}

export interface ResizeRequest {
  cols: number;
  rows: number;
  pixelWidth: number;
  pixelHeight: number;
}

/** Tiny slack for subpixel rounding when no viewport rows exist yet. */
const TERMINAL_VERTICAL_FIT_GUTTER_PX = 1;

function fitCellsToContent(contentSize: number, cellSize: number): number {
  if (
    !Number.isFinite(contentSize) ||
    !Number.isFinite(cellSize) ||
    contentSize <= 0 ||
    cellSize <= 0
  ) {
    return 1;
  }

  let count = Math.max(1, Math.floor(contentSize / cellSize));
  while (count > 1 && count * cellSize > contentSize) {
    count -= 1;
  }
  return count;
}

/** Shrink column count until cells fit inside the content box. */
export function fitColsToWidth(contentWidth: number, cellWidth: number): number {
  return fitCellsToContent(contentWidth, cellWidth);
}

export function fitRowsToHeight(contentHeight: number, cellHeight: number): number {
  return fitCellsToContent(contentHeight, cellHeight);
}

function liveTermRowMetrics(
  element: HTMLElement,
): { width: number; height: number } | null {
  const row = element.querySelector<HTMLElement>(".term-row");
  if (!row) {
    return null;
  }
  const rect = row.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return null;
  }
  return { width: rect.width, height: rect.height };
}

function parseCssLengthPx(raw: string, fontSizePx: number): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith("px")) {
    const px = parseFloat(trimmed);
    return px > 0 ? px : null;
  }
  if (trimmed.endsWith("em")) {
    const em = parseFloat(trimmed);
    return em > 0 ? em * fontSizePx : null;
  }
  if (trimmed.endsWith("rem")) {
    const rem = parseFloat(trimmed);
    const root =
      typeof getComputedStyle === "function"
        ? parseFloat(getComputedStyle(document.documentElement).fontSize)
        : 16;
    return rem > 0 ? rem * (root || 16) : null;
  }
  const n = parseFloat(trimmed);
  return n > 0 && n < 4 ? n * fontSizePx : n > 0 ? n : null;
}

/** Row height used by wterm layout (`--term-row-height` on .term-row). */
export function resolvedRowHeightPx(element: HTMLElement): number {
  if (typeof getComputedStyle === "function") {
    const style = getComputedStyle(element);
    const fontSize = parseFloat(style.fontSize) || 13;
    const rowVar = style.getPropertyValue("--term-row-height").trim();
    const fromVar = parseCssLengthPx(rowVar, fontSize);
    if (fromVar != null) {
      return fromVar;
    }
    const lineHeight = parseFloat(style.lineHeight);
    if (fontSize > 0 && lineHeight > 0) {
      if (lineHeight < 4) {
        return fontSize * lineHeight;
      }
      return lineHeight;
    }
  }

  const viewportRow = element.querySelector<HTMLElement>(
    ".term-grid > .term-row:not(.term-scrollback-row)",
  );
  if (viewportRow) {
    const h = viewportRow.getBoundingClientRect().height;
    if (h > 0) return h;
  }

  const live = liveTermRowMetrics(element);
  if (live && live.height > 0) {
    return live.height;
  }

  return 17;
}

/** Bottom Y (CSS px) inside the host where viewport rows must fit. */
function viewportBottomLimit(host: HTMLElement): number {
  const style = getComputedStyle(host);
  const padBottom = parseFloat(style.paddingBottom) || 0;
  return host.getBoundingClientRect().bottom - padBottom;
}

export function measureCharacterCell(
  element: HTMLElement,
): { width: number; height: number } | null {
  const rowHeight = resolvedRowHeightPx(element);
  const container = element.querySelector(".term-grid") ?? element;
  const row = document.createElement("div");
  row.className = "term-row";
  row.style.visibility = "hidden";
  row.style.position = "absolute";

  const probe = document.createElement("span");
  probe.textContent = "W";
  row.appendChild(probe);
  container.appendChild(row);

  const probeWidth = probe.getBoundingClientRect().width;
  row.remove();

  if (probeWidth <= 0) {
    const live = liveTermRowMetrics(element);
    if (!live) return null;
    return { width: live.width, height: rowHeight };
  }

  return {
    width: probeWidth,
    height: rowHeight,
  };
}

export function measureTerminalDimensions(
  element: HTMLElement,
  fallback: Pick<TerminalDimensions, "cols" | "rows">,
): TerminalDimensions {
  const rect = element.getBoundingClientRect();
  const pixelWidth = Math.floor(rect.width);
  const pixelHeight = Math.floor(rect.height);

  if (typeof getComputedStyle !== "function") {
    return {
      cols: fallback.cols,
      rows: fallback.rows,
      pixelWidth,
      pixelHeight,
    };
  }

  const style = getComputedStyle(element);

  const paddingX =
    (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  const paddingY =
    (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);

  let borderX = 0;
  let borderY = 0;
  if (style.boxSizing === "border-box") {
    borderX =
      (parseFloat(style.borderLeftWidth) || 0) +
      (parseFloat(style.borderRightWidth) || 0);
    borderY =
      (parseFloat(style.borderTopWidth) || 0) +
      (parseFloat(style.borderBottomWidth) || 0);
  }

  const contentWidth = Math.max(0, rect.width - paddingX - borderX);
  const contentHeight = Math.max(
    0,
    rect.height - paddingY - borderY - TERMINAL_VERTICAL_FIT_GUTTER_PX,
  );
  const rowHeight = resolvedRowHeightPx(element);

  if (rowHeight <= 0) {
    return {
      cols: fallback.cols,
      rows: fallback.rows,
      pixelWidth,
      pixelHeight,
    };
  }

  const charWidth =
    measureCharacterCell(element)?.width ??
    liveTermRowMetrics(element)?.width ??
    8;

  return {
    cols: fitColsToWidth(contentWidth, charWidth),
    rows: fitRowsToHeight(contentHeight, rowHeight),
    pixelWidth,
    pixelHeight,
  };
}

/**
 * Shave rows only when the last viewport row extends past the host bottom.
 * Does not under-allocate rows (which leaves empty space at the top).
 */
export function rowsAfterViewportOverflowCheck(
  host: HTMLElement,
  rows: number,
): number {
  const viewportRows = host.querySelectorAll<HTMLElement>(
    ".term-grid > .term-row:not(.term-scrollback-row)",
  );
  if (viewportRows.length === 0) {
    return rows;
  }

  const limit = viewportBottomLimit(host);
  const last = viewportRows[viewportRows.length - 1]!;
  const overflowPx = last.getBoundingClientRect().bottom - limit;
  if (overflowPx <= 0.5) {
    return rows;
  }

  const rowHeight = resolvedRowHeightPx(host);
  const shave = Math.max(1, Math.ceil(overflowPx / rowHeight));
  return Math.max(1, rows - shave);
}

/** Pin viewport to the top — avoids a blank band above TUIs after resize. */
export function resetTerminalViewportScroll(host: HTMLElement): void {
  if (host.scrollTop !== 0) {
    host.scrollTop = 0;
  }
}

/**
 * Measure cols/rows from the host's client box. Width uses the outer container
 * when the grid is still narrower than the pane; height uses wterm clientHeight.
 */
export function measureTerminalGrid(
  container: HTMLElement,
  wtermElement: HTMLElement,
  fallback: Pick<TerminalDimensions, "cols" | "rows"> = { cols: 80, rows: 24 },
): TerminalDimensions | null {
  const width = Math.max(container.clientWidth, wtermElement.clientWidth);
  const height = wtermElement.clientHeight;
  if (width < 1 || height < 1) {
    return null;
  }

  const rowHeight = resolvedRowHeightPx(wtermElement);
  if (rowHeight <= 0) {
    return {
      cols: fallback.cols,
      rows: fallback.rows,
      pixelWidth: width,
      pixelHeight: height,
    };
  }

  const charWidth =
    measureCharacterCell(wtermElement)?.width ??
    liveTermRowMetrics(wtermElement)?.width ??
    8;

  const contentHeight = Math.max(0, height - TERMINAL_VERTICAL_FIT_GUTTER_PX);
  const rows = fitRowsToHeight(contentHeight, rowHeight);

  return {
    cols: fitColsToWidth(width, charWidth),
    rows,
    pixelWidth: width,
    pixelHeight: height,
  };
}

export function prepareTerminalElement(element: HTMLElement): void {
  element.style.boxSizing = "border-box";
  element.style.width = "100%";
  element.style.height = "100%";
  element.style.minWidth = "0";
  element.style.minHeight = "0";
}

export class ResizeDebouncer {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending: ResizeRequest | null = null;
  private lastApplied: ResizeRequest | null = null;

  schedule(request: ResizeRequest, flush: (request: ResizeRequest) => void): void {
    if (
      this.lastApplied &&
      this.lastApplied.cols === request.cols &&
      this.lastApplied.rows === request.rows
    ) {
      return;
    }

    this.pending = request;

    if (this.timer !== null) {
      clearTimeout(this.timer);
    }

    this.timer = setTimeout(() => {
      this.timer = null;
      const next = this.pending;
      if (!next) {
        return;
      }

      if (
        this.lastApplied &&
        this.lastApplied.cols === next.cols &&
        this.lastApplied.rows === next.rows
      ) {
        this.pending = null;
        return;
      }

      this.lastApplied = next;
      this.pending = null;
      flush(next);
    }, RESIZE_DEBOUNCE_MS);
  }

  markApplied(request: ResizeRequest): void {
    this.lastApplied = request;
    this.pending = null;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  clear(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = null;
    this.lastApplied = null;
  }
}
