/** True when keyboard focus is inside an integrated terminal (wterm hidden textarea). */
export function isTerminalFocused(): boolean {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement)) return false;
  return el.closest(".flowstate-terminal-host") != null;
}

/** True when focus is inside review-comment overlay UI (popup or "+" button). */
export function isReviewOverlayFocused(): boolean {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement)) return false;
  return el.closest("[data-overlay-chrome]") != null;
}

/** True when a review comment popup is mounted (body latch set by CommentPopup). */
export function isReviewCommentOpen(): boolean {
  return document.body.dataset.reviewCommentOpen === "1";
}

/** Blur every integrated terminal's hidden input so keystrokes don't leak to the PTY. */
export function blurIntegratedTerminals(): void {
  for (const ta of document.querySelectorAll<HTMLTextAreaElement>(
    ".flowstate-terminal-host textarea",
  )) {
    ta.blur();
  }
}

/** Whether wterm should auto-focus the shell right now. Only block while the
 *  one-shot comment popup is mounted — not for other side-panel UI. */
export function shouldAutoFocusTerminal(): boolean {
  return !isReviewCommentOpen();
}
