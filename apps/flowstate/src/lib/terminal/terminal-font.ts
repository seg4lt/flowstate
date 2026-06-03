/** Font family string — keep in sync with `use-xterm-terminal.tsx`. */
export const TERMINAL_FONT_FAMILY =
  '"Flowstate Cascadia Mono NF", "Cascadia Mono NF", "Cascadia Mono", "Cascadia Code", monospace';

/** Default xterm font size — keep in sync with `use-xterm-terminal.tsx`. */
export const TERMINAL_FONT_SIZE_PX = 13;

/**
 * Block until the bundled Nerd Font is ready. If xterm measures the grid
 * with a fallback face, Starship's multiline prompt lines get mismatched
 * padding and look stair-stepped.
 */
export async function ensureTerminalFontLoaded(
  fontSizePx = TERMINAL_FONT_SIZE_PX,
): Promise<void> {
  if (typeof document === "undefined" || !document.fonts?.load) {
    return;
  }
  const spec = `${fontSizePx}px ${TERMINAL_FONT_FAMILY}`;
  await Promise.all([
    document.fonts.load(spec),
    document.fonts.load(`bold ${spec}`),
  ]);
  await document.fonts.ready;
}
