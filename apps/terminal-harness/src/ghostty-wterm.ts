import type { GhosttyCore } from "@wterm/ghostty";
import type { WTerm } from "@wterm/dom";

/** Patched renderer internals — @wterm/dom keeps scrollback rows private. */
type ScrollbackRenderer = {
  _scrollbackRowEls: HTMLDivElement[];
  _renderedScrollbackCount: number;
  _flowstateForceRedraw?: boolean;
  rows: number;
  cols: number;
  prevCursorRow: number;
  prevCursorCol: number;
  prevRowBg: string[];
  prevContainerBg: string;
  rowEls: HTMLDivElement[];
  container: HTMLElement;
  setup: (cols: number, rows: number) => void;
  render: (core: GhosttyCore) => void;
  _buildRowContent: (
    rowEl: HTMLDivElement,
    getCell: (col: number) => { char: number; fg: number; bg: number; flags: number },
    lineLen: number,
    cursorCol: number,
    rowIndex: number,
  ) => void;
  _buildScrollbackRowEl(core: GhosttyCore, sbOffset: number): HTMLDivElement;
  syncScrollback(core: GhosttyCore): void;
};

const BOTTOM_TOLERANCE_PX = 5;
const scrollbackCache = new WeakMap<GhosttyCore, string[]>();
export function getScrollbackCacheSize(core: GhosttyCore): number {
  return scrollbackCache.get(core)?.length ?? 0;
}
export function peekScrollbackCache(core: GhosttyCore): string[] {
  return [...(scrollbackCache.get(core) ?? [])];
}
const altScreenWas = new WeakMap<WTerm, boolean>();

