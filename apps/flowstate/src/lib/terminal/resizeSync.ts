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

const TERMINAL_VERTICAL_FIT_GUTTER_PX = 2;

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

export function measureCharacterCell(
  element: HTMLElement,
): { width: number; height: number } | null {
  const live = liveTermRowMetrics(element);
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
  const probeHeight = row.getBoundingClientRect().height;
  row.remove();

  if (probeWidth <= 0 || probeHeight <= 0) {
    return live;
  }

  if (!live) {
    return { width: probeWidth, height: probeHeight };
  }

  // Row width tracks the container when cols=1, not glyph width. Use the
  // probe for width; live row height avoids bottom-row clipping.
  return {
    width: probeWidth,
    height: Math.max(live.height, probeHeight),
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
    rect.height -
      paddingY -
      borderY -
      TERMINAL_VERTICAL_FIT_GUTTER_PX,
  );
  const charSize = measureCharacterCell(element);

  if (!charSize) {
    return {
      cols: fallback.cols,
      rows: fallback.rows,
      pixelWidth,
      pixelHeight,
    };
  }

  return {
    cols: fitColsToWidth(contentWidth, charSize.width),
    rows: fitRowsToHeight(contentHeight, charSize.height),
    pixelWidth,
    pixelHeight,
  };
}

/**
 * Measure cols/rows from the **parent container** (full dock pane), not the wterm
 * element: the grid is only as wide as its column count, so measuring wterm itself
 * underestimates width and leaves empty space on the right.
 */
export function measureTerminalGrid(
  container: HTMLElement,
  wtermElement: HTMLElement,
  fallback: Pick<TerminalDimensions, "cols" | "rows"> = { cols: 80, rows: 24 },
): TerminalDimensions | null {
  const containerRect = container.getBoundingClientRect();
  if (containerRect.width < 1 || containerRect.height < 1) {
    return null;
  }

  const charSize = measureCharacterCell(wtermElement);
  if (!charSize) {
    return {
      cols: fallback.cols,
      rows: fallback.rows,
      pixelWidth: Math.floor(containerRect.width),
      pixelHeight: Math.floor(containerRect.height),
    };
  }

  const style = getComputedStyle(wtermElement);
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

  const contentWidth = Math.max(0, containerRect.width - paddingX - borderX);
  const contentHeight = Math.max(
    0,
    containerRect.height -
      paddingY -
      borderY -
      TERMINAL_VERTICAL_FIT_GUTTER_PX,
  );

  return {
    cols: fitColsToWidth(contentWidth, charSize.width),
    rows: fitRowsToHeight(contentHeight, charSize.height),
    pixelWidth: Math.floor(containerRect.width),
    pixelHeight: Math.floor(containerRect.height),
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
