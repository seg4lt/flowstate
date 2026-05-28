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
