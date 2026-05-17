export interface ScrollableTerminalElement {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  addEventListener?: (
    type: "scroll",
    listener: () => void,
    options?: boolean | AddEventListenerOptions,
  ) => void;
  removeEventListener?: (
    type: "scroll",
    listener: () => void,
    options?: boolean | EventListenerOptions,
  ) => void;
}

export function captureTerminalScroll(element: ScrollableTerminalElement): number {
  return element.scrollTop;
}

export function restoreTerminalScroll(
  element: ScrollableTerminalElement,
  scrollTop: number,
): void {
  const maxScroll = Math.max(0, element.scrollHeight - element.clientHeight);
  element.scrollTop = Math.min(Math.max(0, scrollTop), maxScroll);
}

export function watchTerminalScroll(
  element: ScrollableTerminalElement,
  onScroll: (scrollTop: number) => void,
): () => void {
  if (!element.addEventListener || !element.removeEventListener) {
    return () => {};
  }

  const handleScroll = () => {
    onScroll(element.scrollTop);
  };

  element.addEventListener("scroll", handleScroll, { passive: true });
  return () => element.removeEventListener?.("scroll", handleScroll);
}
