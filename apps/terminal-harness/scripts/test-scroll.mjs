#!/usr/bin/env node
/**
 * Run with harness dev server up:
 *   pnpm dev          # in apps/terminal-harness
 *   pnpm test:scroll  # in another terminal
 */
import { chromium } from "playwright";

const url = process.env.HARNESS_URL ?? "http://localhost:5199/";

async function main() {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });

  console.log(`open ${url}`);
  await page.goto(url, { waitUntil: "networkidle", timeout: 120_000 });
  await page.waitForSelector('[data-testid="terminal-host"]', { timeout: 120_000 });
  await page.waitForFunction(
    () => {
      const m = document.getElementById("metrics")?.textContent ?? "";
      try {
        const j = JSON.parse(m);
        return j.maxScroll > 0 && j.scrollbackRows > 0;
      } catch {
        return false;
      }
    },
    { timeout: 120_000 },
  );

  const before = JSON.parse(await page.locator('[data-testid="scroll-metrics"]').innerText());
  console.log("before:", before);

  const host = page.locator('[data-testid="terminal-host"]');
  const box = await host.boundingBox();
  if (!box) throw new Error("no host bounding box");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -500);
  await page.waitForTimeout(400);

  const after = JSON.parse(await page.locator('[data-testid="scroll-metrics"]').innerText());
  console.log("after wheel up:", after);

  const out = "/tmp/terminal-harness-scroll.png";
  await page.screenshot({ path: out, fullPage: true });
  console.log(`screenshot: ${out}`);

  if (after.scrollTop >= before.maxScroll - 10) {
    console.error("FAIL: wheel did not scroll up (scrollTop still at bottom)");
    process.exit(1);
  }

  const firstRow = await host.evaluate((el) => {
    const row = el.querySelector(".term-row");
    if (!row) return null;
    const hr = el.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    return { gapAboveFirstRow: rr.top - hr.top, firstText: row.textContent?.slice(0, 40) };
  });
  console.log("viewport:", firstRow);
  if (firstRow && firstRow.gapAboveFirstRow > 8) {
    console.error("FAIL: blank gap above first visible row");
    process.exit(1);
  }

  console.log("PASS");
  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
