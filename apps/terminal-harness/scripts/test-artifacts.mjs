#!/usr/bin/env node
/**
 * Regression: fzf/autocomplete must not leave block or row-bg artifacts.
 * Run with: pnpm dev (harness) then pnpm test:artifacts
 */
import { chromium } from "playwright";

const url = process.env.HARNESS_URL ?? "http://localhost:5199/";

function countArtifacts(page) {
  return page.evaluate(() => {
    const host = document.querySelector("[data-testid=terminal-host]");
    if (!host) return { error: "no host" };
    const grid = host.querySelector(".term-grid");
    const gridBg = grid?.style.background ?? "";
    let rowBg = 0;
    let sbBg = 0;
    let spanBg = 0;
    for (const row of host.querySelectorAll(".term-row")) {
      const bg = row.style.background;
      if (bg && bg !== "transparent" && bg !== "") {
        if (row.classList.contains("term-scrollback-row")) sbBg++;
        else rowBg++;
      }
      for (const span of row.querySelectorAll('span[style*="background"]')) {
        const s = span.getAttribute("style") ?? "";
        if (s.includes("background") && !s.includes("transparent")) spanBg++;
      }
    }
    return {
      termBlocks: host.querySelectorAll(".term-block").length,
      rowBg,
      sbBg,
      spanBg,
      gridBg: gridBg && gridBg !== "transparent" ? gridBg : "",
      altScreen: host.classList.contains("wterm-alt-screen"),
    };
  });
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  await page.goto(url, { waitUntil: "networkidle", timeout: 120_000 });
  await page.waitForFunction(
    () => (window.__harnessWt != null),
    { timeout: 120_000 },
  );

  // Simulate fzf: alt screen, block + reverse-video rows, then exit.
  await page.evaluate(() => {
    const wt = window.__harnessWt;
    wt.write("\x1b[?1049h\x1b[2J\x1b[H");
    for (let i = 0; i < 8; i++) {
      wt.write("\x1b[48;5;238m" + "▄".repeat(50) + "\x1b[0m\r\n");
    }
    wt.write("\x1b[7m" + " ".repeat(60) + "\x1b[0m\r\n");
    wt.write("\x1b[?1049l\x1b[2J\x1b[H\x1b[?25h\x1b[0m");
  });
  await page.waitForTimeout(800);

  const after = await countArtifacts(page);
  console.log("after fzf exit:", after);

  // Inline fzf-style menu on primary screen (no alt): gray box layout then clear.
  await page.evaluate(() => {
    const wt = window.__harnessWt;
    for (let i = 0; i < 6; i++) {
      wt.write("\x1b[38;5;238;48;5;238m" + " ".repeat(65) + "\x1b[0m\r\n");
    }
    wt.write("\x1b[7m" + " ".repeat(65) + "\x1b[0m\r\n");
    wt.write("\x1b[2J\x1b[H\x1b[?25h\x1b[0m");
  });
  await page.waitForTimeout(400);

  const afterInline = await countArtifacts(page);
  console.log("after inline clear:", afterInline);

  // Scroll into scrollback where user-reported gray rectangles appear.
  await page.evaluate(() => {
    const host = document.querySelector("[data-testid=terminal-host]");
    host.scrollTop = 0;
  });
  await page.waitForTimeout(300);
  const scrolled = await countArtifacts(page);
  console.log("scrollback viewport:", scrolled);

  // Poisoned buffer (RGB menu attrs) then type a character — must not show gray fg.
  await page.evaluate(() => {
    const wt = window.__harnessWt;
    wt.write("\x1b[5;10H");
    wt.write("\x1b[38;5;238;48;5;238m" + "          " + "\x1b[0m");
    wt.write("\x1b[5;15H\x1b[0mx");
  });
  await page.waitForTimeout(400);
  const typedOver = await page.evaluate(() => {
    const host = document.querySelector("[data-testid=terminal-host]");
    let grayFgSpans = 0;
    for (const span of host.querySelectorAll('.term-row span[style*="color"]')) {
      const s = span.getAttribute("style") ?? "";
      const m = s.match(/color:\s*rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/);
      if (!m) continue;
      const r = Number(m[1]);
      const g = Number(m[2]);
      const b = Number(m[3]);
      if (Math.abs(r - g) <= 24 && Math.abs(g - b) <= 24 && r >= 24 && r <= 200) {
        grayFgSpans++;
      }
    }
    const xSpan = [...host.querySelectorAll(".term-row span")].find(
      (el) => el.textContent === "x",
    );
    const xStyle = xSpan?.getAttribute("style") ?? "";
    return { grayFgSpans, xStyle };
  });
  console.log("typed over poison:", typedOver);

  const bad =
    after.termBlocks > 0 ||
    after.rowBg > 2 ||
    after.sbBg > 0 ||
    after.spanBg > 20 ||
    after.gridBg !== "" ||
    afterInline.termBlocks > 0 ||
    afterInline.rowBg > 2 ||
    afterInline.sbBg > 0 ||
    afterInline.spanBg > 20 ||
    afterInline.gridBg !== "" ||
    scrolled.termBlocks > 0 ||
    scrolled.sbBg > 0 ||
    scrolled.gridBg !== "" ||
    scrolled.spanBg > 15 ||
    typedOver.grayFgSpans > 0 ||
    /rgb\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*\)/.test(typedOver.xStyle);

  if (bad) {
    await page.screenshot({ path: "/tmp/terminal-artifacts-fail.png", fullPage: true });
    console.error("FAIL: artifacts remain — screenshot /tmp/terminal-artifacts-fail.png");
    process.exit(1);
  }

  console.log("PASS: no fzf/autocomplete artifacts");
  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
