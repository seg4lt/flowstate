export function terminalThreadDockKey(terminalId: string): string {
  return `terminal:${terminalId}`;
}

/** Key for the bottom-dock tab pool: one pool per thread when routed. */
export function dockPoolKey(
  sessionId: string | null,
  projectKey: string,
): string {
  return sessionId ?? projectKey;
}

export function routeDockScopeIdFromPathname(pathname: string): string | null {
  const sessionMatch = pathname.match(/^\/(?:chat|code)\/([^/?#]+)/);
  if (sessionMatch?.[1]) return decodeURIComponent(sessionMatch[1]);

  const terminalMatch = pathname.match(/^\/terminal\/([^/?#]+)/);
  if (terminalMatch?.[1]) {
    return terminalThreadDockKey(decodeURIComponent(terminalMatch[1]));
  }

  return null;
}
