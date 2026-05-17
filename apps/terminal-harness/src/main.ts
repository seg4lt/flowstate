import "./style.css";
import { WTerm } from "@wterm/dom";
import { GhosttyCore } from "@wterm/ghostty";
import {
  applyWTermPatches,
  bindWTermScrollGuard,
  bindWTermWheelScroll,
  getScrollbackCacheSize,
  peekScrollbackCache,
} from "./ghostty-wterm";

const host = document.getElementById("host") as HTMLDivElement;
const metricsEl = document.getElementById("metrics") as HTMLPreElement;
const btnFill = document.getElementById("btn-fill") as HTMLButtonElement;
const btnBottom = document.getElementById("btn-bottom") as HTMLButtonElement;
const btnTop = document.getElementById("btn-top") as HTMLButtonElement;

let wt: WTerm | null = null;
let rowHeight = 17;

function readMetrics() {
  const max = Math.max(0, host.scrollHeight - host.clientHeight);
  return {
    scrollTop: host.scrollTop,
    scrollHeight: host.scrollHeight,
    clientHeight: host.clientHeight,
    maxScroll: max,
    atBottom: max <= 0 || max - host.scrollTop <= 5,
    hasScrollback: host.classList.contains("has-scrollback"),
    scrollbackRows: host.querySelectorAll(".term-scrollback-row").length,
    liveRows: host.querySelectorAll(".term-grid > .term-row:not(.term-scrollback-row)")
      .length,
  };
}

function paintMetrics() {
  metricsEl.textContent = JSON.stringify(readMetrics(), null, 2);
}

function measureCell(): { charWidth: number; rowHeight: number } | null {
  const grid = host.querySelector<HTMLElement>(".term-grid");
  if (!grid) return null;
  const row = document.createElement("div");
  row.className = "term-row";
  row.style.visibility = "hidden";
  row.style.position = "absolute";
  const probe = document.createElement("span");
  probe.textContent = "W";
  row.appendChild(probe);
  grid.appendChild(row);
  const charWidth = probe.getBoundingClientRect().width;
  const rh = probe.getBoundingClientRect().height;
  row.remove();
  if (charWidth <= 0 || rh <= 0) return null;
  return { charWidth, rowHeight: rh };
}

function resizeToHost() {
  if (!wt || host.clientWidth <= 0 || host.clientHeight <= 0) return;
  const m = measureCell();
  if (!m) return;
  rowHeight = m.rowHeight;
  const cols = Math.max(1, Math.floor(host.clientWidth / m.charWidth));
  const rows = Math.max(1, Math.floor(host.clientHeight / m.rowHeight));
  if (cols !== wt.cols || rows !== wt.rows) wt.resize(cols, rows);
}

function fillLines(count: number) {
  if (!wt) return;
  for (let i = 1; i <= count; i++) {
    wt.write(`line ${i}\r\n`);
  }
  paintMetrics();
}

async function boot() {
  const core = await GhosttyCore.load({ scrollbackLimit: 5000 });

  wt = new WTerm(host, {
    cols: 80,
    rows: 24,
    core,
    autoResize: false,
    cursorBlink: true,
  });

  await wt.init();
  host.style.height = "100%";
  applyWTermPatches(wt, host);
  bindWTermScrollGuard(wt, host);
  bindWTermWheelScroll(wt, host, () => rowHeight);

  const ro = new ResizeObserver(() => resizeToHost());
  ro.observe(host);
  host.addEventListener("scroll", paintMetrics);

  resizeToHost();
  fillLines(120);
  (window as unknown as { __harnessWt: WTerm }).__harnessWt = wt;
  wt.focus();

  btnFill.onclick = () => fillLines(40);
  btnBottom.onclick = () => {
    host.scrollTop = Math.max(0, host.scrollHeight - host.clientHeight);
    paintMetrics();
  };
  btnTop.onclick = () => {
    host.scrollTop = 0;
    paintMetrics();
  };

  (window as unknown as {
    __scrollTest: {
      metrics: () => ReturnType<typeof readMetrics>;
      cacheSize: () => number;
      probeScrollback: () => Record<string, unknown>;
    };
  }).__scrollTest = {
    metrics: readMetrics,
    flush: () => (wt as unknown as { _doRender: () => void })._doRender(),
    countTermBlocks: () => {
      const h = document.querySelector("[data-testid=terminal-host]");
      return h?.querySelectorAll(".term-block").length ?? 0;
    },
    /** Simulate fzf exit: alt screen off + line clear after block drawing. */
    simulateFzfExit: () => {
      const wt = (window as unknown as { __harnessWt?: WTerm }).__harnessWt;
      if (!wt) return { error: "no wt" };
      wt.write("\x1b[?1049h\x1b[2J\x1b[H");
      wt.write("\x1b[38;5;252m\x1b[48;5;238m" + "▄".repeat(40) + "\x1b[0m\r\n");
      wt.write("\x1b[?1049l\x1b[2K\r");
      (wt as unknown as { _doRender: () => void })._doRender();
      const h = document.querySelector("[data-testid=terminal-host]");
      return {
        blocks: h?.querySelectorAll(".term-block").length ?? 0,
        row0: h?.querySelector(".term-row")?.textContent?.trim().slice(0, 20),
      };
    },
    writeLine: (n: number) => {
      const core = (wt as unknown as { bridge: GhosttyCore }).bridge;
      const before = core.getScrollbackCount();
      wt!.write(`probe ${n}\r\n`);
      (wt as unknown as { _doRender: () => void })._doRender();
      const after = core.getScrollbackCount();
      return {
        before,
        after,
        cacheSize: getScrollbackCacheSize(core),
        cachePeek: peekScrollbackCache(core).slice(-3),
        row0: (() => {
          let s = "";
          for (let c = 0; c < Math.min(20, core.getCols()); c++)
            s += String.fromCodePoint(core.getCell(0, c).char);
          return s;
        })(),
      };
    },
    cacheSize: () =>
      getScrollbackCacheSize((wt as unknown as { bridge: GhosttyCore }).bridge),
    probeScrollback: () => {
      const core = (wt as unknown as { bridge: GhosttyCore }).bridge;
      const n = core.getScrollbackCount();
      const nonzero = [];
      for (let o = 0; o < n; o++) {
        const lineLen = core.getScrollbackLineLen(o);
        if (lineLen > 0) nonzero.push({ o, lineLen });
      }
      const sample = [0, 1, 2, n - 1].filter((o) => o >= 0 && o < n).map((o) => ({
        o,
        lineLen: core.getScrollbackLineLen(o),
        cell6: String.fromCodePoint(core.getScrollbackCell(o, 6).char),
      }));
      return { scrollbackCount: n, cols: core.getCols(), rows: core.getRows(), nonzero, sample };
    },
  };

  paintMetrics();
}

boot().catch((err) => {
  metricsEl.textContent = `failed to load Ghostty: ${err}`;
});
