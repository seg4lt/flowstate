# Terminal scroll harness

Minimal **browser-only** app to debug Ghostty + `@wterm/dom` scroll without Tauri.

## Run in Chrome

```bash
cd apps/terminal-harness
pnpm install
pnpm dev
```

Open http://localhost:5199 — use trackpad/wheel on the terminal panel.

- **Fill 120 lines** — more output (scrollback)
- **Scroll to top / bottom** — sanity check buttons
- Metrics JSON at the top shows `scrollTop`, `maxScroll`, `scrollbackRows`

## Automated test (playwright-cli, headed)

With the dev server running:

```bash
pnpm dev   # terminal 1 — http://localhost:5199

# terminal 2 — visible Chrome window
./scripts/test-scroll-cli.sh
```

Manual `playwright-cli` (always use `--headed` to watch scroll):

```bash
playwright-cli close-all
playwright-cli open http://localhost:5199/ --headed
playwright-cli eval "() => document.getElementById('btn-fill')?.click()"
playwright-cli eval "() => { const h = document.querySelector('[data-testid=terminal-host]'); const r = h.getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width/2, y: r.y + r.height/2 }); }"
playwright-cli mousemove 640 550
playwright-cli mousewheel -- 0 -500
playwright-cli eval "() => document.getElementById('metrics')?.textContent"
playwright-cli screenshot --filename /tmp/harness.png
playwright-cli close
```

Automated regression tests (run with `pnpm dev` in another terminal):

```bash
pnpm test              # scroll + artifact tests (headless Playwright)
pnpm test:artifacts      # fzf/autocomplete must leave zero block/row-bg junk
pnpm test:artifacts:cli  # same, via playwright-cli (headed)
pnpm test:scroll
pnpm test:scroll:cli     # headed scroll check
```

## Rebuild Ghostty WASM (optional)

Only if you are patching libghostty itself:

```bash
pnpm --dir node_modules/@wterm/ghostty rebuild-wasm
```

Normal development uses the prebuilt WASM inside `@wterm/ghostty`.