/** fzf/autocomplete exit / clear sequences — often split across PTY chunks. */
const CLEAR_SCREEN_RE =
  /\x1b\[\?1049l|\x1b\[\?47l|\x1b\[2J|\x1b\[3J|\x1b\[1;1H\x1b\[2J|\x1b\[H\x1b\[2J|\x1b\[2K|\x1b\[K|\x1b\[0m|\x1b\[?25h|\x1b\[?1006l|\x1b\[?1000l/;
const ENTER_ALT_RE = /\x1b\[\?1049h|\x1b\[\?47h/;

function wtermFlags(wt: WTerm): { _shouldScrollToBottom: boolean } {
  return wt as unknown as { _shouldScrollToBottom: boolean };
}

function maxScrollTop(host: HTMLElement): number {
  return Math.max(0, host.scrollHeight - host.clientHeight);
}

function isAtBottom(host: HTMLElement): boolean {
  const max = maxScrollTop(host);
  return max <= 0 || max - host.scrollTop <= BOTTOM_TOLERANCE_PX;
}

function isBlockCodepoint(cp: number): boolean {
  return cp >= 0x2580 && cp <= 0x259f;
}

const DEFAULT_COLOR = 256;
const FLAG_DIM = 0x02;
const FLAG_REVERSE = 0x20;
const FLAG_INVISIBLE = 0x40;
const MENU_FLAGS = FLAG_DIM | FLAG_REVERSE | FLAG_INVISIBLE;

function sanitizeCellChar(cp: number): number {
  return isBlockCodepoint(cp) ? 32 : cp;
}

function isGrayRgb(packed: number): boolean {
  const r = (packed >> 16) & 0xff;
  const g = (packed >> 8) & 0xff;
  const b = packed & 0xff;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return max - min <= 24 && max >= 24;
}

function cellHasMenuStyling(cell: {
  flags: number;
  fgRgb?: number;
  bgRgb?: number;
}): boolean {
  if (cell.flags & MENU_FLAGS) return true;
  if (cell.bgRgb !== undefined) return true;
  if (cell.fgRgb !== undefined && isGrayRgb(cell.fgRgb)) return true;
  return false;
}

function sanitizeCellForPrimary(cell: {
  char: number;
  fg: number;
  bg: number;
  flags: number;
  fgRgb?: number;
  bgRgb?: number;
}) {
  const cp = sanitizeCellChar(cell.char);
  if (cp === 32 || cp < 32) {
    return { char: 32, fg: DEFAULT_COLOR, bg: DEFAULT_COLOR, flags: 0 };
  }
  if (cellHasMenuStyling(cell)) {
    return { char: cp, fg: DEFAULT_COLOR, bg: DEFAULT_COLOR, flags: 0 };
  }
  return { ...cell, char: cp };
}

function readViewportRow(core: GhosttyCore, row: number): string {
  const cols = core.getCols();
  let out = "";
  for (let col = 0; col < cols; col++) {
    const cp = sanitizeCellChar(core.getCell(row, col).char);
    out += cp >= 32 ? String.fromCodePoint(cp) : " ";
  }
  return out.trimEnd();
}

/** @wterm/ghostty WASM returns count but get_scrollback_line is unimplemented (always len 0). */
function wasmScrollbackReadable(core: GhosttyCore, count: number): boolean {
  if (count === 0) return false;
  return core.getScrollbackLineLen(0) > 0 || core.getScrollbackLineLen(count - 1) > 0;
}

function buildScrollbackRowFromText(renderer: ScrollbackRenderer, text: string): HTMLDivElement {
  const rowEl = document.createElement("div");
  rowEl.className = "term-row term-scrollback-row";
  const lineLen = text.length;
  renderer._buildRowContent(
    rowEl,
    (col) => ({
      char: col < lineLen ? sanitizeCellChar(text.charCodeAt(col)) : 32,
      fg: 256,
      bg: 256,
      flags: 0,
    }),
    lineLen,
    -1,
    -1,
  );
  return rowEl;
}

function syncHasScrollbackClass(host: HTMLElement | null, hasRows: boolean): void {
  if (!host) return;
  host.classList.toggle("has-scrollback", hasRows);
}

function syncAltScreenClass(host: HTMLElement | null, onAltScreen: boolean): void {
  if (!host) return;
  host.classList.toggle("wterm-alt-screen", onAltScreen);
}

function asWriteString(data: string | Uint8Array): string {
  return typeof data === "string" ? data : new TextDecoder().decode(data);
}

function shouldForceRedraw(data: string | Uint8Array, wasAlt: boolean, nowAlt: boolean): boolean {
  if (wasAlt && !nowAlt) return true;
  return CLEAR_SCREEN_RE.test(asWriteString(data));
}

function rowHasBlockCells(core: GhosttyCore, row: number): boolean {
  const cols = core.getCols();
  for (let col = 0; col < cols; col++) {
    if (isBlockCodepoint(core.getCell(row, col).char)) return true;
  }
  return false;
}

function rowDomStale(rowEl: HTMLElement, core: GhosttyCore, row: number): boolean {
  if (rowEl.querySelector(".term-block")) return !rowHasBlockCells(core, row);
  if (rowEl.style.background || rowEl.style.boxShadow) {
    return !rowHasBlockCells(core, row);
  }
  return false;
}

function hostHasStaleArtifacts(renderer: ScrollbackRenderer, core: GhosttyCore): boolean {
  for (let r = 0; r < renderer.rows; r++) {
    const el = renderer.rowEls[r];
    if (el && rowDomStale(el, core, r)) return true;
  }
  for (const el of renderer._scrollbackRowEls) {
    if (el.querySelector(".term-block")) return true;
    if (el.style.background || el.style.boxShadow) return true;
  }
  return renderer.container.querySelector(".term-scrollback-row .term-block") != null;
}

function clearRowChrome(rowEl: HTMLElement): void {
  rowEl.style.background = "";
  rowEl.style.boxShadow = "";
}

function repaintAllRows(renderer: ScrollbackRenderer, core: GhosttyCore): void {
  const rows = core.getRows();
  const cols = core.getCols();
  if (rows !== renderer.rows || cols !== renderer.cols) {
    renderer.setup(cols, rows);
  }

  // Alt-screen overlays can paint block glyphs into scrollback DOM; rebuild it.
  for (const el of renderer._scrollbackRowEls) el.remove();
  renderer._scrollbackRowEls = [];
  renderer.container
    .querySelectorAll(".term-scrollback-row")
    .forEach((el) => el.remove());
  renderer._renderedScrollbackCount = 0;
  renderer.syncScrollback(core);

  // wterm sets .term-grid background from the last viewport cell; fzf can leave this gray.
  renderer.container.style.background = "";
  renderer.prevContainerBg = "";

  renderer.prevRowBg = new Array(rows).fill("");

  const cursor = core.getCursor();
  for (let r = 0; r < rows; r++) {
    const rowEl = renderer.rowEls[r]!;
    clearRowChrome(rowEl);
    const hasCursor = r === cursor.row;
    const cCol = hasCursor && cursor.visible ? cursor.col : -1;
    renderer._buildRowContent(
      rowEl,
      (col) => sanitizeCellForPrimary(core.getCell(r, col)),
      cols,
      cCol,
      r,
    );
  }
  renderer.prevCursorRow = cursor.row;
  renderer.prevCursorCol = cursor.col;
}

/** Never paint block glyphs in the primary screen — fzf uses them only on alt screen. */
export function patchWTermBuildRowContent(
  renderer: ScrollbackRenderer,
  isAltScreen: () => boolean,
): void {
  const original = renderer._buildRowContent.bind(renderer);
  renderer._buildRowContent = function (rowEl, getCell, lineLen, cursorCol, rowIndex) {
    if (!isAltScreen()) {
      clearRowChrome(rowEl);
      original(
        rowEl,
        (col) => sanitizeCellForPrimary(getCell(col)),
        lineLen,
        cursorCol,
        rowIndex,
      );
      // Scrollback rows use rowIndex -1; wterm may still set a row-level background.
      if (rowIndex < 0) clearRowChrome(rowEl);
      return;
    }
    original(rowEl, getCell, lineLen, cursorCol, rowIndex);
  };
}

/** Repaint every row when overlays (fzf, autocomplete) leave stale block DOM. */
export function patchWTermRenderer(renderer: ScrollbackRenderer): void {
  const original = renderer.render.bind(renderer);
  renderer.render = function (core: GhosttyCore) {
    // Primary screen: always sync full DOM from the buffer. wterm only repaints
    // "dirty" rows, which leaves fzf/autocomplete block/reverse-video chrome behind.
    if (!core.usingAltScreen() || this._flowstateForceRedraw) {
      this._flowstateForceRedraw = false;
      repaintAllRows(this, core);
      return;
    }
    original(core);
  };
}

/** @wterm/dom 0.3.0 only appends offset-0 rows; rebuild full scrollback on change. */
export function patchWTermScrollback(renderer: ScrollbackRenderer): void {
  renderer.syncScrollback = function (core: GhosttyCore) {
    const scrollbackCount = core.getScrollbackCount();
    if (scrollbackCount === this._renderedScrollbackCount) return;

    const host = this.container.parentElement as HTMLElement | null;
    const savedScrollTop = host?.scrollTop ?? 0;
    const wasAtBottom = host ? isAtBottom(host) : true;

    for (const el of this._scrollbackRowEls) el.remove();
    this._scrollbackRowEls = [];

    if (scrollbackCount === 0) {
      this._renderedScrollbackCount = 0;
      scrollbackCache.delete(core);
      syncHasScrollbackClass(host, false);
      return;
    }

    const cache = scrollbackCache.get(core) ?? [];
    const useCache = !wasmScrollbackReadable(core, scrollbackCount);
    const firstGridRow = this.rowEls[0] ?? null;
    const fragment = document.createDocumentFragment();

    if (useCache) {
      while (cache.length > scrollbackCount) cache.shift();
      for (const text of cache) {
        const rowEl = buildScrollbackRowFromText(this, text);
        fragment.appendChild(rowEl);
        this._scrollbackRowEls.push(rowEl);
      }
    } else {
      for (let sbOffset = scrollbackCount - 1; sbOffset >= 0; sbOffset--) {
        const rowEl = this._buildScrollbackRowEl(core, sbOffset);
        fragment.appendChild(rowEl);
        this._scrollbackRowEls.push(rowEl);
      }
    }

    if (this._scrollbackRowEls.length > 0) {
      this.container.insertBefore(fragment, firstGridRow);
    }
    this._renderedScrollbackCount = scrollbackCount;
    syncHasScrollbackClass(host, this._scrollbackRowEls.length > 0);

    if (!host) return;
    if (wasAtBottom) {
      host.scrollTop = maxScrollTop(host);
    } else if (savedScrollTop > 0) {
      host.scrollTop = Math.min(savedScrollTop, maxScrollTop(host));
    }
  };
}

export function patchWTermScrollToBottom(wt: WTerm, host: HTMLElement): void {
  (wt as unknown as { _scrollToBottom: () => void })._scrollToBottom = () => {
    host.scrollTop = maxScrollTop(host);
  };
}

function applyScrollbackCapture(
  wt: WTerm,
  core: GhosttyCore,
  beforeCount: number,
  snapshots: string[],
): void {
  const afterCount = core.getScrollbackCount();
  if (afterCount <= beforeCount) return;

  const added = afterCount - beforeCount;
  const cache = scrollbackCache.get(core) ?? [];
  for (let i = 0; i < added && i < snapshots.length; i++) {
    cache.push(snapshots[i]!);
  }
  while (cache.length > afterCount) cache.shift();
  scrollbackCache.set(core, cache);

  const renderer = (wt as unknown as { renderer: ScrollbackRenderer | null }).renderer;
  if (renderer) {
    renderer._renderedScrollbackCount = Math.min(renderer._renderedScrollbackCount, beforeCount);
    renderer.syncScrollback(core);
  }
}

function internalBridge(wt: WTerm): GhosttyCore | null {
  return (wt as unknown as { bridge: GhosttyCore | null }).bridge;
}

/** Snapshot viewport rows before write — scrollback count updates synchronously on write. */
export function patchWTermWrite(wt: WTerm, host: HTMLElement): void {
  const original = wt.write.bind(wt);
  wt.write = function (data: string | Uint8Array) {
    const core = internalBridge(wt);
    if (!core) {
      original(data);
      return;
    }

    const rows = core.getRows();
    const beforeCount = core.getScrollbackCount();
    const wasAlt = altScreenWas.get(wt) ?? false;
    const snapshots: string[] = [];
    if (!wasAlt && !core.usingAltScreen()) {
      for (let r = 0; r < rows; r++) snapshots.push(readViewportRow(core, r));
    }

    original(data);

    const nowAlt = core.usingAltScreen();
    const s = asWriteString(data);
    if (ENTER_ALT_RE.test(s) && nowAlt) {
      scrollbackCache.delete(core);
      const renderer = (wt as unknown as { renderer: ScrollbackRenderer | null }).renderer;
      if (renderer) {
        for (const el of renderer._scrollbackRowEls) el.remove();
        renderer._scrollbackRowEls = [];
        renderer.container.querySelectorAll(".term-scrollback-row").forEach((el) => el.remove());
        renderer._renderedScrollbackCount = 0;
        renderer.container.style.background = "";
        renderer.prevContainerBg = "";
      }
    }
    if (CLEAR_SCREEN_RE.test(s)) {
      scrollbackCache.delete(core);
    }
    if (shouldForceRedraw(data, wasAlt, nowAlt)) {
      const renderer = (wt as unknown as { renderer: ScrollbackRenderer | null }).renderer;
      if (renderer) {
        renderer._flowstateForceRedraw = true;
        repaintAllRows(renderer, core);
      }
    }
    altScreenWas.set(wt, nowAlt);
    syncAltScreenClass(host, nowAlt);

    if (core.getScrollbackCount() > beforeCount) {
      applyScrollbackCapture(wt, core, beforeCount, snapshots);
    }
    syncHasScrollbackClass(host, (scrollbackCache.get(core)?.length ?? 0) > 0);
  };
}

export function patchWTermAfterRender(wt: WTerm, host: HTMLElement): void {
  const internal = wt as unknown as { _doRender: () => void };
  const original = internal._doRender.bind(wt);
  internal._doRender = function () {
    const core = internalBridge(wt);
    const altBefore = core?.usingAltScreen() ?? false;

    original();

    if (core) {
      const altAfter = core.usingAltScreen();
      const renderer = (wt as unknown as { renderer: ScrollbackRenderer | null }).renderer;
      if (renderer && altBefore && !altAfter) {
        repaintAllRows(renderer, core);
      } else if (renderer && !altAfter && hostHasStaleArtifacts(renderer, core)) {
        repaintAllRows(renderer, core);
      }
      altScreenWas.set(wt, altAfter);
      syncAltScreenClass(host, altAfter);
      syncHasScrollbackClass(host, (scrollbackCache.get(core)?.length ?? 0) > 0);
    }
    if (wtermFlags(wt)._shouldScrollToBottom) {
      host.scrollTop = maxScrollTop(host);
    }
  };
}

export function applyWTermPatches(wt: WTerm, host: HTMLElement): void {
  const renderer = (wt as unknown as { renderer: ScrollbackRenderer | null }).renderer;
  if (renderer) {
    patchWTermScrollback(renderer);
    patchWTermBuildRowContent(renderer, () => internalBridge(wt)?.usingAltScreen() ?? false);
    patchWTermRenderer(renderer);
  }
  const alt = wt.bridge?.usingAltScreen() ?? false;
  altScreenWas.set(wt, alt);
  syncAltScreenClass(host, alt);
  patchWTermWrite(wt, host);
  patchWTermScrollToBottom(wt, host);
  patchWTermAfterRender(wt, host);
}

export function bindWTermScrollGuard(wt: WTerm, host: HTMLElement): () => void {
  const onScroll = () => {
    if (!isAtBottom(host)) {
      wtermFlags(wt)._shouldScrollToBottom = false;
    }
  };
  host.addEventListener("scroll", onScroll, { passive: true });
  return () => host.removeEventListener("scroll", onScroll);
}

/** Route wheel/trackpad to the wterm host scrollTop — not the chat/window. */
export function bindWTermWheelScroll(
  wt: WTerm,
  host: HTMLElement,
  rowHeight: () => number,
): () => void {
  const onWheel = (event: WheelEvent) => {
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    if (wt.bridge?.usingAltScreen()) return;

    const max = maxScrollTop(host);
    if (max <= 0) return;

    let delta = event.deltaY;
    if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) {
      delta *= rowHeight() || 17;
    } else if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
      delta *= host.clientHeight;
    }

    const next = Math.max(0, Math.min(max, host.scrollTop + delta));
    const consumed =
      (delta < 0 && host.scrollTop > 0) ||
      (delta > 0 && host.scrollTop < max) ||
      next !== host.scrollTop;

    if (!consumed) return;

    event.preventDefault();
    event.stopPropagation();
    host.scrollTop = next;

    if (!isAtBottom(host)) {
      wtermFlags(wt)._shouldScrollToBottom = false;
    }
  };

  host.addEventListener("wheel", onWheel, { passive: false });
  return () => host.removeEventListener("wheel", onWheel);
}

export function measureRowHeight(host: HTMLElement): number {
  const probe = host.querySelector<HTMLElement>(".term-row");
  if (probe) {
    const h = probe.getBoundingClientRect().height;
    if (h > 0) return h;
  }
  const rh = getComputedStyle(host).getPropertyValue("--term-row-height");
  const parsed = Number.parseFloat(rh);
  return parsed > 0 ? parsed : 17;
}
