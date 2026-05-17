#!/usr/bin/env bash
# Scroll test via playwright-cli (headed browser).
set -euo pipefail

URL="${HARNESS_URL:-http://localhost:5199/}"
cd "$(dirname "$0")/.."

pw() { playwright-cli "$@"; }
pw_result() {
  pw eval "$1" 2>&1 | awk '/^### Result$/{getline; if ($0 !~ /^###/) { print; exit } }'
}
fail() { echo "FAIL: $*" >&2; exit 1; }

pw close-all 2>/dev/null || true
echo "Opening $URL (headed)…"
pw open "$URL" --headed

for _ in $(seq 1 40); do
  rows=$(pw_result '() => { try { return JSON.parse(document.getElementById("metrics").textContent).scrollbackRows; } catch { return 0; } }')
  [ "${rows:-0}" -gt 0 ] 2>/dev/null && break
  sleep 0.5
done

pw_result '() => { window.__scrollBefore = JSON.parse(document.getElementById("metrics").textContent); return window.__scrollBefore.scrollbackRows; }' >/dev/null

coords=$(pw_result '() => { const h = document.querySelector("[data-testid=terminal-host]"); const r = h.getBoundingClientRect(); return JSON.stringify({ x: Math.round(r.x + r.width/2), y: Math.round(r.y + r.height/2) }); }')
x=$(echo "$coords" | sed -n 's/.*"x":\([0-9]*\).*/\1/p')
y=$(echo "$coords" | sed -n 's/.*"y":\([0-9]*\).*/\1/p')
pw click "[data-testid=terminal-host]" >/dev/null 2>&1 || pw mousemove "$x" "$y" >/dev/null
pw mousewheel -- 0 -800 >/dev/null
sleep 0.6

verdict=$(pw_result '() => {
  const b = window.__scrollBefore;
  const a = JSON.parse(document.getElementById("metrics").textContent);
  const h = document.querySelector("[data-testid=terminal-host]");
  const hr = h.getBoundingClientRect();
  let firstText = "";
  for (const row of h.querySelectorAll(".term-row")) {
    const rr = row.getBoundingClientRect();
    if (rr.bottom > hr.top + 2 && rr.top < hr.bottom - 2) {
      firstText = row.textContent?.trim().slice(0, 50) || "";
      break;
    }
  }
  const scrolled = a.scrollTop < b.maxScroll - 10;
  const ok = scrolled && firstText.length > 0;
  return JSON.stringify({ ok, beforeTop: b.scrollTop, afterTop: a.scrollTop, firstText });
}')
echo "$verdict"

pw screenshot --filename /tmp/terminal-harness-scroll-headed.png >/dev/null
echo "screenshot: /tmp/terminal-harness-scroll-headed.png"

node -e 'const v=JSON.parse(process.argv[1].replace(/^"|"$/g,"").replace(/\\"/g,"\"")); if(!v.ok){console.error("FAIL:",v);process.exit(1)}; console.log("PASS: scrollTop",v.beforeTop,"->",v.afterTop,"|",v.firstText);' "$verdict" || fail "$verdict"
echo "(Browser left open — playwright-cli close)"
