#!/usr/bin/env bash
# Same checks as test-artifacts.mjs but via playwright-cli (headed optional).
set -euo pipefail

URL="${HARNESS_URL:-http://localhost:5199/}"
cd "$(dirname "$0")/.."

pw() { playwright-cli "$@"; }
pw_result() {
  pw eval "$1" 2>&1 | awk '/^### Result$/{getline; if ($0 !~ /^###/) { print; exit } }'
}

count_artifacts() {
  pw_result '() => {
    const host = document.querySelector("[data-testid=terminal-host]");
    let rowBg = 0, spanBg = 0;
    for (const row of host.querySelectorAll(".term-row")) {
      const bg = row.style.background;
      if (bg && bg !== "transparent" && bg !== "") rowBg++;
      for (const span of row.querySelectorAll("span[style]")) {
        const s = span.getAttribute("style") || "";
        if (s.includes("background") && !s.includes("transparent")) spanBg++;
      }
    }
    return JSON.stringify({
      termBlocks: host.querySelectorAll(".term-block").length,
      rowBg, spanBg,
      altScreen: host.classList.contains("wterm-alt-screen"),
    });
  }'
}

pw close-all 2>/dev/null || true
echo "Opening $URL (headed)…"
pw open "$URL" --headed

for _ in $(seq 1 40); do
  pw_result '() => !!window.__harnessWt' | grep -q true && break
  sleep 0.5
done

pw_result '() => {
  const wt = window.__harnessWt;
  wt.write("\x1b[?1049h\x1b[2J\x1b[H");
  for (let i = 0; i < 8; i++) wt.write("\x1b[48;5;238m" + "▄".repeat(50) + "\x1b[0m\r\n");
  wt.write("\x1b[7m" + " ".repeat(60) + "\x1b[0m\r\n");
  wt.write("\x1b[?1049l\x1b[2J\x1b[H\x1b[?25h\x1b[0m");
  return "ok";
}' >/dev/null
sleep 0.8

after=$(count_artifacts)
echo "after fzf: $after"

pw_result '() => {
  const wt = window.__harnessWt;
  wt.write("\x1b[7m autocomplete \x1b[0m\r");
  wt.write("\x1b[2K\r");
  return "ok";
}' >/dev/null
sleep 0.4

inline=$(count_artifacts)
echo "after inline: $inline"

pw screenshot --filename /tmp/terminal-artifacts-test.png >/dev/null

node -e '
const a = JSON.parse(process.argv[1].replace(/^"|"$/g, "").replace(/\\"/g, "\""));
const b = JSON.parse(process.argv[2].replace(/^"|"$/g, "").replace(/\\"/g, "\""));
const bad = a.termBlocks > 0 || a.rowBg > 2 || a.spanBg > 20 || b.termBlocks > 0 || b.rowBg > 2 || b.spanBg > 20;
if (bad) { console.error("FAIL", a, b); process.exit(1); }
console.log("PASS");
' "$after" "$inline"

echo "screenshot: /tmp/terminal-artifacts-test.png"
